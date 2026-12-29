'use client';
import type { JournalType } from '@barakah/contracts';
import { Alert, Button, formatNaira, Icon, parseNairaToKobo } from '@barakah/ui';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';
import type { Account } from '@/lib/types';

export interface JournalLine {
  key: string;
  accountId: string;
  debit: string;
  credit: string;
  /** kept from a line that came with one; it is not edited here */
  memo?: string;
}
const blank = (): JournalLine => ({
  key: crypto.randomUUID(),
  accountId: '',
  debit: '',
  credit: '',
});
const naira = (kobo: string | undefined) =>
  kobo && BigInt(kobo) > 0n ? formatNaira(kobo, { symbol: false }) : '';

/** The lines to start editing from: those saved, or two empty ones. */
export const startLines = (
  saved?: Array<{ accountId: string; debit?: string; credit?: string; memo?: string | null }>,
): JournalLine[] =>
  saved
    ? saved.map((l) => ({
        key: crypto.randomUUID(),
        accountId: l.accountId,
        debit: naira(l.debit),
        credit: naira(l.credit),
        ...(l.memo ? { memo: l.memo } : {}),
      }))
    : [blank(), blank()];

/** What was typed, whether it can be saved, and how it is sent. */
export function readLines(lines: JournalLine[]) {
  const amount = (t: string) => (t.trim() ? parseNairaToKobo(t) : 0n);
  const parsed = lines.map((l) => {
    const d = amount(l.debit);
    const c = amount(l.credit);
    // exactly one side, above zero
    const ok = l.accountId !== '' && d !== null && c !== null && d > 0n !== c > 0n;
    return { l, d, c, ok };
  });
  const debits = parsed.reduce((t, x) => t + (x.d ?? 0n), 0n);
  const credits = parsed.reduce((t, x) => t + (x.c ?? 0n), 0n);
  const balanced = debits === credits && debits > 0n;
  return {
    parsed,
    debits,
    credits,
    balanced,
    ok: balanced && parsed.every((x) => x.ok),
    body: parsed.map((x) => ({
      accountId: x.l.accountId,
      ...((x.d ?? 0n) > 0n ? { debit: String(x.d) } : { credit: String(x.c ?? 0n) }),
      ...(x.l.memo ? { memo: x.l.memo } : {}),
    })),
  };
}

export function JournalLines({
  lines,
  onLines,
  tried,
  type,
}: {
  lines: JournalLine[];
  onLines: (lines: JournalLine[]) => void;
  tried: boolean;
  type: JournalType;
}) {
  const { can } = useSession();
  const accounts = useApi<{ accounts: Array<Account & { subtype?: string | null }> }>(
    '/accounting/accounts',
    { active: 'true' },
    { enabled: can('accounting:account:read') },
  );
  const { parsed, debits, credits, balanced } = readLines(lines);
  const patch = (k: string, p: Partial<JournalLine>) =>
    onLines(lines.map((l) => (l.key === k ? { ...l, ...p } : l)));
  return (
    <>
      <div className="table-wrap" tabIndex={0} role="region" aria-label="Journal lines">
        <table className="table doc-lines">
          <caption className="visually-hidden">Journal lines</caption>
          <thead>
            <tr>
              <th>Account</th>
              <th>Debit (₦)</th>
              <th>Credit (₦)</th>
              <th>
                <span className="visually-hidden">Remove</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {parsed.map((x, i) => (
              <tr key={x.l.key}>
                <td style={{ minInlineSize: 240 }}>
                  <select
                    className="select"
                    aria-label={`Account, line ${i + 1}`}
                    value={x.l.accountId}
                    onChange={(e) => patch(x.l.key, { accountId: e.target.value })}
                    aria-invalid={(tried && !x.l.accountId) || undefined}
                  >
                    <option value="">Choose…</option>
                    {accounts.data?.accounts
                      .filter(
                        (a) =>
                          a.subtype !== 'header' &&
                          (!a.isControl || type === 'J02' || a.id === x.l.accountId),
                      )
                      .map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.code} {a.name}
                        </option>
                      ))}
                  </select>
                  {tried && !x.ok && (
                    <small role="alert" style={{ color: 'var(--danger-text)' }}>
                      Choose an account and fill in either debit or credit.
                    </small>
                  )}
                </td>
                {(['debit', 'credit'] as const).map((k) => (
                  <td key={k}>
                    <input
                      className="input"
                      inputMode="decimal"
                      aria-label={`${k === 'debit' ? 'Debit' : 'Credit'}, line ${i + 1}`}
                      value={x.l[k]}
                      onChange={(e) => patch(x.l.key, { [k]: e.target.value })}
                      style={{ inlineSize: 140 }}
                    />
                  </td>
                ))}
                <td>
                  <Button
                    type="button"
                    variant="ghost"
                    small
                    aria-label={`Remove line ${i + 1}`}
                    disabled={lines.length <= 2}
                    onClick={() => onLines(lines.filter((y) => y.key !== x.l.key))}
                  >
                    <Icon name="trash-2" size="sm" />
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <th>Total</th>
              <th className="num-col">{formatNaira(debits)}</th>
              <th className="num-col">{formatNaira(credits)}</th>
              <th />
            </tr>
          </tfoot>
        </table>
      </div>
      <Button type="button" variant="secondary" small onClick={() => onLines([...lines, blank()])}>
        <Icon name="plus" size="sm" /> Add a line
      </Button>
      {tried && !balanced && (
        <Alert tone="warning">
          Debits and credits must be equal. They differ by{' '}
          {formatNaira(debits > credits ? debits - credits : credits - debits)}.
        </Alert>
      )}
    </>
  );
}
