import { Inject, Injectable } from '@nestjs/common';
import { STATEMENT_NOTE_KEYS, STATEMENT_NOTES, type StatementNoteKey } from '@barakah/contracts';
import { lagosDate } from '../accounting/shared.js';
import { AuditService } from '../audit/audit.service.js';
import { Clock } from '../common/clock.js';
import { DomainError } from '../common/domain-error.js';
import { currentContext } from '../common/request-context.js';
import { DbService, type Tx } from '../db/db.service.js';
import {
  type Acc,
  addDays,
  addMonths,
  balanceRows,
  type CashLine,
  cashSections,
  lastYear,
  previousSpan,
  profitRows,
  type Row,
  type Span,
  splitSpan,
} from './statement-rows.js';
import {
  type AccountType,
  type BalanceMove,
  cashFlow,
  fiscalYearStart,
} from './statements.logic.js';
import type { TableColumn, TableDoc, TableRow } from './table-doc.js';

const fail = (code: string, status: number, msg: string) => new DomainError(code, status, msg);
const s = (v: bigint) => v.toString();
const sum = (xs: bigint[]) => xs.reduce((a, b) => a + b, 0n);

export interface Filters {
  branchId?: string;
  projectId?: string;
  fundId?: string;
}
export type Compare = 'previous_period' | 'previous_year';
export type TrialView = 'adjusted' | 'unadjusted' | 'post_closing';
type Basis = 'accrual' | 'cash';

/** Entries that adjust the books at the end of a period. Using up an advance shares the type but is trading. */
const ADJUSTING = `(je.journal_type IN ('J17','J19','J20','J21','J24','J40') AND je.source_type <> 'credit_applied')`;
export const CLOSING_SOURCE = 'year_end_close';

const rowJson = (r: Row) => ({
  kind: r.kind,
  ...(r.key ? { key: r.key } : {}),
  label: r.label,
  ...(r.code ? { code: r.code } : {}),
  ...(r.accountId ? { accountId: r.accountId } : {}),
  ...(r.amounts ? { amounts: r.amounts.map(s) } : {}),
});
const STYLE: Record<Row['kind'], TableRow['style']> = {
  heading: 'heading',
  subheading: 'muted',
  line: 'normal',
  subtotal: 'subtotal',
  total: 'total',
  muted: 'muted',
};
/** The same rows the screen shows, as a table to export. */
const rowDoc = (rows: Row[], labels: string[]): Pick<TableDoc, 'columns' | 'rows'> => ({
  columns: [
    { key: 'code', label: 'Code', weight: 1 },
    { key: 'name', label: 'Account', weight: labels.length > 4 ? 4 : 6 },
    ...labels.map((label, i): TableColumn => ({ key: `c${i}`, label, kind: 'money', weight: 2.5 })),
  ],
  rows: rows.map((r) => ({
    style: STYLE[r.kind],
    cells: {
      code: r.code ?? '',
      name: r.label,
      ...Object.fromEntries((r.amounts ?? []).map((a, i) => [`c${i}`, a])),
    },
  })),
});

@Injectable()
export class StatementsService {
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(Clock) private readonly clock: Clock,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}
  private today = () => lagosDate(this.clock.now());

  private async company(tx: Tx): Promise<{ name: string; fyStart: number; method: Basis }> {
    const t = (
      await tx.query(
        `SELECT t.name, t.fiscal_year_start_month, s.accounting_method
           FROM tenants t LEFT JOIN tenant_settings s ON s.tenant_id = t.id LIMIT 1`,
      )
    ).rows[0];
    return {
      name: t.name,
      fyStart: t.fiscal_year_start_month,
      method: (t.accounting_method as Basis | null) ?? 'accrual',
    };
  }

  /** Checks what the statement is narrowed to, and names it for the heading and the export. */
  private async filters(tx: Tx, f: Filters): Promise<string[]> {
    const out: string[] = [];
    const scope = currentContext()?.branchScope;
    if (f.branchId && scope && scope !== 'all' && !scope.includes(f.branchId))
      throw fail('BRANCH_FORBIDDEN', 403, 'You do not work in that branch');
    for (const [label, table, id] of [
      ['Branch', 'branches', f.branchId],
      ['Project', 'projects', f.projectId],
      ['Fund', 'islamic_funds', f.fundId],
    ] as const) {
      if (!id) continue;
      const r = (await tx.query(`SELECT name FROM ${table} WHERE id=$1`, [id])).rows[0];
      if (!r) throw fail('FILTER_NOT_FOUND', 404, `${label} not found`);
      out.push(`${label}: ${r.name}`);
    }
    return out;
  }

  private range(q: { from?: string; to?: string }, fyStart: number): Span {
    const to = q.to ?? this.today();
    const from = q.from ?? fiscalYearStart(to, fyStart);
    if (from > to) throw fail('INVALID_RANGE', 422, 'The start date is after the end date');
    return { from, to };
  }

  private meta(co: { name: string }, basis: Basis, filters: string[]) {
    return {
      company: co.name,
      basis,
      currency: 'NGN',
      filters,
      generatedAt: this.clock.now().toISOString(),
    };
  }
  private subtitle(when: string, basis: Basis, filters: string[]) {
    return [
      when,
      basis === 'cash' ? 'Cash basis' : 'Accrual basis',
      ...filters,
      'Amounts in naira',
    ].join('. ');
  }

  // ------------------------------------------------------------ reading the ledger

  /** `$1` to `$3` narrow the lines; the caller's own parameters follow. */
  private static readonly NARROW = `
    ($1::uuid IS NULL OR COALESCE(jl.branch_id, je.branch_id) = $1)
    AND ($2::uuid IS NULL OR jl.project_id = $2 OR (jl.project_id IS NULL AND EXISTS (
          SELECT 1 FROM entry_projects ep WHERE ep.source_type = je.source_type AND ep.source_id = je.source_id AND ep.project_id = $2)))
    AND ($3::uuid IS NULL OR jl.fund_id = $3)`;
  private narrow = (f: Filters) => [f.branchId ?? null, f.projectId ?? null, f.fundId ?? null];

  /** Debits and credits of every account between two dates. `where` further limits the entries. */
  private async sums(
    tx: Tx,
    f: Filters,
    from: string | null,
    to: string,
    where = 'true',
  ): Promise<Map<string, { d: bigint; c: bigint }>> {
    const r = await tx.query(
      `SELECT jl.account_id AS id, SUM(jl.debit) AS d, SUM(jl.credit) AS c
         FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
        WHERE ${StatementsService.NARROW} AND ($4::date IS NULL OR je.entry_date >= $4::date) AND je.entry_date <= $5::date
          AND (${where}) GROUP BY jl.account_id`,
      [...this.narrow(f), from, to],
    );
    return new Map(r.rows.map((x) => [x.id as string, { d: BigInt(x.d), c: BigInt(x.c) }]));
  }

  private async accounts(tx: Tx): Promise<Array<Omit<Acc, 'net'>>> {
    // Money whose sender is unknown is settled as soon as it is matched, whatever its account's class.
    const r = await tx.query(
      `SELECT a.id, a.code, a.name, a.type, a.subtype,
              COALESCE(a.term, CASE WHEN EXISTS (SELECT 1 FROM account_mappings m WHERE m.account_id = a.id AND m.key = 'UNIDENTIFIED_RECEIPTS') THEN 'current' END) AS term
         FROM accounts a WHERE a.subtype IS DISTINCT FROM 'header' ORDER BY a.code`,
    );
    return r.rows as Array<Omit<Acc, 'net'>>;
  }

  /** Cash basis: sales when customers pay, costs when the business pays. The year-end transfer is neither. */
  private async cashSums(
    tx: Tx,
    from: string | null,
    to: string,
  ): Promise<Map<string, { d: bigint; c: bigint }>> {
    const r = await tx.query(CASH_BASIS_SQL, [from, to]);
    return new Map(
      r.rows.map((x) => [x.id as string, { d: BigInt(x.debit), c: BigInt(x.credit) }]),
    );
  }

  private columns(
    accounts: Array<Omit<Acc, 'net'>>,
    cols: Array<Map<string, { d: bigint; c: bigint }>>,
  ): Acc[] {
    return accounts.map((a) => ({
      ...a,
      net: cols.map((m) => {
        const t = m.get(a.id);
        return t ? t.d - t.c : 0n;
      }),
    }));
  }

  // ------------------------------------------------------------ trial balance

  async trialBalance(
    tenantId: string,
    q: Filters & {
      asOf?: string;
      from?: string;
      view?: TrialView;
      compare?: Compare;
      category?: AccountType;
    },
  ) {
    return this.db.forTenant(tenantId, async (tx) => {
      const co = await this.company(tx);
      const { from, to } = this.range({ from: q.from, to: q.asOf }, co.fyStart);
      const view = q.view ?? 'adjusted';
      const filters = await this.filters(tx, q);
      // Before a year is closed its income and expenses are still there; the post-closing view shows them moved.
      const moved =
        view === 'post_closing'
          ? 'true'
          : view === 'unadjusted'
            ? `je.source_type <> '${CLOSING_SOURCE}' AND NOT ${ADJUSTING}`
            : `je.source_type <> '${CLOSING_SOURCE}'`;
      const at = async (span: Span) => ({
        opening: await this.sums(tx, q, null, addDays(span.from, -1)),
        moves: await this.sums(tx, q, span.from, span.to, moved),
      });
      const now = await at({ from, to });
      const before = q.compare
        ? (q.compare === 'previous_year' ? lastYear : previousSpan)({ from, to })
        : null;
      const then = before ? await at(before) : null;
      const none = { d: 0n, c: 0n };
      const dr = (n: bigint) => (n > 0n ? n : 0n);
      const cr = (n: bigint) => (n < 0n ? -n : 0n);
      const lines = (await this.accounts(tx))
        .filter((a) => !q.category || a.type === q.category)
        .map((a) => {
          const open = now.opening.get(a.id) ?? none;
          const move = now.moves.get(a.id) ?? none;
          const opening = open.d - open.c;
          const closing = opening + move.d - move.c;
          const po = then?.opening.get(a.id) ?? none;
          const pm = then?.moves.get(a.id) ?? none;
          const previous = po.d - po.c + pm.d - pm.c;
          return {
            id: a.id,
            code: a.code,
            name: a.name,
            type: a.type,
            openingDebit: dr(opening),
            openingCredit: cr(opening),
            movementDebit: move.d,
            movementCredit: move.c,
            debit: dr(closing),
            credit: cr(closing),
            previousDebit: dr(previous),
            previousCredit: cr(previous),
          };
        });
      const FIGURES = [
        'openingDebit',
        'openingCredit',
        'movementDebit',
        'movementCredit',
        'debit',
        'credit',
        'previousDebit',
        'previousCredit',
      ] as const;
      const live = lines.filter((l) => FIGURES.some((k) => l[k] !== 0n));
      const totals = Object.fromEntries(
        FIGURES.map((k) => [k, sum(live.map((l) => l[k]))]),
      ) as Record<(typeof FIGURES)[number], bigint>;
      const difference = totals.debit - totals.credit;
      const partial = filters.length > 0 || Boolean(q.category);
      const balanced = difference === 0n;
      const json = {
        ...this.meta(co, 'accrual', filters),
        asOf: to,
        from,
        view,
        compareTo: before?.to ?? null,
        lines: live.map((l) => ({
          accountId: l.id,
          code: l.code,
          name: l.name,
          type: l.type,
          ...Object.fromEntries(FIGURES.map((k) => [k, s(l[k])])),
        })),
        totals: Object.fromEntries(FIGURES.map((k) => [k, s(totals[k])])),
        totalDebit: s(totals.debit),
        totalCredit: s(totals.credit),
        difference: s(difference),
        /** part of the books on its own need not balance */
        partial,
        balanced,
      };
      const viewName = {
        adjusted: 'Adjusted, before year-end closing',
        unadjusted: 'Unadjusted',
        post_closing: 'After year-end closing',
      }[view];
      const money = (key: string, label: string): TableColumn => ({
        key,
        label,
        kind: 'money',
        weight: 2.2,
      });
      const doc: TableDoc = {
        company: co.name,
        title: 'Trial balance',
        subtitle: this.subtitle(`${from} to ${to}. ${viewName}`, 'accrual', filters),
        slug: `trial-balance-${to}`,
        columns: [
          { key: 'code', label: 'Code', weight: 1.2 },
          { key: 'name', label: 'Account', weight: 4 },
          { key: 'type', label: 'Type', weight: 1.4 },
          money('openingDebit', 'Opening Dr'),
          money('openingCredit', 'Opening Cr'),
          money('movementDebit', 'Movement Dr'),
          money('movementCredit', 'Movement Cr'),
          money('debit', 'Closing Dr'),
          money('credit', 'Closing Cr'),
          ...(before
            ? [
                money('previousDebit', `${before.to} Dr`),
                money('previousCredit', `${before.to} Cr`),
              ]
            : []),
        ],
        rows: [
          ...live.map((l) => ({ cells: { ...l } })),
          { style: 'total' as const, cells: { name: 'Total', ...totals } },
        ],
        notes: balanced
          ? []
          : [
              partial
                ? 'This shows part of the books, so its debits and credits need not agree.'
                : 'WARNING: debits and credits do not agree.',
            ],
      };
      return { json, doc };
    });
  }

  // ---------------------------------------------------------- profit and loss

  async profitAndLoss(
    tenantId: string,
    q: Filters & {
      from?: string;
      to?: string;
      basis?: Basis;
      compare?: Compare;
      by?: 'month' | 'quarter';
    },
  ) {
    return this.db.forTenant(tenantId, async (tx) => {
      const co = await this.company(tx);
      const span = this.range(q, co.fyStart);
      const filters = await this.filters(tx, q);
      // The cash basis is worked out from whole documents, which a branch or project cannot be cut from.
      if (q.basis === 'cash' && filters.length)
        throw fail(
          'FILTER_NEEDS_ACCRUAL',
          422,
          'A branch, project or fund can only be shown on the accrual basis',
        );
      const basis: Basis = filters.length ? 'accrual' : (q.basis ?? co.method);
      const spans: Span[] = q.by
        ? splitSpan(span, q.by)
        : [
            span,
            ...(q.compare
              ? [q.compare === 'previous_year' ? lastYear(span) : previousSpan(span)]
              : []),
          ];
      if (spans.length > 24)
        throw fail('TOO_MANY_COLUMNS', 422, 'Choose a shorter time: up to 24 columns are shown');
      if (q.by && spans.length > 1) spans.push(span);
      const cols = [];
      for (const x of spans)
        cols.push(
          basis === 'cash'
            ? await this.cashSums(tx, x.from, x.to)
            : await this.sums(tx, q, x.from, x.to, `je.source_type <> '${CLOSING_SOURCE}'`),
        );
      const accounts = this.columns(await this.accounts(tx), cols);
      const pl = profitRows(accounts, spans.length);
      const whole = q.by ? spans.length - 1 : 0;
      const labels = spans.map((x, i) =>
        q.by && i === whole && spans.length > 1 ? 'Total' : spanLabel(x, q.by),
      );
      // The plain sections other screens read: income, cost of sales and running costs of the whole period.
      const section = (pick: (a: Acc) => boolean, sign: 1n | -1n) => {
        const lines = accounts
          .filter((a) => pick(a) && a.net[whole] !== 0n)
          .map((a) => ({
            accountId: a.id,
            code: a.code,
            name: a.name,
            amount: s(sign * a.net[whole]!),
          }));
        return { lines, total: s(sum(lines.map((l) => BigInt(l.amount)))) };
      };
      const costOfSales = section((a) => a.type === 'expense' && a.subtype === 'cogs', 1n);
      const income = section((a) => a.type === 'income', -1n);
      const json = {
        ...this.meta(co, basis, filters),
        from: span.from,
        to: span.to,
        columns: spans.map((x, i) => ({ ...x, label: labels[i]! })),
        rows: pl.rows.map(rowJson),
        measures: { ...pl.measures, ebitda: pl.measures.ebitda.map(s) },
        income,
        expenses: section((a) => a.type === 'expense', 1n),
        costOfSales,
        grossProfit: s(BigInt(income.total) - BigInt(costOfSales.total)),
        operatingExpenses: section((a) => a.type === 'expense' && a.subtype !== 'cogs', 1n),
        netProfit: s(pl.netProfit[whole]!),
      };
      const pct = (xs: Array<string | null>) =>
        xs
          .map((x, i) => (x === null ? null : `${labels[i]}: ${x}%`))
          .filter(Boolean)
          .join(', ');
      const doc: TableDoc = {
        company: co.name,
        title: 'Profit and loss',
        subtitle: this.subtitle(`${span.from} to ${span.to}`, basis, filters),
        slug: `profit-and-loss-${span.from}-to-${span.to}`,
        ...rowDoc(pl.rows, labels),
        notes: [
          `Gross margin ${pct(pl.measures.grossMargin) || 'not available without revenue'}`,
          `Net margin ${pct(pl.measures.netMargin) || 'not available without revenue'}`,
        ],
      };
      return { json, doc };
    });
  }

  // ------------------------------------------------------------ balance sheet

  async balanceSheet(
    tenantId: string,
    q: { asOf?: string; branchId?: string; compare?: 'year_start' | 'previous_year' } = {},
  ) {
    return this.db.forTenant(tenantId, async (tx) => {
      const co = await this.company(tx);
      const date = q.asOf ?? this.today();
      const filters = await this.filters(tx, q);
      const yearStart = fiscalYearStart(date, co.fyStart);
      const dates = [
        date,
        ...(q.compare === 'year_start'
          ? [addDays(yearStart, -1)]
          : q.compare === 'previous_year'
            ? [addMonths(date, -12)]
            : []),
      ];
      const list = await this.accounts(tx);
      const cols = [];
      const thisYear: bigint[] = [];
      for (const d of dates) {
        cols.push(await this.sums(tx, q, null, d));
        const year = await this.sums(tx, q, fiscalYearStart(d, co.fyStart), d);
        thisYear.push(
          sum(
            list
              .filter((a) => a.type === 'income' || a.type === 'expense')
              .map((a) => {
                const t = year.get(a.id);
                return t ? t.c - t.d : 0n;
              }),
          ),
        );
      }
      const accounts = this.columns(list, cols);
      const bs = balanceRows(accounts, thisYear, dates.length, Boolean(q.branchId));
      const balanced = bs.difference.every((d) => d === 0n);
      const section = (type: AccountType) => {
        const lines = accounts
          .filter((a) => a.type === type && a.net[0] !== 0n)
          .map((a) => ({
            accountId: a.id,
            code: a.code,
            name: a.name,
            amount: s(type === 'asset' ? a.net[0]! : -a.net[0]!),
          }));
        return { lines, total: s(sum(lines.map((l) => BigInt(l.amount)))) };
      };
      const amount = (key: string) => bs.rows.find((r) => r.key === key)?.amounts?.[0] ?? 0n;
      const labels = dates.map((d) => `At ${d}`);
      const json = {
        ...this.meta(co, 'accrual', filters),
        asOf: date,
        columns: dates.map((d, i) => ({ asOf: d, label: labels[i]! })),
        rows: bs.rows.map(rowJson),
        difference: s(bs.difference[0]!),
        assets: section('asset'),
        liabilities: section('liability'),
        equity: {
          lines: section('equity').lines,
          earningsToDate: s(amount('thisYear') + amount('earlierYears')),
          total: s(amount('equity')),
        },
        totalLiabilitiesAndEquity: s(amount('liabilitiesAndEquity')),
        balanced,
      };
      const doc: TableDoc = {
        company: co.name,
        title: 'Balance sheet',
        subtitle: this.subtitle(`As at ${date}`, 'accrual', filters),
        slug: `balance-sheet-${date}`,
        ...rowDoc(bs.rows, labels),
        notes: balanced ? [] : ['WARNING: assets do not equal liabilities plus equity.'],
      };
      return { json, doc };
    });
  }

  // ---------------------------------------------------------------- cash flow

  private async cashFlowColumn(tx: Tx, span: Span, branchId: string | undefined) {
    const f = { branchId };
    const list = await this.accounts(tx);
    const open = await this.sums(tx, f, null, addDays(span.from, -1));
    const moves = await this.sums(
      tx,
      f,
      span.from,
      span.to,
      `je.source_type <> '${CLOSING_SOURCE}'`,
    );
    const net = (m: typeof open, id: string) => {
      const t = m.get(id);
      return t ? t.d - t.c : 0n;
    };
    const rows: BalanceMove[] = list.map((a) => {
      const o = net(open, a.id);
      return { ...a, open: o, close: o + net(moves, a.id) };
    });
    // Depreciation and amortization alike, wherever an asset category keeps its own: none of it is cash.
    const accum = (
      await tx.query(
        `SELECT account_id FROM account_mappings WHERE key IN ('ACCUM_DEPRECIATION','ACCUM_AMORTIZATION')
         UNION SELECT accum_dep_account_id FROM asset_categories WHERE accum_dep_account_id IS NOT NULL`,
      )
    ).rows.map((x) => x.account_id as string);
    // The other side of every entry that moved cash. A transfer between the business's own accounts has none.
    const other = await tx.query(
      `SELECT a.id, a.code, a.name, a.type, a.subtype, je.source_type, jl.cash_flow, SUM(jl.credit - jl.debit) AS amount
         FROM journal_entries je JOIN journal_lines jl ON jl.entry_id = je.id JOIN accounts a ON a.id = jl.account_id
        WHERE je.entry_date BETWEEN $1::date AND $2::date AND a.subtype NOT IN ('cash','bank')
          AND ($3::uuid IS NULL OR COALESCE(jl.branch_id, je.branch_id) = $3)
          AND EXISTS (SELECT 1 FROM journal_lines cl JOIN accounts ca ON ca.id = cl.account_id
                       WHERE cl.entry_id = je.id AND ca.subtype IN ('cash','bank'))
        GROUP BY a.id, je.source_type, jl.cash_flow`,
      [span.from, span.to, branchId ?? null],
    );
    const direct = cashSections(
      other.rows.map(
        (x): CashLine => ({
          accountId: x.id,
          code: x.code,
          name: x.name,
          type: x.type,
          subtype: x.subtype,
          sourceType: x.source_type,
          cashFlow: x.cash_flow,
          amount: BigInt(x.amount),
        }),
      ),
    );
    const books = cashFlow(rows, accum);
    const flows = direct.operating.total + direct.investing.total + direct.financing.total;
    const netChange = books.closingCash - books.openingCash;
    // Cash that came from or went to another branch in one entry; for the whole business there is none.
    const branches = netChange - flows;
    // What profit and the balances hold that investing and financing already count, or that never was cash:
    // a gain on a sale, equipment bought on credit.
    const adjustment =
      direct.operating.total -
      (books.netProfit + books.operating.depreciation.total + books.operating.workingCapital.total);
    return { books, direct, netChange, branches, adjustment };
  }

  async cashFlow(
    tenantId: string,
    q: {
      from?: string;
      to?: string;
      branchId?: string;
      method?: 'direct' | 'indirect';
      compare?: Compare;
    },
  ) {
    return this.db.forTenant(tenantId, async (tx) => {
      const co = await this.company(tx);
      const span = this.range(q, co.fyStart);
      const filters = await this.filters(tx, { branchId: q.branchId });
      const method = q.method ?? 'indirect';
      const spans = [
        span,
        ...(q.compare ? [q.compare === 'previous_year' ? lastYear(span) : previousSpan(span)] : []),
      ];
      const cols: Array<Awaited<ReturnType<typeof this.cashFlowColumn>>> = [];
      for (const x of spans) cols.push(await this.cashFlowColumn(tx, x, q.branchId));
      type Col = (typeof cols)[number];
      const all = (f: (c: Col) => bigint) => cols.map(f);
      /** the accounts of a section across the columns, each with its amount or nothing */
      const merge = (
        f: (c: Col) => Array<{ code: string; name: string; amount: bigint }>,
      ): Row[] => {
        const by = new Map<string, Row>();
        cols.forEach((c, i) => {
          for (const l of f(c)) {
            const r: Row = by.get(l.code) ?? {
              kind: 'line',
              code: l.code,
              label: l.name,
              amounts: cols.map(() => 0n),
            };
            r.amounts![i] = l.amount;
            by.set(l.code, r);
          }
        });
        return [...by.values()].sort((a, b) => (a.code! < b.code! ? -1 : 1));
      };
      const some = (xs: bigint[]) => xs.some((x) => x !== 0n);
      const optional = (key: string, label: string, amounts: bigint[]): Row[] =>
        some(amounts) ? [{ kind: 'line', key, label, amounts }] : [];
      const operating: Row[] =
        method === 'direct'
          ? merge((c) =>
              c.direct.operating.lines.map((l) => ({
                code: l.key,
                name: l.label,
                amount: l.amount,
              })),
            ).map((r) => ({ ...r, code: undefined, key: r.code }))
          : [
              {
                kind: 'line',
                key: 'netProfit',
                label: 'Net profit',
                amounts: all((c) => c.books.netProfit),
              },
              ...merge((c) => c.books.operating.depreciation.lines).map((r) => ({
                ...r,
                label: `Add back: ${r.label}`,
              })),
              ...merge((c) => c.books.operating.workingCapital.lines).map((r) => ({
                ...r,
                label: `Change in ${r.label}`,
              })),
              ...optional(
                'adjustment',
                'Less: investing, financing and items that did not use cash',
                all((c) => c.adjustment),
              ),
            ];
      const rows: Row[] = [
        { kind: 'heading', label: 'Operating activities' },
        ...operating,
        {
          kind: 'subtotal',
          key: 'operating',
          label: 'Cash from operating activities',
          amounts: all((c) => c.direct.operating.total),
        },
        { kind: 'heading', label: 'Investing activities' },
        ...merge((c) => c.direct.investing.lines),
        {
          kind: 'subtotal',
          key: 'investing',
          label: 'Cash from investing activities',
          amounts: all((c) => c.direct.investing.total),
        },
        { kind: 'heading', label: 'Financing activities' },
        ...merge((c) => c.direct.financing.lines),
        {
          kind: 'subtotal',
          key: 'financing',
          label: 'Cash from financing activities',
          amounts: all((c) => c.direct.financing.total),
        },
        ...optional(
          'branches',
          'Moved between branches',
          all((c) => c.branches),
        ),
        {
          kind: 'subtotal',
          key: 'netChange',
          label: 'Net change in cash',
          amounts: all((c) => c.netChange),
        },
        {
          kind: 'line',
          key: 'openingCash',
          label: 'Cash at the start',
          amounts: all((c) => c.books.openingCash),
        },
        {
          kind: 'total',
          key: 'closingCash',
          label: 'Cash at the end',
          amounts: all((c) => c.books.closingCash),
        },
      ];
      const c = cols[0]!;
      const reconciles = cols.every((x) => Boolean(q.branchId) || x.branches === 0n);
      const lines = (xs: Array<{ code: string; name: string; amount: bigint }>) =>
        xs.map((l) => ({
          accountId: ((l as { id?: string }).id ?? (l as { accountId?: string }).accountId)!,
          code: l.code,
          name: l.name,
          amount: s(l.amount),
        }));
      const json = {
        ...this.meta(co, 'accrual', filters),
        from: span.from,
        to: span.to,
        method,
        columns: spans.map((x) => ({ ...x, label: spanLabel(x) })),
        rows: rows.map(rowJson),
        openingCash: s(c.books.openingCash),
        closingCash: s(c.books.closingCash),
        netChange: s(c.netChange),
        reconciles,
        operating: {
          netProfit: s(c.books.netProfit),
          depreciation: {
            lines: lines(c.books.operating.depreciation.lines),
            total: s(c.books.operating.depreciation.total),
          },
          workingCapital: {
            lines: lines(c.books.operating.workingCapital.lines),
            total: s(c.books.operating.workingCapital.total),
          },
          adjustment: s(c.adjustment),
          direct: c.direct.operating.lines.map((l) => ({ ...l, amount: s(l.amount) })),
          total: s(c.direct.operating.total),
        },
        investing: { lines: lines(c.direct.investing.lines), total: s(c.direct.investing.total) },
        financing: { lines: lines(c.direct.financing.lines), total: s(c.direct.financing.total) },
        cashAccounts: c.books.cashAccounts.map((x) => ({
          accountId: x.id,
          code: x.code,
          name: x.name,
          opening: s(x.opening),
          closing: s(x.closing),
        })),
      };
      const doc: TableDoc = {
        company: co.name,
        title: 'Cash flow statement',
        subtitle: this.subtitle(
          `${span.from} to ${span.to}. ${method === 'direct' ? 'Direct method' : 'Indirect method'}`,
          'accrual',
          filters,
        ),
        slug: `cash-flow-${span.from}-to-${span.to}`,
        ...rowDoc(
          rows,
          spans.map((x) => spanLabel(x)),
        ),
        notes: reconciles
          ? []
          : ['The sections do not add up to the change in cash. Please contact support.'],
      };
      return { json, doc };
    });
  }

  // --------------------------------------------- changes in equity and in funds

  async changesInEquity(tenantId: string, q: { from?: string; to?: string }) {
    return this.db.forTenant(tenantId, async (tx) => {
      const co = await this.company(tx);
      const { from, to } = this.range(q, co.fyStart);
      const closing = `je.source_type = '${CLOSING_SOURCE}'`;
      const r = await tx.query(
        `SELECT CASE WHEN a.type = 'equity' THEN a.id END AS id, a.code, a.name, a.subtype, f.id AS fund_id, f.name AS fund_name, f.restricted, a.type = 'equity' AS equity,
                SUM(jl.credit - jl.debit) FILTER (WHERE je.entry_date < $1::date) AS opening,
                SUM(jl.credit) FILTER (WHERE je.entry_date >= $1::date AND NOT ${closing}) AS cr,
                SUM(jl.debit) FILTER (WHERE je.entry_date >= $1::date AND NOT ${closing}) AS dr,
                SUM(jl.credit - jl.debit) FILTER (WHERE je.entry_date >= $1::date AND ${closing}) AS moved
           FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
           JOIN accounts a ON a.id = jl.account_id LEFT JOIN islamic_funds f ON f.id = jl.fund_id AND a.subtype = 'fund'
          WHERE je.entry_date <= $2::date AND a.type IN ('equity','income','expense')
          GROUP BY a.id, f.id ORDER BY a.code, f.name NULLS FIRST`,
        [from, to],
      );
      interface Line {
        key: string;
        code: string;
        name: string;
        restricted: boolean | null;
        opening: bigint;
        profit: bigint;
        added: bigint;
        used: bigint;
        transfer: bigint;
        closing: bigint;
      }
      const n = (v: unknown) => BigInt((v as string | null) ?? 0);
      const make = (l: Omit<Line, 'closing'>): Line => ({
        ...l,
        closing: l.opening + l.profit + l.added - l.used + l.transfer,
      });
      const owners: Line[] = [];
      const funds: Line[] = [];
      let unclosed = { opening: 0n, profit: 0n, transfer: 0n };
      for (const x of r.rows) {
        if (!x.equity) {
          unclosed = {
            opening: unclosed.opening + n(x.opening),
            profit: unclosed.profit + n(x.cr) - n(x.dr),
            transfer: unclosed.transfer + n(x.moved),
          };
          continue;
        }
        const l = make({
          key: `${x.id}:${x.fund_id ?? ''}`,
          code: x.code,
          name: x.fund_name ? `${x.name}: ${x.fund_name}` : x.name,
          restricted: (x.restricted as boolean | null) ?? null,
          opening: n(x.opening),
          profit: 0n,
          added: n(x.cr),
          used: n(x.dr),
          transfer: n(x.moved),
        });
        if (l.opening || l.added || l.used || l.transfer)
          (x.subtype === 'fund' ? funds : owners).push(l);
      }
      owners.push(
        make({
          key: 'unclosed',
          code: '',
          name: 'Profit not yet moved to retained earnings',
          restricted: null,
          ...unclosed,
          added: 0n,
          used: 0n,
        }),
      );
      const FIG = ['opening', 'profit', 'added', 'used', 'transfer', 'closing'] as const;
      const tot = (xs: Line[]) =>
        Object.fromEntries(FIG.map((k) => [k, sum(xs.map((l) => l[k]))])) as Record<
          (typeof FIG)[number],
          bigint
        >;
      const str = (o: Record<(typeof FIG)[number], bigint>) =>
        Object.fromEntries(FIG.map((k) => [k, s(o[k])]));
      const grand = tot([...owners, ...funds]);
      // the closing figure must be the equity on the balance sheet
      const books = (
        await tx.query(
          `SELECT COALESCE(SUM(CASE WHEN a.type IN ('asset','liability') THEN jl.debit - jl.credit ELSE 0 END),0) AS net
             FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id JOIN accounts a ON a.id = jl.account_id
            WHERE je.entry_date <= $1::date`,
          [to],
        )
      ).rows[0];
      const agrees = BigInt(books.net) === grand.closing;
      const view = (l: Line) => ({
        key: l.key,
        code: l.code,
        name: l.name,
        restricted: l.restricted,
        ...str(l),
      });
      const json = {
        ...this.meta(co, 'accrual', []),
        from,
        to,
        equity: { lines: owners.map(view), totals: str(tot(owners)) },
        funds: { lines: funds.map(view), totals: str(tot(funds)) },
        restricted: s(sum(funds.filter((l) => l.restricted === true).map((l) => l.closing))),
        totals: str(grand),
        agrees,
      };
      const money = (key: string, label: string): TableColumn => ({
        key,
        label,
        kind: 'money',
        weight: 2.2,
      });
      const row = (l: Line): TableRow => ({ cells: { ...l, restricted: undefined } });
      const doc: TableDoc = {
        company: co.name,
        title: 'Changes in equity and funds',
        subtitle: this.subtitle(`${from} to ${to}`, 'accrual', []),
        slug: `changes-in-equity-${from}-to-${to}`,
        columns: [
          { key: 'code', label: 'Code', weight: 1 },
          { key: 'name', label: 'Component', weight: 4 },
          money('opening', 'Opening'),
          money('profit', 'Profit or loss'),
          money('added', 'Added'),
          money('used', 'Taken out or used'),
          money('transfer', 'Year-end transfer'),
          money('closing', 'Closing'),
        ],
        rows: [
          { style: 'heading', cells: { name: 'Equity' } },
          ...owners.map(row),
          { style: 'subtotal', cells: { name: 'Total equity', ...tot(owners) } },
          ...(funds.length
            ? [
                { style: 'heading' as const, cells: { name: 'Funds' } },
                ...funds.map(row),
                { style: 'subtotal' as const, cells: { name: 'Total funds', ...tot(funds) } },
              ]
            : []),
          { style: 'total', cells: { name: 'Total equity and funds', ...grand } },
        ],
        notes: agrees ? [] : ['WARNING: this does not agree with the balance sheet.'],
      };
      return { json, doc };
    });
  }

  // ------------------------------------------------------- notes and schedules

  async notes(tenantId: string, q: { from?: string; to?: string }) {
    return this.db.forTenant(tenantId, async (tx) => {
      const co = await this.company(tx);
      const { from, to } = this.range(q, co.fyStart);
      const written = new Map(
        (await tx.query(`SELECT key, body FROM statement_notes`)).rows.map((x) => [
          x.key as string,
          x.body as string,
        ]),
      );
      const costing = (await tx.query(`SELECT costing_method FROM tenant_settings`)).rows[0];
      const list = await this.accounts(tx);
      const open = await this.sums(tx, {}, null, addDays(from, -1));
      const moves = await this.sums(tx, {}, from, to, `je.source_type <> '${CLOSING_SOURCE}'`);
      const zero = { d: 0n, c: 0n };
      const schedules = SCHEDULES.map((x) => {
        const lines = list
          .filter((a) => x.classes.includes(a.subtype))
          .map((a) => {
            const o = open.get(a.id) ?? zero;
            const m = moves.get(a.id) ?? zero;
            const sign = a.type === 'asset' ? 1n : -1n;
            const opening = sign * (o.d - o.c);
            const up = a.type === 'asset' ? m.d : m.c;
            const down = a.type === 'asset' ? m.c : m.d;
            return {
              accountId: a.id,
              code: a.code,
              name: a.name,
              opening,
              added: up,
              reduced: down,
              closing: opening + up - down,
            };
          })
          .filter((l) => l.opening || l.added || l.reduced);
        const t = (k: 'opening' | 'added' | 'reduced' | 'closing') => sum(lines.map((l) => l[k]));
        return {
          key: x.key,
          title: x.title,
          lines,
          totals: {
            opening: t('opening'),
            added: t('added'),
            reduced: t('reduced'),
            closing: t('closing'),
          },
        };
      }).filter((x) => x.lines.length);
      const basis = [
        `These statements are prepared from the general ledger of ${co.name} for ${from} to ${to}, in Nigerian naira (NGN).`,
        co.method === 'cash'
          ? 'The company reads its profit and loss on the cash basis. The balance sheet, cash flow and changes in equity are on the accrual basis.'
          : 'Income and expenses are recognised when earned or incurred (accrual basis).',
        `Stock is valued ${COSTING[String(costing?.costing_method)] ?? COSTING.weighted_average}.`,
        'These are management statements. They are not statutory financial statements until the disclosures your framework requires are complete and they have been approved.',
      ];
      const texts = STATEMENT_NOTE_KEYS.map((key) => ({
        key,
        title: STATEMENT_NOTES[key],
        body: written.get(key) ?? '',
      }));
      const figures = (o: {
        opening: bigint;
        added: bigint;
        reduced: bigint;
        closing: bigint;
      }) => ({
        opening: s(o.opening),
        added: s(o.added),
        reduced: s(o.reduced),
        closing: s(o.closing),
      });
      const json = {
        ...this.meta(co, 'accrual', []),
        from,
        to,
        basisText: basis,
        notes: texts,
        schedules: schedules.map((x) => ({
          ...x,
          lines: x.lines.map((l) => ({ ...l, ...figures(l) })),
          totals: figures(x.totals),
        })),
      };
      const money = (key: string, label: string): TableColumn => ({
        key,
        label,
        kind: 'money',
        weight: 2.4,
      });
      const doc: TableDoc = {
        company: co.name,
        title: 'Notes to the statements',
        subtitle: this.subtitle(`${from} to ${to}`, 'accrual', []),
        slug: `notes-${from}-to-${to}`,
        columns: [
          { key: 'code', label: 'Code', weight: 1 },
          { key: 'name', label: 'Schedule', weight: 5 },
          money('opening', 'Opening'),
          money('added', 'Increases'),
          money('reduced', 'Decreases'),
          money('closing', 'Closing'),
        ],
        rows: schedules.flatMap((x): TableRow[] => [
          { style: 'heading', cells: { name: x.title } },
          ...x.lines.map((l) => ({
            cells: {
              code: l.code,
              name: l.name,
              opening: l.opening,
              added: l.added,
              reduced: l.reduced,
              closing: l.closing,
            },
          })),
          { style: 'subtotal', cells: { name: `Total: ${x.title}`, ...x.totals } },
        ]),
        notes: [...basis, ...texts.filter((x) => x.body).map((x) => `${x.title}: ${x.body}`)],
      };
      return { json, doc };
    });
  }

  async saveNote(a: { tenantId: string; userId: string }, key: StatementNoteKey, body: string) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const before = (await tx.query(`SELECT body FROM statement_notes WHERE key=$1`, [key]))
        .rows[0]?.body as string | undefined;
      await tx.query(
        `INSERT INTO statement_notes (tenant_id, key, body, updated_by, updated_at) VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (tenant_id, key) DO UPDATE SET body = EXCLUDED.body, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at`,
        [a.tenantId, key, body, a.userId, this.clock.now().toISOString()],
      );
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'statement_note_saved',
        category: 'financial',
        entityType: 'statement_note',
        summary: `Note to the statements changed: ${STATEMENT_NOTES[key]}`,
        changes: { body: { from: before ?? null, to: body } },
      });
      return { key, body };
    });
  }

  /** What the statements can be narrowed to. */
  async filterOptions(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const scope = currentContext()?.branchScope ?? 'all';
      const read = async (sql: string) =>
        (await tx.query(sql)).rows.map((x) => ({ id: x.id as string, name: x.name as string }));
      const branches = await read(`SELECT id, name FROM branches ORDER BY is_default DESC, name`);
      return {
        branches: branches.filter((b) => scope === 'all' || scope.includes(b.id)),
        projects: await read(`SELECT id, name FROM projects ORDER BY name LIMIT 500`),
        funds: await read(`SELECT id, name FROM islamic_funds ORDER BY name LIMIT 500`),
      };
    });
  }
}

const MONTHS = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');
function spanLabel(x: Span, by?: 'month' | 'quarter'): string {
  const [y, m] = x.from.split('-').map(Number) as [number, number];
  if (by === 'month') return `${MONTHS[m - 1]} ${y}`;
  if (by === 'quarter') return `Q${Math.ceil(m / 3)} ${y}`;
  return `${x.from} to ${x.to}`;
}

const COSTING: Record<string, string> = {
  weighted_average: 'at weighted average cost',
  fifo: 'first in, first out',
  lifo: 'last in, first out',
  fefo: 'first to expire, first out',
};

/** The supporting schedules: what each group of balances opened at, what moved it, and where it stands. */
const SCHEDULES: Array<{ key: string; title: string; classes: string[] }> = [
  {
    key: 'assets',
    title: 'Property, equipment and intangible assets',
    classes: ['fixed_asset', 'intangible_asset', 'waqf_asset'],
  },
  {
    key: 'depreciation',
    title: 'Accumulated depreciation, amortisation and impairment',
    classes: ['accum_depreciation'],
  },
  { key: 'inventory', title: 'Stock', classes: ['inventory'] },
  { key: 'receivables', title: 'Receivables', classes: ['receivable', 'settlement'] },
  { key: 'payables', title: 'Payables', classes: ['payable', 'reimbursements'] },
  {
    key: 'tax',
    title: 'Tax recoverable and payable',
    classes: ['tax', 'wht_receivable', 'vat_withheld', 'tax_payable', 'payroll_tax'],
  },
  {
    key: 'financing',
    title: 'Qard Hasan and other financing received',
    classes: ['loan', 'long_term', 'member_fund'],
  },
  {
    key: 'given',
    title: 'Financing and Qard Hasan given, and investments',
    classes: ['qard_receivable', 'qard_staff_receivable', 'islamic_receivable', 'investment'],
  },
  {
    key: 'restricted',
    title: 'Restricted cash and funds held for others',
    classes: ['restricted_cash', 'agency_fund', 'islamic'],
  },
  { key: 'funds', title: 'Fund balances', classes: ['fund'] },
];

const CASH_BASIS_SQL = `WITH base AS (
         SELECT jl.account_id, SUM(jl.debit) AS d, SUM(jl.credit) AS c
           FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id JOIN accounts a ON a.id = jl.account_id
           LEFT JOIN expense_claims ec ON je.source_type = 'expense' AND ec.id = je.source_id
          WHERE ($1::date IS NULL OR je.entry_date >= $1::date) AND je.entry_date <= $2::date
            AND je.source_type <> 'year_end_close'
            AND (je.source_type NOT IN ('sales_invoice','credit_note','bill','supplier_credit_note','expense','expense_reimbursement')
                 OR (je.source_type IN ('sales_invoice','credit_note') AND a.type = 'expense')
                 OR (je.source_type = 'expense' AND ec.paid_by = 'company'))
          GROUP BY jl.account_id),
       paid_in AS (
         SELECT i.id, i.total,
                COALESCE(SUM(al.amount) FILTER (WHERE r.received_date <= $2::date), 0) AS cum_to,
                COALESCE(SUM(al.amount) FILTER (WHERE $1::date IS NOT NULL AND r.received_date < $1::date), 0) AS cum_before
           FROM sales_invoices i JOIN allocations al ON al.invoice_id = i.id AND al.source_type = 'receipt'
           JOIN receipts r ON r.id = al.source_id WHERE i.status = 'issued' GROUP BY i.id),
       revenue AS (
         SELECT COALESCE(l.revenue_account_id, m.account_id) AS account_id,
                COALESCE(SUM(ROUND(p.cum_to::numeric * l.net / p.total) - ROUND(p.cum_before::numeric * l.net / p.total)), 0)::bigint AS amt
           FROM paid_in p JOIN sales_invoice_lines l ON l.invoice_id = p.id
           JOIN account_mappings m ON m.key = 'SALES_REVENUE' GROUP BY 1),
       paid_out AS (
         SELECT b.id AS bill_id, b.total,
                COALESCE(SUM(pa.amount) FILTER (WHERE p.payment_date <= $2::date), 0) AS cum_to,
                COALESCE(SUM(pa.amount) FILTER (WHERE $1::date IS NOT NULL AND p.payment_date < $1::date), 0) AS cum_before
           FROM bills b JOIN payables_allocations pa ON pa.bill_id = b.id AND pa.source_type = 'payment'
           JOIN supplier_payments p ON p.id = pa.source_id WHERE b.status = 'posted' GROUP BY b.id),
       bill_cost AS (
         SELECT l.account_id, COALESCE(SUM(ROUND(po.cum_to::numeric * l.net / po.total) - ROUND(po.cum_before::numeric * l.net / po.total)), 0)::bigint AS amt
           FROM paid_out po JOIN bill_lines l ON l.bill_id = po.bill_id GROUP BY l.account_id),
       repaid AS (
         SELECT ec.category_id AS account_id, SUM(ec.amount)::bigint AS amt
           FROM expense_claims ec JOIN journal_entries je ON je.id = ec.reimbursed_entry_id
          WHERE ec.paid_by = 'employee' AND ($1::date IS NULL OR je.entry_date >= $1::date) AND je.entry_date <= $2::date
          GROUP BY ec.category_id)
       SELECT a.id,
              COALESCE(b.d, 0) + COALESCE(bc.amt, 0) + COALESCE(rp.amt, 0) AS debit,
              COALESCE(b.c, 0) + COALESCE(rv.amt, 0) AS credit
         FROM accounts a
         LEFT JOIN base b ON b.account_id = a.id LEFT JOIN revenue rv ON rv.account_id = a.id
         LEFT JOIN bill_cost bc ON bc.account_id = a.id LEFT JOIN repaid rp ON rp.account_id = a.id
        ORDER BY a.code`;
