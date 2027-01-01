'use client';

import { GIVING_FREQUENCIES } from '@barakah/contracts';
import {
  Badge,
  Button,
  Card,
  EmptyState,
  Icon,
  Money,
  RowActions,
  Skeleton,
  StatusBadge,
} from '@barakah/ui';
import Link from 'next/link';
import { useState } from 'react';
import { ActionForm, type FormAction } from '@/components/action-form';
import { type FundsData, koboToPlain, METHOD_LABEL, showDate, today } from '@/lib/foundation';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';
import { useSend } from '@/lib/use-send';

interface Plan {
  id: string;
  donor_id: string;
  donor_name: string;
  fund_name: string;
  campaign_name: string | null;
  amount_kobo: string;
  method: string;
  frequency_label: string;
  status: 'active' | 'paused' | 'ended';
  received_count: number;
  missed_count: number;
  received_kobo: string;
  waiting: string[];
  next_date: string | null;
}
interface Plans {
  plans: Plan[];
  waitingCount: number;
  waitingKobo: string;
}

const METHODS = Object.entries(METHOD_LABEL)
  .filter(([value]) => value !== 'in_kind')
  .map(([value, label]) => ({ value, label }));

/** Donations promised to come again and again: of one donor, or of everyone. */
export function GivingPlans({ donorId }: { donorId?: string }) {
  const { can } = useSession();
  const { send, pending } = useSend();
  const q = useApi<Plans>('/foundation/giving-plans', donorId ? { donorId } : undefined);
  const mayAdd = can('islamic:donation:create');
  const funds = useApi<FundsData>('/islamic/funds', undefined, { enabled: mayAdd });
  const [form, setForm] = useState<FormAction | null>(null);

  const add = () =>
    setForm({
      title: 'Add a regular donation',
      intro: 'This is a promise. It is counted only when the money arrives.',
      path: '/foundation/giving-plans',
      submit: 'Add',
      done: 'Regular donation added',
      extra: donorId ? { donorId } : undefined,
      fields: [
        ...(donorId
          ? []
          : [
              {
                name: 'donorId',
                label: 'Donor',
                kind: 'select' as const,
                options: (funds.data?.donors ?? []).map((d) => ({ value: d.id, label: d.name })),
              },
            ]),
        {
          name: 'fundId',
          label: 'Fund',
          kind: 'select',
          options: (funds.data?.funds ?? []).map((f) => ({ value: f.id, label: f.name })),
        },
        { name: 'amountKobo', label: 'Amount each time', kind: 'money' },
        {
          name: 'frequency',
          label: 'How often',
          kind: 'select',
          value: 'monthly',
          options: Object.entries(GIVING_FREQUENCIES).map(([value, label]) => ({ value, label })),
        },
        {
          name: 'method',
          label: 'How they pay',
          kind: 'select',
          value: 'bank_transfer',
          options: METHODS,
        },
        { name: 'firstDate', label: 'First donation', kind: 'date', value: today() },
        { name: 'endDate', label: 'Last day (optional)', kind: 'date', optional: true, value: '' },
        { name: 'notes', label: 'Note (optional)', optional: true },
      ],
    });
  const received = (g: Plan, dueDate: string) =>
    setForm({
      title: `Donation from ${g.donor_name}`,
      intro: `Promised for ${showDate(dueDate)}, to ${g.fund_name}.`,
      path: `/foundation/giving-plans/${g.id}/settle`,
      submit: 'Record donation',
      done: 'Donation recorded',
      extra: { dueDate, outcome: 'received' },
      fields: [
        {
          name: 'amountKobo',
          label: 'Amount received',
          kind: 'money',
          value: koboToPlain(g.amount_kobo),
        },
        { name: 'donationDate', label: 'Day it arrived', kind: 'date', value: today() },
        {
          name: 'method',
          label: 'How they paid',
          kind: 'select',
          value: g.method,
          options: METHODS,
        },
      ],
    });
  const status = (g: Plan, to: Plan['status'], done: string) => ({
    onSelect: () => send(`/foundation/giving-plans/${g.id}/status`, 'POST', done, { status: to }),
  });

  const plans = q.data?.plans ?? [];
  return (
    <Card title="Regular donations">
      <div className="toolbar">
        <p className="small muted">
          {q.data && q.data.waitingCount > 0 ? (
            <>
              {q.data.waitingCount} promised and not yet recorded,{' '}
              <Money kobo={q.data.waitingKobo} />. Promises are not in your books.
            </>
          ) : (
            'Donations promised to come again and again. They are counted only when the money arrives.'
          )}
        </p>
        {mayAdd && (
          <Button variant="secondary" disabled={!funds.data} onClick={add}>
            <Icon name="plus" size="sm" /> Add regular donation
          </Button>
        )}
      </div>
      {q.isLoading && <Skeleton />}
      {q.error && <p className="small muted">{q.error.message}</p>}
      {q.data && plans.length === 0 && (
        <EmptyState icon="refresh-cw" title="No regular donations yet" />
      )}
      {plans.length > 0 && (
        <div className="table-wrap stack">
          <table className="table">
            <thead>
              <tr>
                <th>{donorId ? 'Fund' : 'Donor'}</th>
                <th>How often</th>
                <th className="num-col">Each time</th>
                <th>Waiting for</th>
                <th className="num-col">Received so far</th>
                <th className="num-col">Action</th>
              </tr>
            </thead>
            <tbody>
              {plans.map((g) => {
                const due = g.waiting[0];
                return (
                  <tr key={g.id}>
                    <td>
                      {donorId ? (
                        g.fund_name
                      ) : (
                        <>
                          <Link href={`/foundation/donors/${g.donor_id}`}>{g.donor_name}</Link>
                          <div className="small muted">{g.fund_name}</div>
                        </>
                      )}
                      {g.campaign_name && <div className="small muted">{g.campaign_name}</div>}
                    </td>
                    <td>
                      {g.frequency_label}
                      {g.status !== 'active' && (
                        <div>
                          <StatusBadge status={g.status} />
                        </div>
                      )}
                    </td>
                    <td className="num num-col">
                      <Money kobo={g.amount_kobo} />
                    </td>
                    <td>
                      {due ? (
                        <>
                          {showDate(due)}{' '}
                          {g.waiting.length > 1 && (
                            <Badge tone="warning">{g.waiting.length} waiting</Badge>
                          )}
                        </>
                      ) : g.next_date ? (
                        <span className="muted">Next on {showDate(g.next_date)}</span>
                      ) : (
                        <span className="muted">Nothing</span>
                      )}
                    </td>
                    <td className="num num-col">
                      <Money kobo={g.received_kobo} />
                      <div className="small muted">
                        {g.received_count} received, {g.missed_count} missed
                      </div>
                    </td>
                    <td className="num-col">
                      <RowActions
                        title={`${g.donor_name}, ${g.fund_name}`}
                        actions={[
                          ...(due && mayAdd
                            ? [
                                { label: 'Record it', onSelect: () => received(g, due) },
                                {
                                  label: 'It did not come',
                                  disabled: pending,
                                  onSelect: () =>
                                    send(
                                      `/foundation/giving-plans/${g.id}/settle`,
                                      'POST',
                                      'Marked as missed',
                                      { dueDate: due, outcome: 'missed' },
                                    ),
                                },
                              ]
                            : []),
                          ...(can('islamic:donation:edit') && g.status === 'active'
                            ? [{ label: 'Pause', ...status(g, 'paused', 'Paused') }]
                            : []),
                          ...(can('islamic:donation:edit') && g.status === 'paused'
                            ? [{ label: 'Start again', ...status(g, 'active', 'Started again') }]
                            : []),
                          ...(can('islamic:donation:edit') && g.status !== 'ended'
                            ? [{ label: 'End', danger: true, ...status(g, 'ended', 'Ended') }]
                            : []),
                        ]}
                      />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {form && <ActionForm action={form} onClose={() => setForm(null)} />}
    </Card>
  );
}
