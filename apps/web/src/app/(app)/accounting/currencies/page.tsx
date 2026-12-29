'use client';
import {
  Alert,
  Badge,
  Button,
  buttonClass,
  Card,
  EmptyState,
  formatNaira,
  Modal,
  Money,
  PageHead,
  Skeleton,
  Stat,
  TextField,
  useToast,
} from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useState } from 'react';
import { ReasonModal } from '@/components/credit-refund';
import { ForeignAmount, validRate } from '@/components/currency-fields';
import { api } from '@/lib/api';
import { lagosToday, showDate } from '@/lib/invoice-form';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';
import { useSubmit } from '@/lib/use-submit';

interface Data {
  asOf: string;
  rates: Record<string, string | null>;
  missingRates: string[];
  balances: Array<{
    kind: 'customer' | 'supplier' | 'bank';
    id: string;
    label: string;
    name: string;
    currency: string;
    foreign: string;
    carried: string;
    rate: string | null;
    value: string | null;
  }>;
  difference: string;
  runs: Array<{
    id: string;
    asOf: string;
    rates: Record<string, string>;
    difference: string;
    status: 'posted' | 'reversed';
    entryId: string | null;
    by: string | null;
    reversalReason: string | null;
    canReverse: boolean;
  }>;
}
const PATH = '/accounting/currencies';
const KIND = { customer: 'Owed to you', supplier: 'You owe', bank: 'Bank account' } as const;
const HREF = {
  customer: '/accounting/invoices',
  supplier: '/accounting/bills',
  bank: '/banking/accounts',
} as const;
const trim = (rate: string) => (rate.includes('.') ? rate.replace(/\.?0+$/, '') : rate);
const gain = (kobo: string) => (BigInt(kobo) < 0n ? 'Loss' : 'Gain');
const size = (kobo: string) => (kobo.startsWith('-') ? kobo.slice(1) : kobo);

export default function ForeignBalancesPage() {
  const { can } = useSession();
  const toast = useToast();
  const qc = useQueryClient();
  const s = useSubmit();
  const [asOf, setAsOf] = useState(lagosToday());
  const [open, setOpen] = useState(false);
  const [rates, setRates] = useState<Record<string, string>>({});
  const [reversing, setReversing] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const allowed = can('accounting:period:read');
  const q = useApi<Data>(`${PATH}/balances`, { asOf }, { enabled: allowed && asOf !== '' });
  if (!allowed)
    return <Alert tone="warning">You do not have permission to see this. Ask the owner.</Alert>;
  const d = q.data;
  const used = Object.keys(d?.rates ?? {});
  const rateOf = (c: string) => rates[c] ?? trim(d?.rates[c] ?? '');
  const ready = used.every((c) => rateOf(c) !== '' && validRate(rateOf(c)));
  const run = () =>
    void s.run(async () => {
      await api(`${PATH}/revaluations`, {
        method: 'POST',
        body: { asOf, rates: Object.fromEntries(used.map((c) => [c, rateOf(c).trim()])) },
      });
      setOpen(false);
      setRates({});
      await qc.invalidateQueries();
      toast('Balances updated to the new rates');
    });
  return (
    <>
      <PageHead
        title="Foreign balances"
        sub="What is held or owed in other currencies, and what it is worth in naira on a day."
        actions={
          <>
            <Link className={buttonClass('secondary')} href="/settings/currencies">
              Exchange rates
            </Link>
            {can('accounting:period:approve') && used.length > 0 && (
              <Button onClick={() => setOpen(true)}>Update to the day&apos;s rates</Button>
            )}
          </>
        }
      />
      <div className="form-grid">
        <TextField
          label="On"
          type="date"
          value={asOf}
          max={lagosToday()}
          onChange={(e) => setAsOf(e.target.value)}
          hint="Usually the last day of the month you are closing."
        />
      </div>
      {q.isPending ? (
        <Skeleton lines={4} />
      ) : q.isError ? (
        <Alert tone="danger">{q.error.message}</Alert>
      ) : (
        <>
          {d!.missingRates.length > 0 && (
            <Alert tone="warning">
              There is no saved rate for {d!.missingRates.join(', ')} on this day. You can enter one
              when you update the balances.
            </Alert>
          )}
          {d!.balances.length === 0 ? (
            <EmptyState title="Nothing in other currencies">
              Unpaid invoices and bills in another currency, and foreign bank accounts, show here.
            </EmptyState>
          ) : (
            <>
              <div className="stats">
                <Stat
                  label={`${gain(d!.difference)} not yet in your books`}
                  icon="coins"
                  value={
                    <span data-testid="fx-difference">
                      <Money kobo={size(d!.difference)} />
                    </span>
                  }
                  hint={d!.difference === '0' ? 'Your books are up to date' : 'From rates changing'}
                />
              </div>
              <div
                className="table-wrap stack"
                tabIndex={0}
                role="region"
                aria-label="Balances in other currencies"
              >
                <table className="table">
                  <caption className="visually-hidden">Balances in other currencies</caption>
                  <thead>
                    <tr>
                      <th>What</th>
                      <th>Type</th>
                      <th className="num-col">Amount</th>
                      <th className="num-col">In your books</th>
                      <th className="num-col">Rate</th>
                      <th className="num-col">Worth</th>
                    </tr>
                  </thead>
                  <tbody>
                    {d!.balances.map((b) => (
                      <tr key={`${b.kind}:${b.id}`}>
                        <td>
                          <div>
                            <Link className="link" href={`${HREF[b.kind]}/${b.id}`}>
                              {b.kind === 'bank' ? b.name : b.label}
                            </Link>
                            {b.kind !== 'bank' && <div className="muted small">{b.name}</div>}
                          </div>
                        </td>
                        <td>{KIND[b.kind]}</td>
                        <td className="num-col">
                          <ForeignAmount currency={b.currency} minor={b.foreign} />
                        </td>
                        <td className="num-col">
                          <Money kobo={b.carried} />
                        </td>
                        <td className="num-col">{b.rate ? `₦${trim(b.rate)}` : 'None'}</td>
                        <td className="num-col">
                          {b.value === null ? 'Not known' : <Money kobo={b.value} />}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
          {d!.runs.length > 0 && (
            <Card title="Past updates">
              <ul className="list">
                {d!.runs.map((r) => (
                  <li key={r.id}>
                    <span>
                      {showDate(r.asOf)} · {gain(r.difference)} of{' '}
                      <strong>{formatNaira(size(r.difference))}</strong>{' '}
                      {r.status === 'reversed' && <Badge tone="neutral">Reversed</Badge>}
                      <span className="muted small" style={{ display: 'block' }}>
                        {Object.entries(r.rates)
                          .map(([c, v]) => `${c} at ₦${trim(v)}`)
                          .join(', ')}
                        {r.by ? ` · by ${r.by}` : ''}
                        {r.reversalReason ? ` · ${r.reversalReason}` : ''}
                      </span>
                    </span>
                    {r.canReverse && can('accounting:period:approve') && (
                      <Button small variant="ghost" onClick={() => setReversing(r.id)}>
                        Reverse
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            </Card>
          )}
        </>
      )}
      <Modal open={open} onClose={() => setOpen(false)} title="Update to the day's rates">
        <p className="muted small">
          Your unpaid foreign invoices, bills and bank accounts are brought to these rates on{' '}
          {showDate(asOf)}. The difference goes to exchange gains or losses.
        </p>
        <div className="form-grid">
          {used.map((c) => (
            <TextField
              key={c}
              label={`₦ per 1 ${c}`}
              inputMode="decimal"
              value={rateOf(c)}
              onChange={(e) => setRates({ ...rates, [c]: e.target.value })}
              required
              error={validRate(rateOf(c)) ? undefined : 'Enter a rate, for example 1550.25.'}
            />
          ))}
        </div>
        <div className="modal-actions">
          <Button allowReadOnly variant="ghost" onClick={() => setOpen(false)}>
            Cancel
          </Button>
          <Button loading={s.pending} disabled={!ready} onClick={run}>
            Update balances
          </Button>
        </div>
      </Modal>
      <ReasonModal
        open={reversing !== null}
        title="Reverse this update"
        text="The gain or loss is taken out of your books again."
        minLength={3}
        reason={reason}
        onReason={setReason}
        onClose={() => setReversing(null)}
        pending={s.pending}
        onConfirm={() =>
          void s.run(async () => {
            await api(`${PATH}/revaluations/${reversing}/reverse`, {
              method: 'POST',
              body: { reason: reason.trim() },
            });
            setReversing(null);
            setReason('');
            await qc.invalidateQueries();
            toast('Update reversed');
          })
        }
      />
    </>
  );
}
