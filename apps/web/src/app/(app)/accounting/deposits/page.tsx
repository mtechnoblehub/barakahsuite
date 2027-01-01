'use client';
import type { DepositDirection } from '@barakah/contracts';
import {
  Alert,
  Badge,
  Button,
  Card,
  EmptyState,
  formatNaira,
  Money,
  PageHead,
  Skeleton,
  Stat,
} from '@barakah/ui';
import { useState } from 'react';
import {
  type ActionField,
  ActionForm,
  type FormAction,
  reverseAction,
} from '@/components/action-form';
import { ExportRows } from '@/components/list-export';
import { lagosToday, showDate } from '@/lib/invoice-form';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';
import type { Contact } from '@/lib/types';

interface Deposit {
  id: string;
  number: string;
  direction: DepositDirection;
  contact: { id: string; name: string };
  date: string;
  dueBack: string | null;
  amount: string;
  left: string;
  description: string;
  status: 'posted' | 'reversed';
  entryId: string;
  events: Array<{
    id: string;
    kind: 'returned' | 'kept';
    date: string;
    amount: string;
    note: string;
    entryId: string;
    reversed: boolean;
  }>;
}
const PATH = '/accounting/security-deposits';
const moneyFields = (bank: string): ActionField[] => [
  {
    name: 'method',
    label: 'How it was paid',
    kind: 'select',
    value: 'bank_transfer',
    options: [
      { value: 'bank_transfer', label: 'Bank transfer' },
      { value: 'cash', label: 'Cash' },
      { value: 'cheque', label: 'Cheque' },
    ],
  },
  { name: 'bankAccountId', label: bank, kind: 'bank', when: (v) => v.method !== 'cash' },
];

export default function DepositsPage() {
  const { can } = useSession();
  const mayRead = can('accounting:payment:read');
  const mayRecord = can('accounting:payment:approve');
  const q = useApi<{ deposits: Deposit[]; held: Record<DepositDirection, string> }>(
    PATH,
    undefined,
    { enabled: mayRead },
  );
  const contacts = useApi<{ contacts: Contact[] }>(
    '/accounting/contacts',
    { limit: 200 },
    { enabled: mayRecord },
  );
  const [action, setAction] = useState<FormAction | null>(null);
  if (!mayRead)
    return <Alert tone="warning">You do not have permission to see security deposits.</Alert>;

  const add = (direction: DepositDirection): FormAction => ({
    title: direction === 'paid' ? 'Deposit you paid' : 'Deposit you received',
    intro:
      direction === 'paid'
        ? 'Money you gave as security and expect back, for example to a landlord. It is not a cost.'
        : 'Money you hold as security and will give back. It is not income.',
    path: PATH,
    extra: { direction },
    submit: 'Record deposit',
    done: 'Deposit recorded',
    fields: [
      {
        name: 'contactId',
        label: direction === 'paid' ? 'Paid to' : 'Received from',
        kind: 'select',
        options: (contacts.data?.contacts ?? []).map((c) => ({ value: c.id, label: c.name })),
      },
      { name: 'amount', label: 'Amount (₦)', kind: 'money' },
      { name: 'date', label: 'Date', kind: 'date' },
      { name: 'dueBack', label: 'Expected back on', kind: 'date', optional: true, value: '' },
      ...moneyFields(direction === 'paid' ? 'Paid from' : 'Paid into'),
      { name: 'description', label: 'What it is for', min: 2 },
    ],
  });
  const settle = (d: Deposit, kind: 'returned' | 'kept'): FormAction => ({
    title: kind === 'returned' ? `Deposit ${d.number} returned` : `Deposit ${d.number} kept`,
    intro:
      kind === 'returned'
        ? `${formatNaira(d.left)} is still held. This records money that has moved; it does not send any.`
        : d.direction === 'paid'
          ? `${formatNaira(d.left)} is still held. What ${d.contact.name} keeps becomes your cost.`
          : `${formatNaira(d.left)} is still held. What you keep becomes income, or pays what they owe.`,
    path: `${PATH}/${d.id}/settle`,
    extra: { kind },
    submit: 'Record it',
    done: 'Deposit updated',
    fields: [
      {
        name: 'amount',
        label: 'Amount (₦)',
        kind: 'money',
        value: formatNaira(d.left, { symbol: false }),
      },
      { name: 'date', label: 'Date', kind: 'date' },
      ...(kind === 'returned'
        ? moneyFields(d.direction === 'paid' ? 'Paid into' : 'Paid from')
        : [
            {
              name: 'accountId',
              label: 'Record it as',
              kind: 'account' as const,
              types: d.direction === 'paid' ? ['expense'] : ['income', 'liability'],
            },
          ]),
      { name: 'note', label: 'Reason', min: 3 },
    ],
  });
  const undo = (title: string, entryId: string) =>
    reverseAction(
      title,
      `/accounting/journal-entries/${entryId}/reverse`,
      'The record stays in your history, and the books go back to how they were.',
      'Reversed',
    );
  const late = (d: Deposit) => d.left !== '0' && d.dueBack !== null && d.dueBack < lagosToday();

  return (
    <>
      <PageHead
        title="Security deposits"
        sub="Money given or held as security until it is returned."
        actions={
          <div className="actions">
            {q.data && (
              <ExportRows
                fileName="security-deposits"
                rows={q.data.deposits}
                columns={[
                  { title: 'Number', value: (r) => r.number },
                  { title: 'Date', value: (r) => r.date },
                  { title: 'With', value: (r) => r.contact.name },
                  { title: 'Paid or received', value: (r) => r.direction },
                  { title: 'What for', value: (r) => r.description },
                  { title: 'Amount (NGN)', value: (r) => Number(r.amount) / 100 },
                  { title: 'Still held (NGN)', value: (r) => Number(r.left) / 100 },
                  { title: 'Expected back', value: (r) => r.dueBack ?? '' },
                  { title: 'Status', value: (r) => r.status },
                ]}
              />
            )}
            {mayRecord && (
              <>
                <Button variant="secondary" onClick={() => setAction(add('received'))}>
                  Deposit received
                </Button>
                <Button onClick={() => setAction(add('paid'))}>Deposit paid</Button>
              </>
            )}
          </div>
        }
      />
      {q.isPending ? (
        <Skeleton lines={6} />
      ) : q.isError ? (
        <Alert tone="danger">{q.error.message}</Alert>
      ) : (
        <>
          <div className="stats">
            <Stat
              icon="wallet"
              label="Paid, to come back to you"
              value={<Money kobo={q.data.held.paid} />}
            />
            <Stat
              icon="shield-check"
              label="Held, to give back"
              value={<Money kobo={q.data.held.received} />}
            />
          </div>
          <Card title="Deposits">
            {q.data.deposits.length === 0 ? (
              <EmptyState icon="shield-check" title="No deposits recorded yet">
                Record deposits for rent or equipment here, and not as a cost or a sale.
              </EmptyState>
            ) : (
              <div className="table-wrap" tabIndex={0} role="region" aria-label="Security deposits">
                <table className="table">
                  <caption className="visually-hidden">Security deposits</caption>
                  <thead>
                    <tr>
                      <th>Number</th>
                      <th>Date</th>
                      <th>With</th>
                      <th className="num-col">Amount</th>
                      <th className="num-col">Still held</th>
                      <th>
                        <span className="visually-hidden">Actions</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {q.data.deposits.map((d) => (
                      <tr key={d.id} className={d.status === 'reversed' ? 'muted' : undefined}>
                        <td>
                          {d.number}
                          {d.status === 'reversed' && (
                            <div>
                              <Badge tone="danger">Reversed</Badge>
                            </div>
                          )}
                        </td>
                        <td>
                          {showDate(d.date)}
                          {d.dueBack && (
                            <div className="muted small">Back by {showDate(d.dueBack)}</div>
                          )}
                          {late(d) && <Badge tone="warning">Overdue</Badge>}
                        </td>
                        <td>
                          {d.contact.name}
                          <div className="muted small">
                            {d.direction === 'paid' ? 'Paid' : 'Received'}: {d.description}
                          </div>
                          {d.events.map((e) => (
                            <div key={e.id} className="muted small">
                              {formatNaira(e.amount)} {e.kind} on {showDate(e.date)}: {e.note}
                              {e.reversed ? (
                                ' (reversed)'
                              ) : mayRecord ? (
                                <Button
                                  small
                                  variant="ghost"
                                  aria-label={`Reverse ${formatNaira(e.amount)} ${e.kind} on ${d.number}`}
                                  onClick={() =>
                                    setAction(undo(`Reverse this part of ${d.number}`, e.entryId))
                                  }
                                >
                                  Reverse
                                </Button>
                              ) : null}
                            </div>
                          ))}
                        </td>
                        <td className="num-col">
                          <Money kobo={d.amount} />
                        </td>
                        <td className="num-col">
                          <Money kobo={d.left} />
                        </td>
                        <td>
                          {mayRecord && d.status === 'posted' && (
                            <div className="actions">
                              {d.left !== '0' && (
                                <>
                                  <Button
                                    small
                                    variant="secondary"
                                    onClick={() => setAction(settle(d, 'returned'))}
                                  >
                                    Returned
                                  </Button>
                                  <Button
                                    small
                                    variant="ghost"
                                    onClick={() => setAction(settle(d, 'kept'))}
                                  >
                                    Kept
                                  </Button>
                                </>
                              )}
                              {d.left === d.amount && (
                                <Button
                                  small
                                  variant="ghost"
                                  onClick={() =>
                                    setAction(undo(`Reverse deposit ${d.number}`, d.entryId))
                                  }
                                >
                                  Reverse
                                </Button>
                              )}
                            </div>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        </>
      )}
      {action && <ActionForm key={action.title} action={action} onClose={() => setAction(null)} />}
    </>
  );
}
