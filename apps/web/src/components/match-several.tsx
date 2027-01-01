'use client';
import { Alert, Button, Modal, Skeleton, useToast } from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useAccountMoney } from '@/components/currency-fields';
import { api } from '@/lib/api';
import { showDate } from '@/lib/invoice-form';
import { useApi } from '@/lib/queries';
import type { LedgerLine, StatementLine } from '@/lib/types';
import { useSubmit } from '@/lib/use-submit';

interface Pick {
  id: string;
  date: string;
  text: string;
  amount: string;
}

function Tick({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (on: boolean) => void;
}) {
  return (
    <label className="check">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span>{label}</span>
    </label>
  );
}

/** One statement line set against several entries, or several lines against one entry. */
export function MatchSeveral({ accountId, onClose }: { accountId: string; onClose: () => void }) {
  const toast = useToast();
  const qc = useQueryClient();
  const s = useSubmit();
  const money = useAccountMoney();
  const at = `/accounting/bank-accounts/${accountId}`;
  const bank = useApi<{ lines: StatementLine[] }>(`${at}/statement-lines`, {
    status: 'unmatched',
    limit: 200,
  });
  const books = useApi<{ lines: LedgerLine[] }>(`${at}/ledger-lines`);
  const [left, setLeft] = useState<string[]>([]);
  const [right, setRight] = useState<string[]>([]);
  const [partial, setPartial] = useState(false);
  const statement: Pick[] = (bank.data?.lines ?? []).map((l) => ({
    id: l.id,
    date: l.date,
    text: l.description,
    amount: l.open,
  }));
  const entries: Pick[] = (books.data?.lines ?? []).map((l) => ({
    id: l.id,
    date: l.date,
    text: `${l.memo ?? l.type.replace(/_/g, ' ')}${l.partly ? ' (the rest of it)' : ''}`,
    amount: l.amount,
  }));
  const sum = (rows: Pick[], ids: string[]) =>
    rows.filter((r) => ids.includes(r.id)).reduce((t, r) => t + BigInt(r.amount), 0n);
  const [bankTotal, bookTotal] = [sum(statement, left), sum(entries, right)];
  const difference = bankTotal - bookTotal;
  const chosen = left.length > 0 && right.length > 0;
  const tooMany = left.length > 1 && right.length > 1;
  const failed = bank.error ?? books.error;
  const list = (
    title: string,
    rows: Pick[],
    ids: string[],
    set: (f: (v: string[]) => string[]) => void,
    total: bigint,
  ) => (
    <fieldset>
      <legend>{title}</legend>
      <div style={{ maxHeight: 240, overflowY: 'auto' }}>
        {rows.length === 0 && <p className="muted">Nothing is waiting here.</p>}
        {rows.map((r) => (
          <Tick
            key={r.id}
            label={`${showDate(r.date)} · ${r.text} · ${money.show(r.amount)}`}
            checked={ids.includes(r.id)}
            onChange={(on) => {
              set((v) => (on ? [...v, r.id] : v.filter((x) => x !== r.id)));
            }}
          />
        ))}
      </div>
      <p className="small">
        Chosen: <strong>{money.show(total.toString())}</strong>
      </p>
    </fieldset>
  );
  return (
    <Modal open onClose={onClose} title="Match several together">
      <div className="stack">
        <p className="small muted">
          For example, one deposit at the bank that holds three customer payments. Choose one line
          on one side and as many as you need on the other.
        </p>
        {failed ? (
          <Alert tone="danger">{failed.message}</Alert>
        ) : bank.isPending || books.isPending ? (
          <Skeleton lines={5} />
        ) : (
          <>
            {list('On the bank statement', statement, left, setLeft, bankTotal)}
            {list('In your books', entries, right, setRight, bookTotal)}
            {tooMany && <Alert tone="warning">Choose only one line on one of the two sides.</Alert>}
            {chosen && !tooMany && difference !== 0n && (
              <>
                <Alert tone="warning">
                  The two sides differ by{' '}
                  {money.show((difference < 0n ? -difference : difference).toString())}.
                </Alert>
                <Tick
                  label="Match what I can, and leave the rest open"
                  checked={partial}
                  onChange={setPartial}
                />
              </>
            )}
          </>
        )}
        <div className="actions" style={{ justifyContent: 'flex-end' }}>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            loading={s.pending}
            disabled={!chosen || tooMany || (difference !== 0n && !partial)}
            onClick={() =>
              void s.run(async () => {
                await api(`${at}/match-several`, {
                  method: 'POST',
                  body: {
                    statementLineIds: left,
                    journalLineIds: right,
                    ...(difference !== 0n ? { partial: true } : {}),
                  },
                });
                await qc.invalidateQueries();
                toast('Matched', 'success');
                onClose();
              })
            }
          >
            Match them
          </Button>
        </div>
      </div>
    </Modal>
  );
}
