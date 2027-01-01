'use client';
import { Alert, Badge, Button, Card, Money } from '@barakah/ui';
import { useState } from 'react';
import { ActionForm, type FormAction } from '@/components/action-form';
import { showDate } from '@/lib/invoice-form';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';

interface CalendarTax {
  tax: string;
  label: string;
  dueDay: number;
  monthsAfter: number;
  isActive: boolean;
  nextMonth: string;
  nextDue: string;
  owed: string;
}
const AFTER = ['The same month', 'The month after', 'Two months after', 'Three months after'];

/** When each monthly tax is due, and whether to remind the people who pay it. */
export function TaxCalendar() {
  const { can } = useSession();
  const [action, setAction] = useState<FormAction | null>(null);
  const q = useApi<{ taxes: CalendarTax[] }>('/accounting/tax-calendar', undefined, {
    enabled: can('accounting:payment:read'),
  });
  if (q.isError) return <Alert tone="danger">Could not load the tax due dates.</Alert>;
  if (!q.data) return null;
  const mayChange = can('accounting:payment:approve');
  return (
    <Card title="Due dates and reminders">
      <p className="muted small">
        Reminders go to the people who approve payments: 14 days before, 3 days before, on the day,
        and once it is late. They stop when nothing is owed. Check each day with your tax adviser
        before you turn it on.
      </p>
      <div className="table-wrap" tabIndex={0} role="region" aria-label="Tax due dates">
        <table className="table">
          <thead>
            <tr>
              <th>Tax</th>
              <th>Next due</th>
              <th className="num-col">Owed so far</th>
              <th>Reminders</th>
              <th>
                <span className="visually-hidden">Action</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {q.data.taxes.map((t) => (
              <tr key={t.tax}>
                <td>{t.label}</td>
                <td>
                  {showDate(t.nextDue)}
                  <div className="muted small">for {t.nextMonth}</div>
                </td>
                <td className="num-col">
                  <Money kobo={t.owed} />
                </td>
                <td>
                  <Badge tone={t.isActive ? 'success' : 'neutral'}>
                    {t.isActive ? 'On' : 'Off'}
                  </Badge>
                </td>
                <td>
                  {mayChange && (
                    <Button
                      small
                      variant="secondary"
                      aria-label={`Change ${t.label} reminders`}
                      onClick={() =>
                        setAction({
                          title: `${t.label} due date`,
                          path: '/accounting/tax-calendar',
                          method: 'PUT',
                          submit: 'Save',
                          done: 'Due date saved',
                          extra: { tax: t.tax },
                          body: (v) => ({
                            dueDay: v.dueDay,
                            monthsAfter: Number(v.monthsAfter),
                            isActive: v.isActive === 'yes',
                          }),
                          fields: [
                            {
                              name: 'dueDay',
                              label: 'Day of the month',
                              kind: 'number',
                              value: String(t.dueDay),
                              hint: 'A month without that day uses its last day.',
                            },
                            {
                              name: 'monthsAfter',
                              label: 'Which month',
                              kind: 'select',
                              value: String(t.monthsAfter),
                              options: AFTER.map((label, n) => ({ value: String(n), label })),
                            },
                            {
                              name: 'isActive',
                              label: 'Send reminders',
                              kind: 'select',
                              value: t.isActive ? 'yes' : 'no',
                              options: [
                                { value: 'yes', label: 'Yes' },
                                { value: 'no', label: 'No' },
                              ],
                            },
                          ],
                        })
                      }
                    >
                      Change
                    </Button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {action && <ActionForm key={action.title} action={action} onClose={() => setAction(null)} />}
    </Card>
  );
}
