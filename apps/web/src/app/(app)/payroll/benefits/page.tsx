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
  Skeleton,
  Stat,
  TextField,
} from '@barakah/ui';
import { useState } from 'react';
import { ActionForm, type FormAction, reverseAction } from '@/components/action-form';
import { ExportRows } from '@/components/list-export';
import { PostingRequests } from '@/components/posting-requests';
import { showDate } from '@/lib/invoice-form';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';

interface Benefits {
  asOf: string;
  policy: {
    isSet: boolean;
    leaveTypeId: string | null;
    workingDaysPerMonth: number;
    gratuityBp: number;
    gratuityAfterMonths: number;
  };
  leaveTypes: Array<{ id: string; name: string }>;
  staff: Array<{
    employeeId: string;
    name: string;
    staffNo: string;
    noSalary: boolean;
    leaveDays: number;
    leaveKobo: string;
    gratuityKobo: string;
  }>;
  heldKobo: string;
  changeKobo: string;
  leaveKobo: string;
  gratuityKobo: string;
  waiting: boolean;
  runs: Array<{
    id: string;
    number: string;
    asOf: string;
    changeKobo: string;
    entryId: string;
    reversed: boolean;
  }>;
  payments: Array<{
    id: string;
    number: string;
    employee: string;
    kind: 'leave' | 'gratuity';
    date: string;
    amount: string;
    entryId: string;
    reversed: boolean;
  }>;
}
const PATH = '/payroll/benefits';

export default function BenefitsPage() {
  const { can } = useSession();
  const mayRead = can('payroll:run:read');
  const mayRecord = can('payroll:run:approve');
  const [asOf, setAsOf] = useState('');
  const q = useApi<Benefits>(PATH, asOf ? { asOf } : undefined, { enabled: mayRead });
  const [action, setAction] = useState<FormAction | null>(null);
  if (!mayRead)
    return <Alert tone="warning">You do not have permission to see leave and gratuity.</Alert>;
  const d = q.data;
  const policy = (b: Benefits): FormAction => ({
    title: 'How leave and gratuity are worked out',
    path: `${PATH}/policy`,
    method: 'PUT',
    submit: 'Save',
    done: 'Policy saved',
    fields: [
      {
        name: 'leaveTypeId',
        label: 'Leave you pay for when it is not taken',
        kind: 'select',
        optional: true,
        value: b.policy.leaveTypeId ?? '',
        options: b.leaveTypes.map((t) => ({ value: t.id, label: t.name })),
        hint: 'Choose None if untaken leave is never paid.',
      },
      {
        name: 'workingDaysPerMonth',
        label: 'Working days in a month',
        kind: 'number',
        value: String(b.policy.workingDaysPerMonth),
      },
      {
        name: 'gratuityBp',
        label: 'Gratuity: % of a month’s pay for each year worked',
        kind: 'percent',
        optional: true,
        value: b.policy.gratuityBp ? String(b.policy.gratuityBp / 100) : '',
        hint: '100 is one month’s pay for each year. Leave blank for no gratuity.',
      },
      {
        name: 'gratuityAfterMonths',
        label: 'Months worked before gratuity starts',
        kind: 'number',
        optional: true,
        value: b.policy.gratuityAfterMonths ? String(b.policy.gratuityAfterMonths) : '',
      },
    ],
    body: (v) => ({
      leaveTypeId: v.leaveTypeId ?? null,
      workingDaysPerMonth: v.workingDaysPerMonth,
      gratuityBp: v.gratuityBp ?? 0,
      gratuityAfterMonths: v.gratuityAfterMonths ?? 0,
    }),
  });
  const pay = (b: Benefits): FormAction => ({
    title: 'Record leave or gratuity paid',
    intro: `${formatNaira(b.heldKobo)} is set aside. This records money you have paid; it does not send any. For tax on it, pay it through a payroll run instead.`,
    path: `${PATH}/payments`,
    submit: 'Record payment',
    done: 'Payment recorded',
    fields: [
      {
        name: 'employeeId',
        label: 'Paid to',
        kind: 'select',
        options: b.staff.map((s) => ({ value: s.employeeId, label: `${s.name} (${s.staffNo})` })),
      },
      {
        name: 'kind',
        label: 'What for',
        kind: 'select',
        value: 'leave',
        options: [
          { value: 'leave', label: 'Leave not taken' },
          { value: 'gratuity', label: 'Gratuity' },
        ],
      },
      { name: 'amount', label: 'Amount (₦)', kind: 'money' },
      { name: 'date', label: 'Date', kind: 'date' },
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
      {
        name: 'bankAccountId',
        label: 'Paid from',
        kind: 'bank',
        when: (v) => v.method !== 'cash',
      },
    ],
  });
  const record = (b: Benefits): FormAction => ({
    title: 'Set aside what staff have earned',
    intro: `Staff had earned ${formatNaira((BigInt(b.leaveKobo) + BigInt(b.gratuityKobo)).toString())} by ${showDate(b.asOf)}, and ${formatNaira(b.heldKobo)} is set aside now. The difference is recorded.`,
    path: `${PATH}/runs`,
    extra: { asOf: b.asOf },
    submit: 'Record it',
    done: 'Leave and gratuity recorded',
    fields: [],
  });
  const undo = (number: string, entryId: string) =>
    setAction(
      reverseAction(
        `Reverse ${number}`,
        `/accounting/journal-entries/${entryId}/reverse`,
        'The record stays in your history, and the books go back to how they were.',
        'Reversed',
      ),
    );
  const mayUndo = can('accounting:journal:approve');
  return (
    <>
      <PageHead
        title="Leave and gratuity"
        sub="What staff have earned and not yet been given, set aside month by month."
        actions={
          d && (
            <div className="actions">
              <ExportRows
                fileName="leave-and-gratuity"
                rows={d.staff}
                columns={[
                  { title: 'Staff no.', value: (r) => r.staffNo },
                  { title: 'Name', value: (r) => r.name },
                  { title: 'Leave days not taken', value: (r) => r.leaveDays },
                  { title: 'Leave (NGN)', value: (r) => Number(r.leaveKobo) / 100 },
                  { title: 'Gratuity (NGN)', value: (r) => Number(r.gratuityKobo) / 100 },
                ]}
              />
              {can('payroll:setup:edit') && (
                <Button variant="secondary" onClick={() => setAction(policy(d))}>
                  Policy
                </Button>
              )}
              {mayRecord && BigInt(d.heldKobo) > 0n && (
                <Button variant="secondary" onClick={() => setAction(pay(d))}>
                  Record a payment
                </Button>
              )}
              {mayRecord && d.policy.isSet && d.changeKobo !== '0' && !d.waiting && (
                <Button onClick={() => setAction(record(d))}>Set it aside</Button>
              )}
            </div>
          )
        }
      />
      {can('accounting:journal:read') && <PostingRequests kinds={['employee_benefits']} />}
      <Card>
        <TextField
          label="Worked out to"
          type="date"
          value={asOf}
          onChange={(e) => setAsOf(e.target.value)}
          hint="Blank: today."
        />
      </Card>
      {q.isPending ? (
        <Skeleton lines={6} />
      ) : q.isError ? (
        <Alert tone="danger">{q.error.message}</Alert>
      ) : (
        <>
          {!q.data.policy.isSet && (
            <Alert tone="info">
              Open Policy and say how leave and gratuity are worked out in your business.
            </Alert>
          )}
          <div className="stats">
            <Stat
              icon="calendar"
              label="Leave earned, not taken"
              value={<Money kobo={q.data.leaveKobo} />}
            />
            <Stat
              icon="banknote"
              label="Gratuity earned"
              value={<Money kobo={q.data.gratuityKobo} />}
            />
            <Stat
              icon="shield-check"
              label="Set aside in the books"
              value={<Money kobo={q.data.heldKobo} />}
            />
          </div>
          <Card title="Staff">
            {q.data.staff.length === 0 ? (
              <EmptyState icon="users" title="No staff yet">
                Add your staff under HR first.
              </EmptyState>
            ) : (
              <div className="table-wrap" tabIndex={0} role="region" aria-label="Staff">
                <table className="table">
                  <caption className="visually-hidden">Leave and gratuity by employee</caption>
                  <thead>
                    <tr>
                      <th>Name</th>
                      <th className="num-col">Leave days</th>
                      <th className="num-col">Leave</th>
                      <th className="num-col">Gratuity</th>
                    </tr>
                  </thead>
                  <tbody>
                    {q.data.staff.map((s) => (
                      <tr key={s.employeeId}>
                        <td>
                          {s.name}
                          <div className="muted small">{s.staffNo}</div>
                          {s.noSalary && <Badge tone="warning">No salary set</Badge>}
                        </td>
                        <td className="num-col">{s.leaveDays}</td>
                        <td className="num-col">
                          <Money kobo={s.leaveKobo} />
                        </td>
                        <td className="num-col">
                          <Money kobo={s.gratuityKobo} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
          {(q.data.runs.length > 0 || q.data.payments.length > 0) && (
            <Card title="Recorded so far">
              <ul className="list">
                {[
                  ...q.data.runs.map((r) => ({
                    ...r,
                    text: `Set aside to ${showDate(r.asOf)}`,
                    kobo: r.changeKobo,
                  })),
                  ...q.data.payments.map((p) => ({
                    ...p,
                    text: `${p.kind === 'leave' ? 'Leave' : 'Gratuity'} paid to ${p.employee}, ${showDate(p.date)}`,
                    kobo: `-${p.amount}`,
                  })),
                ].map((r) => (
                  <li key={r.id}>
                    <span>
                      {r.text} <span className="muted small">{r.number}</span>{' '}
                      {r.reversed && <Badge tone="danger">Reversed</Badge>}
                    </span>
                    <span style={{ display: 'inline-flex', gap: 8, alignItems: 'center' }}>
                      <Money kobo={r.kobo} />
                      {!r.reversed && mayUndo && (
                        <Button
                          small
                          variant="ghost"
                          aria-label={`Reverse ${r.number}`}
                          onClick={() => undo(r.number, r.entryId)}
                        >
                          Reverse
                        </Button>
                      )}
                    </span>
                  </li>
                ))}
              </ul>
            </Card>
          )}
        </>
      )}
      {action && <ActionForm key={action.title} action={action} onClose={() => setAction(null)} />}
    </>
  );
}
