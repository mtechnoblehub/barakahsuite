'use client';
import type { JournalType } from '@barakah/contracts';
import {
  Alert,
  Button,
  formatNaira,
  Icon,
  Modal,
  parseNairaToKobo,
  SelectField,
  TextField,
  useToast,
} from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import { type FormEvent, Fragment, useState } from 'react';
import { api } from '@/lib/api';
import type { DimensionIds, JournalOptions } from '@/lib/journal-ui';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';
import type { Account } from '@/lib/types';
import { useSubmit } from '@/lib/use-submit';

export interface JournalLine {
  key: string;
  accountId: string;
  debit: string;
  credit: string;
  memo?: string;
  contactId?: string;
  projectId?: string;
  fundId?: string;
  branchId?: string;
  departmentId?: string;
}
const DIMENSIONS = [
  ['contactId', 'contacts', 'Customer or supplier'],
  ['projectId', 'projects', 'Project'],
  ['fundId', 'funds', 'Fund'],
  ['departmentId', 'departments', 'Department'],
  ['branchId', 'branches', 'Branch'],
] as const;
type Belongs = Partial<Record<(typeof DIMENSIONS)[number][0], string>>;
const belongs = (l: DimensionIds): Belongs =>
  Object.fromEntries(DIMENSIONS.flatMap(([k]) => (l[k] ? [[k, l[k]]] : [])));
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
  saved?: Array<
    DimensionIds & {
      accountId: string;
      debit?: string;
      credit?: string;
      memo?: string | null;
      foreign?: string | null;
    }
  >,
): JournalLine[] =>
  saved
    ? saved.map((l) => ({
        key: crypto.randomUUID(),
        accountId: l.accountId,
        debit: l.foreign && naira(l.debit) ? naira(l.foreign) : naira(l.debit),
        credit: l.foreign && naira(l.credit) ? naira(l.foreign) : naira(l.credit),
        ...(l.memo ? { memo: l.memo } : {}),
        ...belongs(l),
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
      ...(x.l.memo?.trim() ? { memo: x.l.memo.trim() } : {}),
      ...belongs(x.l),
    })),
  };
}

export function JournalLines({
  lines,
  onLines,
  tried,
  type,
  currency = 'NGN',
}: {
  lines: JournalLine[];
  onLines: (lines: JournalLine[]) => void;
  tried: boolean;
  type: JournalType;
  /** what the amounts are typed in */
  currency?: string;
}) {
  const { can } = useSession();
  const toast = useToast();
  const qc = useQueryClient();
  const [newAcctOpen, setNewAcctOpen] = useState(false);
  const [acctCode, setAcctCode] = useState('');
  const [acctName, setAcctName] = useState('');
  const [acctType, setAcctType] = useState<'asset' | 'liability' | 'equity' | 'income' | 'expense'>(
    'expense',
  );
  const acctSubmit = useSubmit();
  const createAccount = (e: FormEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (!acctCode.trim() || !acctName.trim()) {
      toast('Enter both an account code and name', 'danger');
      return;
    }
    void acctSubmit.run(async () => {
      const created = await api<{ id: string; code: string; name: string }>(
        '/accounting/accounts',
        {
          method: 'POST',
          body: { code: acctCode.trim(), name: acctName.trim(), type: acctType },
        },
      );
      await qc.invalidateQueries();
      setAcctCode('');
      setAcctName('');
      setNewAcctOpen(false);
      toast(`Account "${created.code} — ${created.name}" added`, 'success');
    });
  };
  const accounts = useApi<{ accounts: Array<Account & { subtype?: string | null }> }>(
    '/accounting/accounts',
    { active: 'true' },
    { enabled: can('accounting:account:read') },
  );
  const options = useApi<JournalOptions>('/accounting/journal-options', undefined, {
    enabled: can('accounting:journal:read'),
  });
  const [open, setOpen] = useState<string | null>(null);
  const money = (n: bigint) =>
    currency === 'NGN' ? formatNaira(n) : `${currency} ${formatNaira(n, { symbol: false })}`;
  const sign = currency === 'NGN' ? '₦' : currency;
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
              <th>Debit ({sign})</th>
              <th>Credit ({sign})</th>
              <th>
                <span className="visually-hidden">Details and remove</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {parsed.map((x, i) => (
              <Fragment key={x.l.key}>
                <tr>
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
                  <td style={{ whiteSpace: 'nowrap' }}>
                    <Button
                      type="button"
                      variant="ghost"
                      small
                      aria-expanded={open === x.l.key}
                      aria-label={`Details, line ${i + 1}`}
                      onClick={() => setOpen(open === x.l.key ? null : x.l.key)}
                    >
                      Details
                      {Object.keys(belongs(x.l)).length + (x.l.memo ? 1 : 0) > 0
                        ? ` (${Object.keys(belongs(x.l)).length + (x.l.memo ? 1 : 0)})`
                        : ''}
                    </Button>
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
                {open === x.l.key && (
                  <tr>
                    <td colSpan={4}>
                      <div
                        className="form-grid"
                        role="group"
                        aria-label={`Line ${i + 1} belongs to`}
                      >
                        <TextField
                          label="Note"
                          value={x.l.memo ?? ''}
                          maxLength={200}
                          onChange={(e) => patch(x.l.key, { memo: e.target.value })}
                        />
                        {DIMENSIONS.map(([field, list, label]) =>
                          options.data && options.data[list].length > 0 ? (
                            <SelectField
                              key={field}
                              label={label}
                              value={x.l[field] ?? ''}
                              onChange={(e) =>
                                patch(x.l.key, { [field]: e.target.value || undefined })
                              }
                            >
                              <option value="">None</option>
                              {options.data[list].map((o) => (
                                <option key={o.id} value={o.id}>
                                  {o.name}
                                </option>
                              ))}
                            </SelectField>
                          ) : null,
                        )}
                      </div>
                    </td>
                  </tr>
                )}
              </Fragment>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <th>Total</th>
              <th className="num-col">{money(debits)}</th>
              <th className="num-col">{money(credits)}</th>
              <th />
            </tr>
          </tfoot>
        </table>
      </div>
      <div className="actions" style={{ marginBlockStart: 8 }}>
        <Button
          type="button"
          variant="secondary"
          small
          onClick={() => onLines([...lines, blank()])}
        >
          <Icon name="plus" size="sm" /> Add a line
        </Button>
        {can('accounting:account:create') && (
          <Button type="button" variant="ghost" small onClick={() => setNewAcctOpen(true)}>
            + New account
          </Button>
        )}
      </div>
      <Modal open={newAcctOpen} onClose={() => setNewAcctOpen(false)} title="New account">
        <form onSubmit={createAccount} noValidate>
          <div className="form-grid">
            <TextField
              label="Account code"
              value={acctCode}
              onChange={(e) => setAcctCode(e.target.value)}
              placeholder="e.g. 6150"
              required
              maxLength={20}
            />
            <TextField
              label="Account name"
              value={acctName}
              onChange={(e) => setAcctName(e.target.value)}
              placeholder="e.g. Logistics Expense"
              required
              maxLength={120}
            />
            <SelectField
              label="Account type"
              value={acctType}
              onChange={(e) =>
                setAcctType(
                  e.target.value as 'asset' | 'liability' | 'equity' | 'income' | 'expense',
                )
              }
            >
              <option value="asset">Asset</option>
              <option value="liability">Liability</option>
              <option value="equity">Equity</option>
              <option value="income">Income</option>
              <option value="expense">Expense</option>
            </SelectField>
          </div>
          <div className="form-actions submit-first">
            <Button type="submit" loading={acctSubmit.pending}>
              Add account
            </Button>
            <Button type="button" variant="ghost" onClick={() => setNewAcctOpen(false)}>
              Cancel
            </Button>
          </div>
        </form>
      </Modal>
      {tried && !balanced && (
        <Alert tone="warning">
          Debits and credits must be equal. They differ by{' '}
          {money(debits > credits ? debits - credits : credits - debits)}.
        </Alert>
      )}
    </>
  );
}
