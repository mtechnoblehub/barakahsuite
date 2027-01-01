'use client';
import { Alert, Badge, Button, Card, EmptyState, Money, Skeleton, TextField } from '@barakah/ui';
import {
  GOING_CONCERN,
  SEGMENT_DIMENSIONS,
  type SegmentDimension,
  SHARE_EVENTS,
  type ShareEventKind,
} from '@barakah/contracts';
import { useState } from 'react';
import { ActionForm, type FormAction } from '@/components/action-form';
import { useSend } from '@/lib/use-send';
import { lagosToday, showDate } from '@/lib/invoice-form';
import { useApi } from '@/lib/queries';
import { apiFile, saveFile } from '@/lib/api';
import { useSubmit } from '@/lib/use-submit';

export const REPORTING = '/accounting/reporting';
const options = (o: Record<string, string>) =>
  Object.entries(o).map(([value, label]) => ({ value, label }));
/** A figure that may be below zero, in brackets as accountants write it. */
export const Signed = ({ kobo }: { kobo: string }) =>
  kobo.startsWith('-') ? (
    <>
      (<Money kobo={kobo.slice(1)} />)
    </>
  ) : (
    <Money kobo={kobo} />
  );

// ------------------------------------------------------------------ going concern

interface Indicators {
  asOf: string;
  indicators: Array<{ key: string; label: string; amountKobo: string; warns: boolean }>;
}
interface Assessment {
  id: string;
  yearEnd: string;
  conclusionText: string;
  coversUntil: string;
  basis: string;
  plans: string | null;
  preparedBy: string | null;
  approvedBy: string | null;
}

export function GoingConcernPanel({ manage }: { manage: boolean }) {
  const end = useApi<{ yearEnd: string }>(`${REPORTING}/year-end`);
  const [chosen, setChosen] = useState('');
  const yearEnd = chosen || end.data?.yearEnd || '';
  const signs = useApi<Indicators>(
    `${REPORTING}/going-concern/indicators`,
    { yearEnd },
    { enabled: yearEnd !== '' },
  );
  const past = useApi<{ assessments: Assessment[] }>(`${REPORTING}/going-concern`);
  const [form, setForm] = useState<FormAction | null>(null);
  const warnings = signs.data?.indicators.filter((i) => i.warns).length ?? 0;
  const open = () =>
    setForm({
      title: 'Can the business carry on?',
      intro:
        'Look at least 12 months past the year end. Another person approves it, and it then appears in the notes to the statements.',
      path: `${REPORTING}/going-concern`,
      submit: 'Save assessment',
      done: 'Assessment saved',
      fields: [
        { name: 'yearEnd', label: 'Year end', kind: 'date', value: yearEnd },
        {
          name: 'coversUntil',
          label: 'Looked ahead until',
          kind: 'date',
          value: `${Number(yearEnd.slice(0, 4)) + 1}${yearEnd.slice(4)}`,
        },
        {
          name: 'conclusion',
          label: 'Conclusion',
          kind: 'select',
          options: options(GOING_CONCERN),
        },
        {
          name: 'basis',
          label: 'Why you think so',
          min: 20,
          hint: 'At least 20 letters. For example orders, cash and loans you can count on.',
        },
        {
          name: 'plans',
          label: 'What causes the doubt, and the plan',
          min: 10,
          when: (v) => v.conclusion !== 'going_concern' && v.conclusion !== '',
        },
      ],
    });
  return (
    <>
      <Card title="Signs in the books">
        <div className="stack">
          <div className="form-grid">
            <TextField
              label="Year end"
              type="date"
              value={yearEnd}
              onChange={(e) => setChosen(e.target.value)}
            />
          </div>
          {signs.isError || end.isError ? (
            <Alert tone="danger">{(signs.error ?? end.error)!.message}</Alert>
          ) : !signs.data ? (
            <Skeleton lines={4} />
          ) : (
            <>
              <p className="small muted">
                As at {showDate(signs.data.asOf)}.{' '}
                {warnings === 0
                  ? 'Nothing here warns of trouble. You still have to think about what is coming.'
                  : 'The figures marked below can mean trouble. They do not decide it: you do.'}
              </p>
              <ul className="list" aria-label="Signs in the books">
                {signs.data.indicators.map((i) => (
                  <li key={i.key}>
                    <span>
                      {i.label} {i.warns && <Badge tone="warning">Look into this</Badge>}
                    </span>
                    <span className="num-col">
                      <Signed kobo={i.amountKobo} />
                    </span>
                  </li>
                ))}
              </ul>
            </>
          )}
          {manage && (
            <div className="actions">
              <Button onClick={open} disabled={yearEnd === ''}>
                Record an assessment
              </Button>
            </div>
          )}
        </div>
      </Card>
      <Card title="Assessments">
        {past.isError ? (
          <Alert tone="danger">{past.error.message}</Alert>
        ) : !past.data ? (
          <Skeleton lines={2} />
        ) : past.data.assessments.length === 0 ? (
          <p className="muted small">None yet.</p>
        ) : (
          <ul className="list">
            {past.data.assessments.map((x) => (
              <li key={x.id}>
                <span>
                  <strong>Year to {showDate(x.yearEnd)}</strong>
                  <span style={{ display: 'block' }}>{x.conclusionText}</span>
                  <span className="small" style={{ display: 'block' }}>
                    {x.basis} {x.plans}
                  </span>
                  <span className="muted small" style={{ display: 'block' }}>
                    Looked ahead until {showDate(x.coversUntil)}. Prepared by{' '}
                    {x.preparedBy ?? 'someone who left'}, approved by{' '}
                    {x.approvedBy ?? 'someone who left'}.
                  </span>
                </span>
              </li>
            ))}
          </ul>
        )}
      </Card>
      {form && <ActionForm action={form} onClose={() => setForm(null)} />}
    </>
  );
}

// ------------------------------------------------------------------ segments and parts given up

const MEASURES = {
  revenue: 'Net revenue',
  grossProfit: 'Gross profit',
  depreciation: 'Depreciation',
  result: 'Operating profit',
  netProfit: 'Net profit',
  assets: 'Assets',
  liabilities: 'Liabilities',
} as const;
type Figures = Record<keyof typeof MEASURES, string>;
interface Segments {
  segments: Array<Figures & { id: string; name: string; reportable: boolean }>;
  unassigned: Figures;
  total: Figures;
  enough: boolean;
}
interface Operation {
  id: string;
  name: string;
  dimension: SegmentDimension;
  part: string | null;
  classifiedOn: string;
  reason: string;
  endedOn: string | null;
  withdrawn: boolean;
}
const LISTS: Record<SegmentDimension, string> = {
  branch: 'Branches',
  department: 'Departments',
  project: 'Projects',
};

export function SegmentsPanel({ manage }: { manage: boolean }) {
  const today = lagosToday();
  const [by, setBy] = useState<SegmentDimension>('branch');
  const [from, setFrom] = useState(`${today.slice(0, 4)}-01-01`);
  const [to, setTo] = useState(today);
  const q = useApi<Segments>(
    `${REPORTING}/segments`,
    { by, from, to },
    { enabled: from !== '' && to !== '' && from <= to },
  );
  const ops = useApi<{ operations: Operation[] }>(`${REPORTING}/discontinued`);
  const [form, setForm] = useState<FormAction | null>(null);
  const file = useSubmit();
  const d = q.data;
  const keys = Object.keys(MEASURES) as Array<keyof Figures>;
  const line = (name: string, f: Figures, key: string, badge = false, total = false) => (
    <tr key={key} className={total ? 'report-total' : undefined}>
      <td>
        {total ? <strong>{name}</strong> : name} {badge && <Badge tone="info">Main segment</Badge>}
      </td>
      {keys.map((k) => (
        <td key={k} className="num-col">
          <Signed kobo={f[k]} />
        </td>
      ))}
    </tr>
  );
  const giveUp = (s: { id: string; name: string }) =>
    setForm({
      title: `${s.name} is being given up`,
      intro:
        'For a part you have sold, closed or are about to. Its result is then shown as one line after tax, for earlier periods too. Total profit does not change. Another person approves it.',
      path: `${REPORTING}/discontinued`,
      extra: { dimension: by, refId: s.id },
      submit: 'Show it apart',
      done: 'Shown apart in the statements',
      fields: [
        { name: 'name', label: 'Name in the statements', value: s.name, min: 2 },
        { name: 'classifiedOn', label: 'Decided on', kind: 'date' },
        { name: 'reason', label: 'Reason', min: 3 },
      ],
    });
  return (
    <>
      <Card title="Results by segment">
        <div className="stack">
          <div className="form-grid">
            <div className="segmented" role="group" aria-label="Segments by">
              {(Object.keys(LISTS) as SegmentDimension[]).map((k) => (
                <button key={k} type="button" aria-pressed={by === k} onClick={() => setBy(k)}>
                  {LISTS[k]}
                </button>
              ))}
            </div>
            <TextField
              label="From"
              type="date"
              value={from}
              onChange={(e) => setFrom(e.target.value)}
            />
            <TextField label="To" type="date" value={to} onChange={(e) => setTo(e.target.value)} />
          </div>
          <div className="actions">
            {(['xlsx', 'pdf'] as const).map((format) => (
              <Button
                key={format}
                allowReadOnly
                small
                variant="secondary"
                loading={file.pending}
                onClick={() =>
                  void file.run(async () => {
                    const f = await apiFile(`${REPORTING}/segments`, {
                      query: { by, from, to, format },
                    });
                    saveFile(f.blob, f.fileName);
                  })
                }
              >
                {format === 'xlsx' ? 'Export Excel' : 'Export PDF'}
              </Button>
            ))}
          </div>
          {q.isError ? (
            <Alert tone="danger">{q.error.message}</Alert>
          ) : !d ? (
            <Skeleton lines={5} />
          ) : d.segments.length === 0 ? (
            <EmptyState title="Nothing to compare yet">
              Choose a {SEGMENT_DIMENSIONS[by].toLowerCase()} on your invoices, bills and expenses
              and its results show here.
            </EmptyState>
          ) : (
            !d.enough && (
              <Alert tone="warning">
                The main segments bring in less than three quarters of the income. Full IFRS asks
                you to show more of them, or to give more of the income to one.
              </Alert>
            )
          )}
        </div>
        {d && d.segments.length > 0 && (
          <div className="table-wrap" tabIndex={0} role="region" aria-label="Results by segment">
            <table className="table statement">
              <thead>
                <tr>
                  <th>{SEGMENT_DIMENSIONS[by]}</th>
                  {keys.map((k) => (
                    <th key={k} className="num-col">
                      {MEASURES[k]}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {d.segments.map((s) => line(s.name, s, s.id, s.reportable))}
                {line('Not given to any', d.unassigned, 'none')}
                {line('Whole business', d.total, 'total', false, true)}
              </tbody>
            </table>
          </div>
        )}
        {d && manage && d.segments.length > 0 && (
          <div className="actions" style={{ marginBlockStart: 12 }}>
            {d.segments
              .filter(
                (s) =>
                  !ops.data?.operations.some(
                    (o) => !o.withdrawn && o.dimension === by && o.part === s.name,
                  ),
              )
              .map((s) => (
                <Button key={s.id} small variant="ghost" onClick={() => giveUp(s)}>
                  Giving up {s.name}
                </Button>
              ))}
          </div>
        )}
      </Card>
      {ops.data && ops.data.operations.length > 0 && (
        <Card title="Parts being given up">
          <ul className="list">
            {ops.data.operations.map((o) => (
              <li key={o.id}>
                <span>
                  <strong>{o.name}</strong>{' '}
                  <Badge tone={o.withdrawn ? 'neutral' : o.endedOn ? 'success' : 'warning'}>
                    {o.withdrawn
                      ? 'Kept after all'
                      : o.endedOn
                        ? `Ended ${showDate(o.endedOn)}`
                        : 'Being given up'}
                  </Badge>
                  <span className="muted small" style={{ display: 'block' }}>
                    {SEGMENT_DIMENSIONS[o.dimension]}: {o.part}. Since {showDate(o.classifiedOn)}.{' '}
                    {o.reason}
                  </span>
                </span>
                {manage && !o.withdrawn && !o.endedOn && (
                  <div className="actions">
                    <Button
                      small
                      variant="secondary"
                      aria-label={`${o.name} has ended`}
                      onClick={() =>
                        setForm({
                          title: `${o.name} has ended`,
                          path: `${REPORTING}/discontinued/${o.id}/end`,
                          submit: 'Save',
                          done: 'Saved',
                          fields: [{ name: 'endedOn', label: 'Sold or closed on', kind: 'date' }],
                        })
                      }
                    >
                      It has ended
                    </Button>
                    <Button
                      small
                      variant="ghost"
                      aria-label={`Keep ${o.name} after all`}
                      onClick={() =>
                        setForm({
                          title: `Keep ${o.name} after all`,
                          intro: 'Its figures go back to their usual lines.',
                          path: `${REPORTING}/discontinued/${o.id}/withdraw`,
                          submit: 'Keep it',
                          done: 'Its figures are back in their usual lines',
                          fields: [{ name: 'reason', label: 'Reason', min: 3 }],
                        })
                      }
                    >
                      Keep it after all
                    </Button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        </Card>
      )}
      {form && <ActionForm action={form} onClose={() => setForm(null)} />}
    </>
  );
}

// ------------------------------------------------------------------ shares

interface Shares {
  from: string;
  to: string;
  earningsKobo: string;
  discontinuedKobo: string;
  sharesAtEnd: string;
  averageShares: string;
  dilutedShares: string;
  basic: string | null;
  basicContinuing: string | null;
  diluted: string | null;
  dilutedContinuing: string | null;
  diluting: string[];
  notDiluting: string[];
  events: Array<{
    id: string;
    kind: ShareEventKind;
    date: string;
    shares: string | null;
    ratioNew?: number;
    ratioOld?: number;
    note: string | null;
  }>;
  potential: Array<{
    id: string;
    name: string;
    extraShares: string;
    from: string;
    to: string | null;
  }>;
}
/** Hundredths of a kobo, shown in kobo. */
const perShare = (v: string | null) => {
  if (v === null) return 'No shares yet';
  const n = BigInt(v);
  const abs = n < 0n ? -n : n;
  const text = `${count((abs / 100n).toString())}.${(abs % 100n).toString().padStart(2, '0')} kobo`;
  return n < 0n ? `(${text})` : text;
};
const count = (v: string) => v.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
const WHOLE = /^[\d,]+$/;
const plain = (v: unknown) => String(v).replaceAll(',', '');

export function SharesPanel({ manage }: { manage: boolean }) {
  const q = useApi<Shares>(`${REPORTING}/shares`);
  const [form, setForm] = useState<FormAction | null>(null);
  const { send, pending } = useSend();
  if (q.isError) return <Alert tone="danger">{q.error.message}</Alert>;
  if (!q.data) return <Skeleton lines={6} />;
  const d = q.data;
  const addEvent = () =>
    setForm({
      title: 'Record shares',
      path: `${REPORTING}/shares/events`,
      submit: 'Save',
      done: 'Shares saved',
      body: (v) => ({
        ...v,
        ...(v.shares !== undefined && WHOLE.test(String(v.shares))
          ? { shares: plain(v.shares) }
          : {}),
      }),
      fields: [
        { name: 'kind', label: 'What happened', kind: 'select', options: options(SHARE_EVENTS) },
        { name: 'date', label: 'Date', kind: 'date' },
        {
          name: 'shares',
          label: 'Number of shares',
          when: (v) => v.kind === 'issue' || v.kind === 'buyback',
        },
        {
          name: 'ratioNew',
          label: 'New shares',
          kind: 'number',
          hint: 'A bonus of 1 for every 4 held: 1. One share split into 2: 2.',
          when: (v) => v.kind === 'bonus' || v.kind === 'split',
        },
        {
          name: 'ratioOld',
          label: 'For every',
          kind: 'number',
          hint: 'A bonus of 1 for every 4 held: 4. One share split into 2: 1.',
          when: (v) => v.kind === 'bonus' || v.kind === 'split',
        },
        { name: 'note', label: 'Note', optional: true },
      ],
    });
  const addPotential = () =>
    setForm({
      title: 'Shares that may be issued',
      intro: 'Options, and debts or other shares that can be turned into ordinary shares.',
      path: `${REPORTING}/shares/potential`,
      submit: 'Save',
      done: 'Saved',
      body: (v) => ({ ...v, extraShares: plain(v.extraShares) }),
      fields: [
        { name: 'name', label: 'What they are', min: 2 },
        {
          name: 'extraShares',
          label: 'Extra shares there would be',
          hint: 'For options, leave out the shares their price would buy at today’s value.',
        },
        {
          name: 'yearlyEarningsKobo',
          label: 'Profit that would be saved in a year (₦)',
          kind: 'money',
          optional: true,
          hint: 'After tax. For options it is nothing.',
        },
        { name: 'from', label: 'Since', kind: 'date' },
        {
          name: 'to',
          label: 'Until',
          optional: true,
          hint: 'As YYYY-MM-DD. Leave empty while they last.',
        },
      ],
    });
  return (
    <>
      <div className="stats">
        {(
          [
            ['Earnings per share', d.basic, `${count(d.averageShares)} shares on average`],
            ['Diluted', d.diluted, `${count(d.dilutedShares)} shares with what may be issued`],
            ...(d.discontinuedKobo === '0'
              ? []
              : [
                  ['From what continues', d.basicContinuing, 'Without the parts being given up'],
                  ['Diluted, from what continues', d.dilutedContinuing, 'The same, diluted'],
                ]),
          ] as Array<[string, string | null, string]>
        ).map(([label, value, note]) => (
          <div key={label} className="card stat">
            <div className="top">
              <span className="label">{label}</span>
            </div>
            <div className="value">{perShare(value)}</div>
            <span className="muted small">{note}</span>
          </div>
        ))}
      </div>
      <p className="muted small">
        {showDate(d.from)} to {showDate(d.to)}. Earnings <Signed kobo={d.earningsKobo} />.
        {d.notDiluting.length > 0 &&
          ` Left out because they would make a share earn more: ${d.notDiluting.join(', ')}.`}
      </p>
      <Card title="Ordinary shares">
        <div className="stack">
          <p>{count(d.sharesAtEnd)} shares today.</p>
          {d.events.length > 0 && (
            <ul className="list">
              {d.events.map((e) => (
                <li key={e.id}>
                  <span>
                    {SHARE_EVENTS[e.kind]}:{' '}
                    {e.shares ? count(e.shares) : `${e.ratioNew} for ${e.ratioOld}`}
                    <span className="muted small" style={{ display: 'block' }}>
                      {showDate(e.date)} {e.note}
                    </span>
                  </span>
                  {manage && (
                    <Button
                      small
                      variant="ghost"
                      loading={pending}
                      aria-label={`Remove ${SHARE_EVENTS[e.kind]} of ${showDate(e.date)}`}
                      onClick={() =>
                        send(`${REPORTING}/shares/events/${e.id}`, 'DELETE', 'Removed')
                      }
                    >
                      Remove
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )}
          {manage && (
            <div className="actions">
              <Button onClick={addEvent}>Record shares</Button>
            </div>
          )}
        </div>
      </Card>
      <Card title="Shares that may be issued">
        <div className="stack">
          {d.potential.length === 0 ? (
            <p className="muted small">None.</p>
          ) : (
            <ul className="list">
              {d.potential.map((p) => (
                <li key={p.id}>
                  <span>
                    {p.name}: {count(p.extraShares)} shares
                    <span className="muted small" style={{ display: 'block' }}>
                      Since {showDate(p.from)}
                      {p.to ? ` until ${showDate(p.to)}` : ''}
                    </span>
                  </span>
                  {manage && (
                    <Button
                      small
                      variant="ghost"
                      loading={pending}
                      aria-label={`Remove ${p.name}`}
                      onClick={() =>
                        send(`${REPORTING}/shares/potential/${p.id}`, 'DELETE', 'Removed')
                      }
                    >
                      Remove
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )}
          {manage && (
            <div className="actions">
              <Button variant="secondary" onClick={addPotential}>
                Add options or convertibles
              </Button>
            </div>
          )}
        </div>
      </Card>
      {form && <ActionForm action={form} onClose={() => setForm(null)} />}
    </>
  );
}
