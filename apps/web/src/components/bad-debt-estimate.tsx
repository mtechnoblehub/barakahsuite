'use client';
import { Alert, Button, Card, formatNaira, Money, Skeleton } from '@barakah/ui';
import { useState } from 'react';
import { ActionForm, type FormAction } from '@/components/action-form';
import { showDate } from '@/lib/invoice-form';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';

interface Estimate {
  asOf: string;
  bands: number[];
  rates: number[];
  isSet: boolean;
  rows: Array<{ label: string; owed: string; rateBp: number; expectedLoss: string }>;
  needed: string;
  held: string;
  change: string;
  waiting: boolean;
}
const RATES = ['r0', 'r1', 'r2', 'r3', 'r4'];
const DAYS = ['d1', 'd2', 'd3'];

/** What to set aside for bad debts, from how late each debt is. */
export function BadDebtEstimate() {
  const { can } = useSession();
  const q = useApi<Estimate>('/accounting/bad-debts/estimate');
  const [action, setAction] = useState<FormAction | null>(null);
  if (q.isPending) return <Skeleton lines={5} />;
  if (q.isError) return <Alert tone="danger">{q.error.message}</Alert>;
  const e = q.data;
  const change = BigInt(e.change);
  const rates: FormAction = {
    title: 'How much you do not expect to get',
    intro:
      'The later a debt is, the less of it usually comes in. Use what happened with your own customers before.',
    path: '/accounting/bad-debts/rates',
    method: 'PUT',
    submit: 'Save',
    done: 'Rates saved',
    fields: [
      ...DAYS.map((name, n) => ({
        name,
        label: `Band ${n + 1} ends after (days late)`,
        kind: 'number' as const,
        value: String(e.bands[n]),
      })),
      ...['Not yet late', 'Band 1', 'Band 2', 'Band 3', 'Later than band 3'].map((label, n) => ({
        name: RATES[n]!,
        label: `${label}: % not expected`,
        kind: 'percent' as const,
        optional: true,
        value: e.rates[n] ? String(e.rates[n]! / 100) : '',
      })),
    ],
    body: (v) => ({ bands: DAYS.map((d) => v[d]), rates: RATES.map((r) => v[r] ?? 0) }),
  };
  const apply: FormAction = {
    title: change > 0n ? 'Set more aside' : 'Set less aside',
    intro: `Late debts call for ${formatNaira(e.needed)}, and ${formatNaira(e.held)} is set aside now.`,
    path: '/accounting/bad-debts/apply-estimate',
    submit: 'Record it',
    done: 'Bad debt allowance recorded',
    fields: [
      { name: 'date', label: 'Date', kind: 'date' },
      { name: 'reason', label: 'Reason', min: 3, value: 'Reviewed from how late debts are' },
    ],
  };
  return (
    <Card title="What late debts call for">
      {!e.isSet && (
        <p className="muted">
          Say how much of each late band you do not expect to get, and the amount to set aside is
          worked out for you.
        </p>
      )}
      <div className="table-wrap" tabIndex={0} role="region" aria-label="What late debts call for">
        <table className="table">
          <caption className="visually-hidden">Late debts at {showDate(e.asOf)}</caption>
          <thead>
            <tr>
              <th>How late</th>
              <th className="num-col">Owed</th>
              <th className="num-col">Not expected</th>
              <th className="num-col">To set aside</th>
            </tr>
          </thead>
          <tbody>
            {e.rows.map((r) => (
              <tr key={r.label}>
                <td>{r.label}</td>
                <td className="num-col">
                  <Money kobo={r.owed} />
                </td>
                <td className="num-col">{r.rateBp / 100}%</td>
                <td className="num-col">
                  <Money kobo={r.expectedLoss} />
                </td>
              </tr>
            ))}
            <tr className="report-total">
              <td colSpan={3}>Total to set aside</td>
              <td className="num-col">
                <Money kobo={e.needed} />
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      {e.waiting && <p className="muted small">A change is waiting for approval.</p>}
      <div className="actions">
        {can('accounting:payment:approve') && (
          <Button small variant="secondary" onClick={() => setAction(rates)}>
            Change the rates
          </Button>
        )}
        {can('accounting:payment:create') && e.isSet && change !== 0n && !e.waiting && (
          <Button small onClick={() => setAction(apply)}>
            {change > 0n
              ? `Set ${formatNaira(e.change)} more aside`
              : `Set ${formatNaira((-change).toString())} less aside`}
          </Button>
        )}
      </div>
      {action && <ActionForm key={action.title} action={action} onClose={() => setAction(null)} />}
    </Card>
  );
}
