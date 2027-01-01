'use client';
import { Alert, Badge, Button, formatNaira, Modal, Money, Skeleton } from '@barakah/ui';
import Link from 'next/link';
import type { FormAction } from '@/components/action-form';
import { showDate } from '@/lib/invoice-form';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';

interface Plan {
  id: string;
  number: string;
  title: string;
  monthlyPaymentKobo: string;
  annualRateBp: number | null;
  paidIn: 'arrears' | 'advance';
  monthsLeft: number;
  monthlyDepreciationKobo: string;
  past: Array<{
    kind: 'payment' | 'depreciation' | 'change' | 'end';
    date: string;
    principalKobo: string;
    costKobo: string;
    changeKobo: string;
    note: string | null;
    entryId: string;
  }>;
  planned: Array<{
    due: string;
    late: boolean;
    paymentKobo: string;
    principalKobo: string;
    costKobo: string;
    leftKobo: string;
  }>;
}
const plain = (kobo: string) => formatNaira(kobo, { symbol: false });
const WHAT = {
  payment: 'Payment',
  depreciation: 'Depreciation',
  change: 'Changed',
  end: 'Ended early',
} as const;

/** What a lease has paid, what it still has to pay, and changing or ending it. */
export function LeasePlan({
  id,
  onAction,
  onClose,
}: {
  id: string;
  onAction: (a: FormAction) => void;
  onClose: () => void;
}) {
  const { can } = useSession();
  const at = `/accounting/management/leases/${id}`;
  const q = useApi<Plan>(`${at}/schedule`);
  const p = q.data;
  const start = (a: FormAction) => {
    onAction(a);
    onClose();
  };
  const pay = (d: Plan): FormAction => ({
    title: `Pay ${d.number}`,
    intro: `The next payment, due ${showDate(d.planned[0]!.due)}. This records money that has moved; it does not send any.`,
    path: `${at}/payments`,
    submit: 'Record payment',
    done: 'Lease payment recorded',
    fields: [
      { name: 'date', label: 'Date', kind: 'date' },
      {
        name: 'principalKobo',
        label: 'Part that reduces the lease owed (₦)',
        kind: 'money',
        value: plain(d.planned[0]!.principalKobo),
      },
      {
        name: 'costKobo',
        label: 'Lease cost (₦)',
        kind: 'money',
        optional: true,
        value: plain(d.planned[0]!.costKobo),
      },
      { name: 'bankAccountId', label: 'Paid from', kind: 'bank' },
    ],
  });
  const depreciate = (d: Plan): FormAction => ({
    title: `Depreciate ${d.number}`,
    intro: `One month’s share is ${formatNaira(d.monthlyDepreciationKobo)}.`,
    path: `${at}/depreciation`,
    submit: 'Post depreciation',
    done: 'Depreciation posted',
    fields: [
      { name: 'date', label: 'Date', kind: 'date' },
      {
        name: 'amountKobo',
        label: 'Amount (₦)',
        kind: 'money',
        value: plain(d.monthlyDepreciationKobo),
      },
    ],
  });
  const change = (d: Plan): FormAction => ({
    title: `Change ${d.number}`,
    intro:
      'For a lease agreed again: longer, shorter, or at another payment. What is owed is worked out again from this date.',
    path: `${at}/change`,
    submit: 'Change the lease',
    done: 'Lease changed',
    fields: [
      { name: 'date', label: 'From', kind: 'date' },
      { name: 'monthsLeft', label: 'Months left', kind: 'number', value: String(d.monthsLeft) },
      {
        name: 'monthlyPaymentKobo',
        label: 'Monthly payment (₦)',
        kind: 'money',
        value: plain(d.monthlyPaymentKobo),
      },
      {
        name: 'annualRateBp',
        label: 'Yearly rate (%)',
        kind: 'percent',
        optional: true,
        value: d.annualRateBp ? String(d.annualRateBp / 100) : '',
      },
      {
        name: 'valueKobo',
        label: 'Value of the payments left today (₦)',
        kind: 'money',
        optional: true,
        hint: 'Leave blank to work it out from the rate.',
      },
      { name: 'reason', label: 'Reason', min: 3 },
    ],
  });
  const end = (d: Plan): FormAction => ({
    title: `End ${d.number} early`,
    intro:
      'The lease is taken out of what you own and owe. What is left over is recorded as a gain or a loss.',
    path: `${at}/end`,
    submit: 'End the lease',
    done: 'Lease ended',
    danger: true,
    fields: [
      { name: 'date', label: 'Last day', kind: 'date' },
      { name: 'paymentKobo', label: 'Paid to end it (₦)', kind: 'money', optional: true },
      { name: 'bankAccountId', label: 'Paid from', kind: 'bank' },
      { name: 'reason', label: 'Reason', min: 3 },
    ],
  });
  return (
    <Modal open onClose={onClose} title={p ? `${p.number}: ${p.title}` : 'Lease payments'}>
      {q.isPending ? (
        <Skeleton lines={6} />
      ) : q.isError ? (
        <Alert tone="danger">{q.error.message}</Alert>
      ) : (
        <div className="stack">
          {q.data.planned.length > 0 && (
            <div className="actions">
              {can('accounting:payment:create') && (
                <Button small onClick={() => start(pay(q.data))}>
                  Record next payment
                </Button>
              )}
              {can('accounting:journal:approve') && (
                <>
                  {q.data.monthlyDepreciationKobo !== '0' && (
                    <Button small variant="secondary" onClick={() => start(depreciate(q.data))}>
                      Depreciate a month
                    </Button>
                  )}
                  <Button small variant="secondary" onClick={() => start(change(q.data))}>
                    Change the lease
                  </Button>
                  <Button small variant="ghost" onClick={() => start(end(q.data))}>
                    End it early
                  </Button>
                </>
              )}
            </div>
          )}
          <h3>Still to pay</h3>
          {q.data.planned.length === 0 ? (
            <p className="muted">Nothing is left to pay.</p>
          ) : (
            <div className="table-wrap" tabIndex={0} role="region" aria-label="Payments to make">
              <table className="table">
                <thead>
                  <tr>
                    <th>Due</th>
                    <th className="num-col">Payment</th>
                    <th className="num-col">Reduces what is owed</th>
                    <th className="num-col">Cost</th>
                    <th className="num-col">Owed after</th>
                  </tr>
                </thead>
                <tbody>
                  {q.data.planned.map((r) => (
                    <tr key={r.due}>
                      <td>
                        {showDate(r.due)} {r.late && <Badge tone="warning">Late</Badge>}
                      </td>
                      <td className="num-col">
                        <Money kobo={r.paymentKobo} />
                      </td>
                      <td className="num-col">
                        <Money kobo={r.principalKobo} />
                      </td>
                      <td className="num-col">
                        <Money kobo={r.costKobo} />
                      </td>
                      <td className="num-col">
                        <Money kobo={r.leftKobo} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {q.data.past.length > 0 && (
            <>
              <h3>Recorded so far</h3>
              <ul className="list">
                {q.data.past.map((e) => (
                  <li key={e.entryId}>
                    <span>
                      {showDate(e.date)} ·{' '}
                      {can('accounting:journal:read') ? (
                        <Link className="link" href={`/accounting/journal-entries/${e.entryId}`}>
                          {WHAT[e.kind]}
                        </Link>
                      ) : (
                        WHAT[e.kind]
                      )}
                      {e.note ? <span className="muted small"> · {e.note}</span> : null}
                    </span>
                    <Money
                      kobo={
                        e.kind === 'change' || e.kind === 'end'
                          ? e.changeKobo
                          : (BigInt(e.principalKobo) + BigInt(e.costKobo)).toString()
                      }
                    />
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}
    </Modal>
  );
}
