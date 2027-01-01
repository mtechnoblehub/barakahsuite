'use client';
import { Alert, Badge, Button, formatNaira, Money, TextAreaField, useToast } from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { Fragment, useState } from 'react';
import { api } from '@/lib/api';
import { useSession } from '@/lib/session';
import { useSubmit } from '@/lib/use-submit';

type Json = Record<string, any>;
export interface Row {
  kind: 'heading' | 'subheading' | 'line' | 'subtotal' | 'total' | 'muted';
  key?: string;
  label: string;
  code?: string;
  accountId?: string;
  amounts?: string[];
}
interface Column {
  label: string;
  from?: string;
  to?: string;
}

/** The general ledger of one account, for the dates a statement covers. */
export const ledgerHref = (accountId: string, start?: string | null, end?: string | null) =>
  `/accounting/reports?${new URLSearchParams({
    r: 'general-ledger',
    account: accountId,
    ...(start ? { start } : {}),
    ...(end ? { end } : {}),
  })}`;

const bare = (kobo: string) => formatNaira(kobo).replace('₦', '').trim();
/** A negative figure is written in brackets, as accountants do. */
const Amount = ({ kobo, sign = true }: { kobo: string; sign?: boolean }) =>
  !sign ? (
    // already in another currency, so it is neither converted again nor given the naira sign
    <span className="money">{kobo.startsWith('-') ? `(${bare(kobo.slice(1))})` : bare(kobo)}</span>
  ) : kobo.startsWith('-') ? (
    <>
      (<Money kobo={kobo.slice(1)} />)
    </>
  ) : (
    <Money kobo={kobo} />
  );
const Figure = ({ kobo }: { kobo: string }) => (
  <td className="num-col">{kobo === '0' ? '' : <Amount kobo={kobo} />}</td>
);

const TEST_ID: Record<string, string> = {
  grossProfit: 'gross-profit',
  netProfit: 'net-profit',
  netChange: 'net-change',
  closingCash: 'closing-cash',
};

export function StatementTable({
  caption,
  rows,
  columns,
  main = 0,
  start,
  end,
  sign = true,
}: {
  caption: string;
  rows: Row[];
  columns: Column[];
  /** the column that covers the whole period */
  main?: number;
  start?: string;
  end?: string;
  /** false for amounts that are not naira */
  sign?: boolean;
}) {
  return (
    <div className="table-wrap" tabIndex={0} role="region" aria-label={caption}>
      <table className="table statement">
        <caption className="visually-hidden">{caption}</caption>
        <thead>
          <tr>
            <th>Code</th>
            <th>Account</th>
            {columns.map((c, i) => (
              <th key={i} className="num-col">
                {columns.length === 1 ? 'Amount' : c.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => {
            if (r.kind === 'heading' || r.kind === 'subheading')
              return (
                <tr key={i} className={r.kind === 'heading' ? 'report-section' : undefined}>
                  <th colSpan={columns.length + 2} scope="colgroup">
                    {r.label}
                  </th>
                </tr>
              );
            const sum = r.kind === 'subtotal' || r.kind === 'total';
            return (
              <tr
                key={i}
                className={sum ? 'report-total' : r.kind === 'muted' ? 'muted' : undefined}
              >
                <td>{r.code}</td>
                <td>
                  {r.accountId ? (
                    <Link className="link" href={ledgerHref(r.accountId, start, end)}>
                      {r.label}
                    </Link>
                  ) : r.kind === 'total' ? (
                    <strong>{r.label}</strong>
                  ) : (
                    r.label
                  )}
                </td>
                {columns.map((_, c) => (
                  <td
                    key={c}
                    className="num-col"
                    data-testid={r.key && c === main ? TEST_ID[r.key] : undefined}
                  >
                    {r.amounts && r.amounts[c] !== '' && (
                      <Amount kobo={r.amounts[c] ?? '0'} sign={sign} />
                    )}
                  </td>
                ))}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

const Narrowed = ({ d }: { d: Json }) =>
  d.filters?.length ? <Badge tone="info">{d.filters.join(', ')}</Badge> : null;

export function ProfitAndLoss({ d }: { d: Json }) {
  const cash = d.basis === 'cash';
  const columns: Column[] = d.columns;
  // split by month or quarter, the whole period comes last
  const main = columns.at(-1)!.label === 'Total' ? columns.length - 1 : 0;
  const pct = (xs: Array<string | null>) => (xs[main] === null ? 'No revenue' : `${xs[main]}%`);
  return (
    <>
      <p className="muted small" data-testid="pl-basis">
        <Badge tone="info">{cash ? 'Cash basis' : 'Accrual basis'}</Badge>{' '}
        {d.framework && <Badge tone="neutral">{d.framework.label}</Badge>} <Narrowed d={d} />{' '}
        {cash
          ? 'Sales count when customers pay and expenses when you pay. Cost of goods sold counts when the goods are sold, at their cost.'
          : 'Sales count when invoiced and expenses when incurred.'}
      </p>
      <StatementTable
        caption="Profit and loss"
        rows={d.rows}
        columns={columns}
        main={main}
        start={d.from}
        end={d.to}
      />
      {d.discontinued && (
        <p className="muted small">
          {d.discontinued.names.join(', ')}: being given up, so shown as one line after tax and left
          out of the lines above.
        </p>
      )}
      <div className="stats">
        {(
          [
            ['Gross margin', pct(d.measures.grossMargin), 'Gross profit out of net revenue'],
            [
              'Operating margin',
              pct(d.measures.operatingMargin),
              'Operating profit out of net revenue',
            ],
            ['Net margin', pct(d.measures.netMargin), 'Net profit out of net revenue'],
          ] as const
        ).map(([label, value, note]) => (
          <div key={label} className="card stat">
            <div className="top">
              <span className="label">{label}</span>
            </div>
            <div className="value">{value}</div>
            <span className="muted small">{note}</span>
          </div>
        ))}
        <div className="card stat">
          <div className="top">
            <span className="label">EBITDA</span>
          </div>
          <div className="value money">
            <Amount kobo={d.measures.ebitda[main]} />
          </div>
          <span className="muted small">Operating profit before depreciation and amortisation</span>
        </div>
        {d.measures.costsPctOfRevenue && (
          <div className="card stat">
            <div className="top">
              <span className="label">Costs % of revenue</span>
            </div>
            <div className="value">{pct(d.measures.costsPctOfRevenue)}</div>
            <span className="muted small">COGS plus operating expenses over net revenue</span>
          </div>
        )}
        {d.measures.revenueGrowth && d.measures.revenueGrowth[main] !== null && (
          <div className="card stat">
            <div className="top">
              <span className="label">Revenue growth</span>
            </div>
            <div className="value">{pct(d.measures.revenueGrowth)}</div>
            <span className="muted small">Change vs prior comparative period</span>
          </div>
        )}
      </div>
      {d.bridge && (
        <div className="card stack">
          <h3 style={{ marginBottom: 8 }}>
            IFRS 18 Management Performance Measure (EBITDA Bridge)
          </h3>
          <div className="table-wrap" tabIndex={0}>
            <table className="table">
              <thead>
                <tr>
                  <th>Reconciling item</th>
                  <th className="num-col">Amount</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td>Operating profit (IFRS 18 defined subtotal)</td>
                  <td className="num-col">
                    <Amount kobo={d.bridge.operatingProfit[main]} />
                  </td>
                </tr>
                <tr>
                  <td>Add back: Depreciation & amortisation</td>
                  <td className="num-col">
                    <Amount kobo={d.bridge.depreciation[main]} />
                  </td>
                </tr>
                <tr>
                  <td>
                    <strong>EBITDA (Management-defined performance measure)</strong>
                  </td>
                  <td className="num-col">
                    <strong>
                      <Amount kobo={d.bridge.ebitda[main]} />
                    </strong>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      )}
    </>
  );
}

export function BalanceSheet({ d }: { d: Json }) {
  return (
    <>
      {d.balanced ? (
        <p>
          <Badge tone="success">Balanced</Badge> <Narrowed d={d} />
        </p>
      ) : (
        <Alert tone="danger">
          Assets do not equal liabilities plus equity. Please contact support.
        </Alert>
      )}
      <StatementTable caption="Balance sheet" rows={d.rows} columns={d.columns} end={d.asOf} />
      {d.managedForOthers && d.managedForOthers !== '0' && (
        <p className="muted small">
          Managed for others and not in this statement: <Amount kobo={d.managedForOthers} />
        </p>
      )}
    </>
  );
}

export function CashFlow({ d }: { d: Json }) {
  return (
    <>
      <p className="muted small">
        <Badge tone="info">{d.method === 'direct' ? 'Direct method' : 'Indirect method'}</Badge>{' '}
        <Narrowed d={d} />{' '}
        {d.method === 'direct'
          ? 'Operating cash is listed by who paid you and whom you paid.'
          : 'Operating cash starts from net profit and takes out what was not cash.'}
      </p>
      {!d.reconciles && (
        <Alert tone="danger">
          The sections do not add up to the change in cash. Please contact support.
        </Alert>
      )}
      <StatementTable
        caption="Cash flow statement"
        rows={d.rows}
        columns={d.columns}
        start={d.from}
        end={d.to}
      />
      {d.cashAccounts.length > 0 && (
        <details className="pl-details">
          <summary>Cash and bank accounts</summary>
          <FigureTable
            caption="Cash and bank accounts"
            heads={['At the start', 'At the end']}
            keys={['opening', 'closing']}
            groups={[{ lines: d.cashAccounts }]}
            start={d.from}
            end={d.to}
          />
        </details>
      )}
    </>
  );
}

/** Rows of accounts with the same named figures, in groups that each may have a total. */
function FigureTable({
  caption,
  first = 'Account',
  heads,
  keys,
  groups,
  total,
  start,
  end,
  showType = false,
}: {
  caption: string;
  /** name the kind of each account, beside it */
  showType?: boolean;
  first?: string;
  heads: string[];
  keys: string[];
  groups: Array<{ title?: string; lines: Json[]; totals?: Json; totalLabel?: string }>;
  total?: { label: string; figures: Json };
  start?: string;
  end?: string;
}) {
  const sum = (label: string, figures: Json) => (
    <tr className="report-total">
      <td />
      <td>{label}</td>
      {keys.map((k) => (
        <td key={k} className="num-col">
          <Amount kobo={figures[k]} />
        </td>
      ))}
    </tr>
  );
  return (
    <div className="table-wrap" tabIndex={0} role="region" aria-label={caption}>
      <table className="table">
        <caption className="visually-hidden">{caption}</caption>
        <thead>
          <tr>
            <th>Code</th>
            <th>{first}</th>
            {heads.map((h) => (
              <th key={h} className="num-col">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {groups.map((g, i) => (
            <Fragment key={i}>
              {g.title && (
                <tr className="report-section">
                  <th colSpan={keys.length + 2} scope="colgroup">
                    {g.title}
                  </th>
                </tr>
              )}
              {g.lines.map((l) => (
                <tr key={l.key ?? l.accountId}>
                  <td>{l.code}</td>
                  <td>
                    {l.accountId ? (
                      <Link className="link" href={ledgerHref(l.accountId, start, end)}>
                        {l.name}
                      </Link>
                    ) : (
                      l.name
                    )}{' '}
                    {showType && <span className="muted small">{TYPE_NAME[l.type]} </span>}
                    {l.restricted === true && <Badge tone="warning">Restricted</Badge>}
                  </td>
                  {keys.map((k) => (
                    <Figure key={k} kobo={l[k]} />
                  ))}
                </tr>
              ))}
              {g.totals && sum(g.totalLabel ?? 'Total', g.totals)}
            </Fragment>
          ))}
          {total && sum(total.label, total.figures)}
        </tbody>
      </table>
    </div>
  );
}

const TYPE_NAME: Record<string, string> = {
  asset: 'Asset',
  liability: 'Liability',
  equity: 'Equity',
  income: 'Income',
  expense: 'Expense',
};
export function TrialBalance({ d }: { d: Json }) {
  return (
    <>
      {d.balanced ? (
        <p>
          <Badge tone="success">Balanced</Badge> <Narrowed d={d} />
        </p>
      ) : d.partial ? (
        <Alert tone="info">
          This shows part of the books, so its debits and credits need not be equal. They differ by{' '}
          <Money kobo={String(d.difference).replace('-', '')} />.
        </Alert>
      ) : (
        <Alert tone="danger">
          Debits and credits do not agree. They differ by{' '}
          <Money kobo={String(d.difference).replace('-', '')} />. Please contact support.
        </Alert>
      )}
      <FigureTable
        caption="Trial balance"
        showType
        heads={[
          'Opening debit',
          'Opening credit',
          'Movement debit',
          'Movement credit',
          'Closing debit',
          'Closing credit',
          ...(d.compareTo ? [`Debit at ${d.compareTo}`, `Credit at ${d.compareTo}`] : []),
        ]}
        keys={[
          'openingDebit',
          'openingCredit',
          'movementDebit',
          'movementCredit',
          'debit',
          'credit',
          ...(d.compareTo ? ['previousDebit', 'previousCredit'] : []),
        ]}
        groups={[{ lines: d.lines }]}
        total={{ label: 'Total', figures: d.totals }}
        start={d.from}
        end={d.asOf}
      />
    </>
  );
}

export function ChangesInEquity({ d }: { d: Json }) {
  return (
    <>
      {d.agrees ? (
        <Badge tone="success">Agrees with the balance sheet</Badge>
      ) : (
        <Alert tone="danger">This does not agree with the balance sheet. Contact support.</Alert>
      )}
      <FigureTable
        caption="Changes in equity and funds"
        first="Part of equity"
        heads={[
          'Opening',
          'Profit or loss',
          'Added',
          'Taken out or used',
          'Year-end transfer',
          'Closing',
        ]}
        keys={['opening', 'profit', 'added', 'used', 'transfer', 'closing']}
        groups={[
          {
            title: 'Equity',
            lines: d.equity.lines,
            totals: d.equity.totals,
            totalLabel: 'Total equity',
          },
          ...(d.funds.lines.length
            ? [
                {
                  title: 'Funds',
                  lines: d.funds.lines,
                  totals: d.funds.totals,
                  totalLabel: 'Total funds',
                },
              ]
            : []),
        ]}
        total={{ label: 'Total equity and funds', figures: d.totals }}
      />
      {d.restricted !== '0' && (
        <p className="muted small">
          Restricted funds, which can only be used for their purpose: <Amount kobo={d.restricted} />
          .
        </p>
      )}
    </>
  );
}

interface StatementNote {
  key: string;
  title: string;
  body: string;
  /** the words of an earlier year, shown until this year has its own */
  carried?: boolean;
}

function Note({ note, to }: { note: StatementNote; to?: string }) {
  const { can } = useSession();
  const toast = useToast();
  const qc = useQueryClient();
  const s = useSubmit();
  const [editing, setEditing] = useState(false);
  const [body, setBody] = useState(note.body);
  const mayEdit = can('accounting:period:approve');
  if (!note.body && !mayEdit) return null;
  return (
    <section aria-label={note.title}>
      <h3 className="flow-title">{note.title}</h3>
      {editing ? (
        <div className="stack">
          <TextAreaField
            label={note.title}
            value={body}
            rows={5}
            maxLength={5000}
            onChange={(e) => setBody(e.target.value)}
          />
          <div className="actions">
            <Button
              loading={s.pending}
              onClick={() =>
                void s.run(async () => {
                  await api(`/accounting/reports/notes/${note.key}`, {
                    method: 'PUT',
                    body: { body: body.trim(), ...(to && { to }) },
                  });
                  await qc.invalidateQueries();
                  toast('Note saved');
                  setEditing(false);
                })
              }
            >
              Save note
            </Button>
            <Button
              variant="ghost"
              onClick={() => {
                setBody(note.body);
                setEditing(false);
              }}
            >
              Cancel
            </Button>
          </div>
        </div>
      ) : (
        <>
          {note.body ? (
            <p style={{ whiteSpace: 'pre-wrap' }}>{note.body}</p>
          ) : (
            <p className="muted">Nothing written yet.</p>
          )}
          {note.carried && note.body && (
            <p className="muted small">
              Carried over from an earlier year. Editing it changes this year only.
            </p>
          )}
          {mayEdit && (
            <Button
              small
              variant="secondary"
              aria-label={`${note.body ? 'Edit' : 'Write'}: ${note.title}`}
              onClick={() => setEditing(true)}
            >
              {note.body ? 'Edit' : 'Write'}
            </Button>
          )}
        </>
      )}
    </section>
  );
}

export function StatementNotes({ d }: { d: Json }) {
  return (
    <>
      <section aria-label="Basis of preparation">
        <h3 className="flow-title">Basis of preparation</h3>
        {d.basisText.map((t: string) => (
          <p key={t}>{t}</p>
        ))}
      </section>
      {d.disclosures && (
        <section aria-label="What has to be disclosed">
          <h3 className="flow-title">What {d.framework.label} asks for</h3>
          <ul className="list">
            {d.disclosures.map((x: Json) => (
              <li key={x.key}>
                <span>{x.label}</span>
                <Badge tone={x.done ? 'success' : 'warning'}>{x.done ? 'Done' : 'To do'}</Badge>
              </li>
            ))}
          </ul>
        </section>
      )}
      {d.goingConcern && (
        <section aria-label="Going concern">
          <h3 className="flow-title">Going concern</h3>
          <p>{d.goingConcern.conclusionText}.</p>
          <p>
            {d.goingConcern.basis} {d.goingConcern.plans}
          </p>
          <p className="muted small">Looked ahead until {d.goingConcern.coversUntil}.</p>
        </section>
      )}
      {d.contingencies?.length > 0 && (
        <section aria-label="Guarantees and pledges">
          <h3 className="flow-title">Guarantees and pledges, not in the figures</h3>
          <ul className="list">
            {d.contingencies.map((x: Json) => (
              <li key={`${x.contractNo}:${x.label}`}>
                <span>
                  {x.label}, {x.party}
                </span>
                <Money kobo={x.amountKobo} />
              </li>
            ))}
          </ul>
        </section>
      )}
      {d.notes.map((n: StatementNote) => (
        <Note key={`${n.key}:${d.to ?? ''}`} note={n} to={d.to} />
      ))}
      {d.schedules.length > 0 && (
        <>
          <h3 className="flow-title">Supporting schedules</h3>
          <FigureTable
            caption="Supporting schedules"
            heads={['Opening', 'Increases', 'Decreases', 'Closing']}
            keys={['opening', 'added', 'reduced', 'closing']}
            groups={d.schedules.map((x: Json) => ({
              title: x.title,
              lines: x.lines,
              totals: x.totals,
              totalLabel: `Total: ${x.title}`,
            }))}
            start={d.from}
            end={d.to}
          />
        </>
      )}
    </>
  );
}
