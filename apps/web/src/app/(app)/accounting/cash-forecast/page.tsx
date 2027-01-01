'use client';
import { Alert, Badge, Button, Card, PageHead, SelectField, Skeleton } from '@barakah/ui';
import { Fragment, useState } from 'react';
import { ActionForm, type FormAction } from '@/components/action-form';
import { REPORTING, Signed } from '@/components/reporting-records';
import { showDate } from '@/lib/invoice-form';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';
import { useSend } from '@/lib/use-send';

const PATH = `${REPORTING}/cash-forecast`;
interface Outcome {
  closingKobo: string;
  lowestKobo: string;
  lowestWeek: string | null;
  runsOut: string | null;
}
interface Forecast extends Outcome {
  today: string;
  openingKobo: string;
  scenarioId: string;
  laterKobo: string;
  weeks: Array<{
    from: string;
    to: string;
    inKobo: string;
    outKobo: string;
    cashKobo: string;
    lines: Array<{ source: string; label: string; amount: string; direction: 'in' | 'out' }>;
  }>;
  sources: Array<{ source: string; label: string; inKobo: string; outKobo: string }>;
  scenarios: Array<
    Outcome & {
      id: string;
      own: boolean;
      name: string;
      collectBp: number;
      collectLate: number;
      payLate: number;
      costsBp: number;
    }
  >;
  items: Array<{
    id: string;
    label: string;
    direction: 'in' | 'out';
    amountKobo: string;
    dueDate: string;
    repeats: 'once' | 'monthly';
    untilDate: string | null;
  }>;
}
const DAYS = [0, 7, 14, 30, 45, 60, 90].map((n) => ({
  value: String(n),
  label: n === 0 ? 'On the due date' : `${n} days late`,
}));

export default function CashForecastPage() {
  const { can } = useSession();
  const allowed = can('reports:report:read');
  const manage = can('accounting:journal:create');
  const [weeks, setWeeks] = useState('13');
  const [scenarioId, setScenarioId] = useState('expected');
  const [openWeek, setOpenWeek] = useState<string | null>(null);
  const [form, setForm] = useState<FormAction | null>(null);
  const { send, pending } = useSend();
  const q = useApi<Forecast>(PATH, { weeks, scenarioId }, { enabled: allowed });
  if (!allowed)
    return <Alert tone="warning">You do not have permission to see this. Ask the owner.</Alert>;
  const d = q.data;
  const addItem = () =>
    setForm({
      title: 'Add expected money',
      intro:
        'For money no invoice, bill or schedule shows yet. It is a forecast only, never posted.',
      path: `${PATH}/items`,
      submit: 'Add',
      done: 'Added to the forecast',
      fields: [
        { name: 'label', label: 'What it is', min: 2 },
        {
          name: 'direction',
          label: 'In or out',
          kind: 'select',
          options: [
            { value: 'in', label: 'Money coming in' },
            { value: 'out', label: 'Money going out' },
          ],
        },
        { name: 'amountKobo', label: 'Amount (₦)', kind: 'money' },
        { name: 'dueDate', label: 'Date', kind: 'date' },
        {
          name: 'repeats',
          label: 'How often',
          kind: 'select',
          value: 'once',
          options: [
            { value: 'once', label: 'Once' },
            { value: 'monthly', label: 'Every month' },
          ],
        },
        {
          name: 'untilDate',
          label: 'Last date',
          optional: true,
          hint: 'As YYYY-MM-DD. Leave empty if it goes on.',
          when: (v) => v.repeats === 'monthly',
        },
      ],
    });
  const addScenario = () =>
    setForm({
      title: 'New what-if',
      intro: 'Compare how cash would look if customers, suppliers or costs behave differently.',
      path: `${PATH}/scenarios`,
      submit: 'Save',
      done: 'What-if saved',
      body: ({ change, costs, ...v }) => ({
        ...v,
        collectLate: Number(v.collectLate),
        payLate: Number(v.payLate),
        costsBp: change === 'same' ? 0 : Number(costs ?? 0) * (change === 'less' ? -1 : 1),
      }),
      fields: [
        { name: 'name', label: 'Name', min: 2 },
        {
          name: 'collectBp',
          label: 'How much of what customers owe comes in (%)',
          kind: 'percent',
          value: '100',
        },
        { name: 'collectLate', label: 'Customers pay', kind: 'select', value: '0', options: DAYS },
        { name: 'payLate', label: 'You pay suppliers', kind: 'select', value: '0', options: DAYS },
        {
          name: 'change',
          label: 'Costs still to come',
          kind: 'select',
          value: 'same',
          options: [
            { value: 'same', label: 'As expected' },
            { value: 'more', label: 'Higher' },
            { value: 'less', label: 'Lower' },
          ],
        },
        {
          name: 'costs',
          label: 'By how much (%)',
          kind: 'percent',
          when: (v) => v.change !== 'same',
        },
      ],
    });
  return (
    <>
      <PageHead
        title="Cash forecast"
        sub="Your cash week by week, from what is already due to come in and go out."
        actions={
          manage ? (
            <>
              <Button variant="secondary" onClick={addScenario}>
                New what-if
              </Button>
              <Button onClick={addItem}>Add expected money</Button>
            </>
          ) : undefined
        }
      />
      <div className="form-grid">
        <SelectField
          label="What if"
          value={scenarioId}
          onChange={(e) => setScenarioId(e.target.value)}
        >
          {(d?.scenarios ?? [{ id: 'expected', name: 'Everything on its due date' }]).map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </SelectField>
        <SelectField label="How far ahead" value={weeks} onChange={(e) => setWeeks(e.target.value)}>
          <option value="4">4 weeks</option>
          <option value="13">13 weeks</option>
          <option value="26">26 weeks</option>
          <option value="52">A year</option>
        </SelectField>
      </div>
      {q.isError ? (
        <Alert tone="danger">{q.error.message}</Alert>
      ) : !d ? (
        <Skeleton lines={8} />
      ) : (
        <>
          {d.runsOut && (
            <Alert tone="danger">
              Cash would run out in the week of {showDate(d.runsOut)}. The lowest point is{' '}
              <Signed kobo={d.lowestKobo} />.
            </Alert>
          )}
          <div className="stats">
            {(
              [
                ['Cash today', d.openingKobo, showDate(d.today)],
                [
                  'Lowest point',
                  d.lowestKobo,
                  d.lowestWeek ? `Week of ${showDate(d.lowestWeek)}` : 'Today',
                ],
                ['Cash at the end', d.closingKobo, showDate(d.weeks.at(-1)!.to)],
              ] as const
            ).map(([label, value, note]) => (
              <div key={label} className="card stat">
                <div className="top">
                  <span className="label">{label}</span>
                </div>
                <div className="value money">
                  <Signed kobo={value} />
                </div>
                <span className="muted small">{note}</span>
              </div>
            ))}
          </div>
          <Card title="Week by week">
            <div className="table-wrap" tabIndex={0} role="region" aria-label="Week by week">
              <table className="table statement">
                <thead>
                  <tr>
                    <th>Week of</th>
                    <th className="num-col">In</th>
                    <th className="num-col">Out</th>
                    <th className="num-col">Cash after</th>
                    <th>
                      <span className="visually-hidden">Details</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {d.weeks.map((w) => (
                    <Fragment key={w.from}>
                      <tr>
                        <td>{showDate(w.from)}</td>
                        <td className="num-col">
                          <Signed kobo={w.inKobo} />
                        </td>
                        <td className="num-col">
                          <Signed kobo={w.outKobo} />
                        </td>
                        <td className="num-col">
                          <strong>
                            <Signed kobo={w.cashKobo} />
                          </strong>
                        </td>
                        <td>
                          {w.lines.length > 0 && (
                            <Button
                              small
                              allowReadOnly
                              variant="ghost"
                              aria-expanded={openWeek === w.from}
                              aria-label={`What is in the week of ${showDate(w.from)}`}
                              onClick={() => setOpenWeek(openWeek === w.from ? null : w.from)}
                            >
                              {openWeek === w.from ? 'Hide' : 'Show'}
                            </Button>
                          )}
                        </td>
                      </tr>
                      {openWeek === w.from &&
                        w.lines.map((l, i) => (
                          <tr key={i} className="muted">
                            <td>{l.label}</td>
                            <td className="num-col">
                              {l.direction === 'in' && <Signed kobo={l.amount} />}
                            </td>
                            <td className="num-col">
                              {l.direction === 'out' && <Signed kobo={l.amount} />}
                            </td>
                            <td />
                            <td />
                          </tr>
                        ))}
                    </Fragment>
                  ))}
                </tbody>
              </table>
            </div>
            {d.laterKobo !== '0' && (
              <p className="muted small">
                After the last week, <Signed kobo={d.laterKobo} /> more is expected, in less out.
              </p>
            )}
          </Card>
          <Card title="Where it comes from">
            {d.sources.every((s) => s.inKobo === '0' && s.outKobo === '0') && (
              <p className="small muted">Nothing is due to come in or go out in this time.</p>
            )}
            <ul className="list">
              {d.sources
                .filter((s) => s.inKobo !== '0' || s.outKobo !== '0')
                .map((s) => (
                  <li key={s.source}>
                    <span>{s.label}</span>
                    <span className="num-col">
                      {s.inKobo !== '0' && (
                        <>
                          In <Signed kobo={s.inKobo} />{' '}
                        </>
                      )}
                      {s.outKobo !== '0' && (
                        <>
                          Out <Signed kobo={s.outKobo} />
                        </>
                      )}
                    </span>
                  </li>
                ))}
            </ul>
          </Card>
          <Card title="What if">
            <ul className="list">
              {d.scenarios.map((s) => (
                <li key={s.id}>
                  <span>
                    {s.name} {s.runsOut && <Badge tone="danger">Runs out</Badge>}
                    <span className="muted small" style={{ display: 'block' }}>
                      Lowest <Signed kobo={s.lowestKobo} />, at the end{' '}
                      <Signed kobo={s.closingKobo} />
                    </span>
                  </span>
                  {s.own && manage && (
                    <Button
                      small
                      variant="ghost"
                      loading={pending}
                      aria-label={`Remove ${s.name}`}
                      onClick={() => {
                        if (scenarioId === s.id) setScenarioId('expected');
                        send(`${PATH}/scenarios/${s.id}`, 'DELETE', 'What-if removed');
                      }}
                    >
                      Remove
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          </Card>
          {d.items.length > 0 && (
            <Card title="Added by hand">
              <ul className="list">
                {d.items.map((i) => (
                  <li key={i.id}>
                    <span>
                      {i.label}
                      <span className="muted small" style={{ display: 'block' }}>
                        {i.direction === 'in' ? 'In' : 'Out'} <Signed kobo={i.amountKobo} />,{' '}
                        {i.repeats === 'monthly' ? 'every month from' : 'on'} {showDate(i.dueDate)}
                        {i.untilDate ? ` until ${showDate(i.untilDate)}` : ''}
                      </span>
                    </span>
                    {manage && (
                      <Button
                        small
                        variant="ghost"
                        loading={pending}
                        aria-label={`Remove ${i.label}`}
                        onClick={() => send(`${PATH}/items/${i.id}`, 'DELETE', 'Removed')}
                      >
                        Remove
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            </Card>
          )}
        </>
      )}
      {form && <ActionForm action={form} onClose={() => setForm(null)} />}
    </>
  );
}
