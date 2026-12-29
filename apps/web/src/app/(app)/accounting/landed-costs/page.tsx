'use client';
import {
  Alert,
  Badge,
  Button,
  Card,
  EmptyState,
  formatNaira,
  Money,
  PageHead,
  parseNairaToKobo,
  SelectField,
  Skeleton,
  TextField,
  useToast,
} from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useState } from 'react';
import { ReasonModal } from '@/components/credit-refund';
import { api } from '@/lib/api';
import { lagosToday, showDate } from '@/lib/invoice-form';
import { milliText } from '@/lib/quantity';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';
import { useSubmit } from '@/lib/use-submit';

interface LandedCost {
  id: string;
  number: string;
  date: string;
  costBill: { id: string; number: string };
  supplier: string;
  account: string;
  basis: 'value' | 'quantity';
  amount: string;
  toStock: string;
  toSold: string;
  goodsBills: string[];
  lines: Array<{ item: string; quantityMilli: string; share: string; toStock: string }>;
  status: 'posted' | 'reversed';
  reversalReason: string | null;
}
interface Charge {
  billId: string;
  number: string;
  date: string;
  supplier: string;
  accountId: string;
  account: string;
  free: string;
}
interface Data {
  landedCosts: LandedCost[];
  charges: Charge[];
  goodsBills: Array<{ id: string; number: string; date: string; supplier: string }>;
}

function LandedCostForm({ data, onClose }: { data: Data; onClose: () => void }) {
  const toast = useToast();
  const qc = useQueryClient();
  const s = useSubmit();
  const [chargeKey, setChargeKey] = useState('');
  const [amount, setAmount] = useState('');
  const [basis, setBasis] = useState<'value' | 'quantity'>('value');
  const [date, setDate] = useState(lagosToday());
  const [goods, setGoods] = useState<Set<string>>(new Set());
  const [tried, setTried] = useState(false);
  const keyOf = (c: Charge) => `${c.billId}:${c.accountId}`;
  const charge = data.charges.find((c) => keyOf(c) === chargeKey);
  const kobo = parseNairaToKobo(amount);
  const amountProblem =
    kobo === null || kobo <= 0n
      ? 'Enter an amount, for example 1,500.00.'
      : charge && kobo > BigInt(charge.free)
        ? `Not more than ${formatNaira(charge.free)}.`
        : undefined;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setTried(true);
    if (!charge || amountProblem || goods.size === 0 || !date) return;
    void s.run(async () => {
      const done = await api<LandedCost>('/accounting/landed-costs', {
        method: 'POST',
        body: {
          date,
          costBillId: charge.billId,
          accountId: charge.accountId,
          amount: kobo!.toString(),
          basis,
          goodsBillIds: [...goods],
        },
      });
      await qc.invalidateQueries();
      toast(`${done.number} added to the cost of the goods`, 'success');
      onClose();
    });
  };
  return (
    <Card title="Add a charge to the cost of goods">
      <form onSubmit={submit} noValidate>
        <div className="form-grid">
          <SelectField
            label="Charge"
            value={chargeKey}
            onChange={(e) => {
              setChargeKey(e.target.value);
              const c = data.charges.find((x) => keyOf(x) === e.target.value);
              setAmount(c ? formatNaira(c.free, { symbol: false }) : '');
            }}
            hint="Record the freight, duty or clearing bill first. It then shows here."
            error={tried && !charge ? 'Choose the charge.' : undefined}
            required
          >
            <option value="">Choose…</option>
            {data.charges.map((c) => (
              <option key={keyOf(c)} value={keyOf(c)}>
                {c.number} {c.supplier}: {c.account}, {formatNaira(c.free)}
              </option>
            ))}
          </SelectField>
          <TextField
            label="Amount to add (₦)"
            inputMode="decimal"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            error={tried ? amountProblem : undefined}
            required
          />
          <SelectField
            label="Share it by"
            value={basis}
            onChange={(e) => setBasis(e.target.value as 'value' | 'quantity')}
            hint={
              basis === 'value'
                ? 'Dearer goods take more of the charge.'
                : 'Each unit takes the same.'
            }
          >
            <option value="value">What the goods cost</option>
            <option value="quantity">How many there are</option>
          </SelectField>
          <TextField
            label="Date"
            type="date"
            value={date}
            onChange={(e) => setDate(e.target.value)}
            required
          />
        </div>
        <fieldset className="field">
          <legend>Bills the goods came on</legend>
          {data.goodsBills.length === 0 && (
            <p className="muted small">No recorded bill has stock items on it yet.</p>
          )}
          <div style={{ maxBlockSize: 260, overflowY: 'auto' }}>
            {data.goodsBills.map((b) => (
              <label key={b.id} className="check">
                <input
                  type="checkbox"
                  checked={goods.has(b.id)}
                  onChange={() =>
                    setGoods((g) => {
                      const n = new Set(g);
                      if (!n.delete(b.id)) n.add(b.id);
                      return n;
                    })
                  }
                />{' '}
                {b.number} {b.supplier}, {showDate(b.date)}
              </label>
            ))}
          </div>
          {tried && goods.size === 0 && (
            <small role="alert" style={{ color: 'var(--danger-text)' }}>
              Choose at least one bill.
            </small>
          )}
        </fieldset>
        <p className="muted small">
          Goods still in the store take their share into stock. Goods already sold, or moved to
          another store, take theirs into cost of sales, so add charges before moving goods.
        </p>
        <div className="form-actions submit-first">
          <Button type="submit" loading={s.pending}>
            Add to cost
          </Button>
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
        </div>
      </form>
    </Card>
  );
}

export default function LandedCostsPage() {
  const { can } = useSession();
  const toast = useToast();
  const qc = useQueryClient();
  const s = useSubmit();
  const allowed = can('accounting:bill:read');
  const mayAdd = can('accounting:bill:approve');
  const q = useApi<Data>('/accounting/landed-costs', undefined, { enabled: allowed });
  const [adding, setAdding] = useState(false);
  const [undo, setUndo] = useState<LandedCost | null>(null);
  const [reason, setReason] = useState('');
  if (!allowed) return <Alert tone="warning">You do not have permission to see bills.</Alert>;
  return (
    <>
      <PageHead
        title="Landed costs"
        sub="Freight, duty and clearing charges added to what the goods cost you."
        actions={
          mayAdd && q.data && !adding ? (
            <Button onClick={() => setAdding(true)}>Add a charge</Button>
          ) : undefined
        }
      />
      {adding && q.data && <LandedCostForm data={q.data} onClose={() => setAdding(false)} />}
      {q.isPending ? (
        <Skeleton lines={5} />
      ) : q.isError ? (
        <Alert tone="danger">{q.error.message}</Alert>
      ) : q.data.landedCosts.length === 0 ? (
        !adding && (
          <EmptyState title="No charges added yet">
            Record the freight or duty bill, then add it to the goods it brought in.
          </EmptyState>
        )
      ) : (
        q.data.landedCosts.map((l) => (
          <Card key={l.id} title={`${l.number}, from ${l.costBill.number} ${l.supplier}`}>
            <p>
              {l.status === 'reversed' && <Badge tone="neutral">Reversed</Badge>}{' '}
              <strong>
                <Money kobo={l.amount} />
              </strong>{' '}
              <span className="muted">
                · {showDate(l.date)} · {l.account}
              </span>
            </p>
            <p className="muted small">
              {formatNaira(l.toStock)} went into stock and {formatNaira(l.toSold)} into cost of
              sales. Goods from {l.goodsBills.join(', ')}, shared by{' '}
              {l.basis === 'value' ? 'what they cost' : 'how many there are'}.
              {l.reversalReason ? ` Reversed: ${l.reversalReason}.` : ''}
            </p>
            <div
              className="table-wrap stack"
              tabIndex={0}
              role="region"
              aria-label={`Goods in ${l.number}`}
            >
              <table className="table">
                <caption className="visually-hidden">Goods in {l.number}</caption>
                <thead>
                  <tr>
                    <th>Item</th>
                    <th className="num-col">Quantity</th>
                    <th className="num-col">Share</th>
                    <th className="num-col">Into stock</th>
                  </tr>
                </thead>
                <tbody>
                  {l.lines.map((x, i) => (
                    <tr key={i}>
                      <td>{x.item}</td>
                      <td className="num-col">{milliText(x.quantityMilli)}</td>
                      <td className="num-col">
                        <Money kobo={x.share} />
                      </td>
                      <td className="num-col">
                        <Money kobo={x.toStock} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {l.status === 'posted' && mayAdd && (
              <Button
                small
                variant="ghost"
                aria-label={`Reverse ${l.number}`}
                onClick={() => {
                  setReason('');
                  setUndo(l);
                }}
              >
                Reverse
              </Button>
            )}
          </Card>
        ))
      )}
      <ReasonModal
        open={undo !== null}
        title={`Reverse ${undo?.number ?? ''}`}
        text="The charge goes back to the account it was recorded in, and the goods go back to their earlier cost."
        minLength={3}
        reason={reason}
        onReason={setReason}
        onClose={() => setUndo(null)}
        pending={s.pending}
        onConfirm={() =>
          void s.run(async () => {
            await api(`/accounting/landed-costs/${undo!.id}/reverse`, {
              method: 'POST',
              body: { reason: reason.trim() },
            });
            await qc.invalidateQueries();
            setUndo(null);
            toast('Landed cost reversed', 'success');
          })
        }
      />
    </>
  );
}
