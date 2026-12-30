'use client';
import {
  Button,
  Card,
  formatNaira,
  parseNairaToKobo,
  SelectField,
  TextField,
  useToast,
} from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api } from '@/lib/api';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';
import type { BillRow, InvoiceRow } from '@/lib/types';
import { useSubmit } from '@/lib/use-submit';

const WHERE = {
  payment: {
    path: '/accounting/supplier-payments',
    permission: 'accounting:payment:create',
    bill: true,
  },
  supplier_credit_note: {
    path: '/accounting/supplier-credit-notes',
    permission: 'accounting:bill:approve',
    bill: true,
  },
  credit_note: {
    path: '/accounting/credit-notes',
    permission: 'accounting:credit_note:approve',
    bill: false,
  },
} as const;

/** Puts what is left of a payment or credit note against another unpaid bill or invoice of the same party. */
export function UseCredit({
  source,
  id,
  left,
  party,
}: {
  source: keyof typeof WHERE;
  id: string;
  /** kobo not yet used */
  left: string;
  party: { id: string; name: string };
}) {
  const { can } = useSession();
  const toast = useToast();
  const qc = useQueryClient();
  const act = useSubmit();
  const w = WHERE[source];
  const allowed = BigInt(left) > 0n && can(w.permission);
  const q = useApi<{ bills?: BillRow[]; invoices?: InvoiceRow[] }>(
    w.bill ? '/accounting/bills' : '/accounting/invoices',
    { contactId: party.id, limit: 100 },
    { enabled: allowed },
  );
  const [target, setTarget] = useState('');
  const [amount, setAmount] = useState('');
  if (!allowed) return null;
  const thing = w.bill ? 'bill' : 'invoice';
  const rows: Array<BillRow | InvoiceRow> = (w.bill ? q.data?.bills : q.data?.invoices) ?? [];
  const owing = rows.filter(
    (r) =>
      r.number &&
      !r.foreign &&
      !['draft', 'cancelled', 'paid'].includes(r.status) &&
      BigInt(r.outstanding) > 0n,
  );
  const chosen = owing.find((r) => r.id === target);
  const smaller = (a: string) => (BigInt(a) < BigInt(left) ? BigInt(a) : BigInt(left));
  const max = chosen ? smaller(chosen.outstanding) : BigInt(left);
  const kobo = parseNairaToKobo(amount);
  const tooMuch = kobo !== null && kobo > max;
  return (
    <Card title={`Use what is left on a ${thing}`}>
      {owing.length === 0 ? (
        <p className="muted">
          {q.isPending
            ? `Looking for unpaid ${thing}s…`
            : q.isError
              ? `Could not load the unpaid ${thing}s.`
              : `There are no unpaid ${thing}s for ${party.name} at the moment. The ${formatNaira(left)} stays here as credit.`}
        </p>
      ) : (
        <>
          <div className="form-grid">
            <SelectField
              label={w.bill ? 'Bill' : 'Invoice'}
              value={target}
              onChange={(e) => {
                setTarget(e.target.value);
                const r = owing.find((x) => x.id === e.target.value);
                if (r) setAmount(formatNaira(smaller(r.outstanding).toString(), { symbol: false }));
              }}
            >
              <option value="">Choose one</option>
              {owing.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.number}, owing {formatNaira(r.outstanding)}
                </option>
              ))}
            </SelectField>
            <TextField
              label="Amount (₦)"
              inputMode="decimal"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              error={tooMuch ? `Not more than ${formatNaira(max.toString())}.` : undefined}
            />
          </div>
          <Button
            loading={act.pending}
            disabled={!chosen || kobo === null || kobo <= 0n || tooMuch}
            onClick={() =>
              void act.run(async () => {
                await api(`${w.path}/${id}/apply`, {
                  method: 'POST',
                  body: {
                    allocations: [
                      { [w.bill ? 'billId' : 'invoiceId']: target, amount: kobo!.toString() },
                    ],
                  },
                });
                await qc.invalidateQueries();
                setTarget('');
                setAmount('');
                toast(`Applied to the ${thing}`, 'success');
              })
            }
          >
            Apply
          </Button>
        </>
      )}
    </Card>
  );
}
