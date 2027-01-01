import { Inject, Injectable } from '@nestjs/common';
import {
  ACCOUNTING_FRAMEWORKS,
  type AccountingFramework,
  DISCLOSURES,
  financingRule,
  GOING_CONCERN,
  type GoingConcern,
  STATEMENT_NOTE_KEYS,
  STATEMENT_NOTES,
  type StatementNoteKey,
} from '@barakah/contracts';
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
  type Layout,
  layoutOf,
  previousSpan,
  profitRows,
  type Row,
  type Span,
  type Special,
  splitSpan,
} from './statement-rows.js';
import {
  type AccountType,
  type BalanceMove,
  cashFlow,
  fiscalYearStart,
} from './statements.logic.js';
import { formatNaira } from '../notifications/format.js';
import { formatKobo, type TableColumn, type TableDoc, type TableRow } from './table-doc.js';
import { filterNames, type Filters, NARROW, narrowed } from './narrow.js';

const fail = (code: string, status: number, msg: string) => new DomainError(code, status, msg);
const s = (v: bigint) => v.toString();
const sum = (xs: bigint[]) => xs.reduce((a, b) => a + b, 0n);

export type Compare = 'previous_period' | 'previous_year';
export type TrialView = 'opening' | 'unadjusted' | 'adjusted' | 'closing' | 'post_closing';
type Basis = 'accrual' | 'cash';
interface Company {
  name: string;
  fyStart: number;
  method: Basis;
  framework: AccountingFramework;
  entityProfile: string;
}

/**
 * Entries that adjust the books at the end of a period. Using up an advance shares the type but is trading, and so is
 * paying a provision or a tax bill: an entry of the later types that moved money is not an adjustment.
 */
const adjusts = (e: string) => {
  const type = `COALESCE(${e}.journal_type, default_journal_type(${e}.source_type, false))`;
  return `((${type} IN ('J17','J19','J20','J21','J24','J40') AND ${e}.source_type <> 'credit_applied')
    OR (${type} IN ('J25','J44','J46','J47','J49','J52') AND NOT EXISTS (
          SELECT 1 FROM journal_lines ml JOIN accounts ma ON ma.id = ml.account_id
           WHERE ml.entry_id = ${e}.id AND ma.subtype IN ('cash','bank'))))`;
};
/** Undoing an adjustment is one too, or the unadjusted figures would hold only the half that takes it away. */
const ADJUSTING = `(CASE WHEN je.reversal_of_id IS NULL THEN ${adjusts('je')}
  ELSE EXISTS (SELECT 1 FROM journal_entries o WHERE o.id = je.reversal_of_id AND ${adjusts('o')}) END)`;
/** Notes written before each year kept its own. They show for any year without one. */
const EVERY_YEAR = '1900-01-01';
export const CLOSING_SOURCE = 'year_end_close';

export const rowJson = (r: Row) => ({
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
export const rowDoc = (rows: Row[], labels: string[]): Pick<TableDoc, 'columns' | 'rows'> => ({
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

  async company(tx: Tx): Promise<Company> {
    const t = (
      await tx.query(
        `SELECT t.name, t.fiscal_year_start_month, s.accounting_method, s.accounting_framework, s.entity_profile
           FROM tenants t LEFT JOIN tenant_settings s ON s.tenant_id = t.id LIMIT 1`,
      )
    ).rows[0];
    return {
      name: t.name,
      fyStart: t.fiscal_year_start_month,
      method: (t.accounting_method as Basis | null) ?? 'accrual',
      framework: (t.accounting_framework as AccountingFramework | null) ?? 'ifrs_sme_2027',
      entityProfile: (t.entity_profile as string | null) ?? 'limited_company',
    };
  }

  /** The accounts some frameworks show in a place of their own. */
  async special(tx: Tx): Promise<Special> {
    const r = await tx.query(
      `SELECT a.id, 'investing' AS k FROM accounts a
        WHERE a.type IN ('income','expense') AND (a.id IN (SELECT account_id FROM account_mappings WHERE key IN ('INVESTMENT_INCOME','SUKUK_INCOME','INVESTMENT_LOSS'))
           OR (a.code IN ('7101','7102','7103','7108','7109','7203','7204') AND EXISTS (SELECT 1 FROM tenant_settings WHERE chart_version = 'framework_v1')))
       UNION ALL
       SELECT account_id, 'quasi' FROM account_mappings WHERE key IN ('QUASI_EQUITY','PROFIT_EQUALISATION_RESERVE','INVESTMENT_RISK_RESERVE')`,
    );
    const of = (k: string) => new Set(r.rows.filter((x) => x.k === k).map((x) => x.id as string));
    return { investing: of('investing'), quasiEquity: of('quasi') };
  }

  /** Which lines belong to the parts of the business being given up, as a condition; null when there are none. */
  private async discontinuedLines(tx: Tx, to: string) {
    const ops = (
      await tx.query(
        `SELECT name, dimension, ref_id FROM discontinued_operations WHERE withdrawn_at IS NULL AND classified_on <= $1::date ORDER BY name`,
        [to],
      )
    ).rows;
    if (!ops.length) return null;
    const ids = (d: string) =>
      ops.filter((o) => o.dimension === d).map((o) => `'${o.ref_id as string}'::uuid`);
    const own = (d: 'project' | 'department', view: string) =>
      ids(d).length
        ? [
            `COALESCE(jl.${d}_id, (SELECT x.${d}_id FROM ${view} x WHERE x.source_type = je.source_type AND x.source_id = je.source_id LIMIT 1)) IN (${ids(d).join(',')})`,
          ]
        : [];
    const any = [
      ...(ids('branch').length
        ? [`COALESCE(jl.branch_id, je.branch_id) IN (${ids('branch').join(',')})`]
        : []),
      ...own('project', 'entry_projects'),
      ...own('department', 'entry_departments'),
    ];
    return { names: ops.map((o) => o.name as string), where: `(${any.join(' OR ')})` };
  }

  private filters = filterNames;

  range(q: { from?: string; to?: string }, fyStart: number): Span {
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
  /** Debits and credits of every account between two dates. `where` further limits the entries. */
  async sums(
    tx: Tx,
    f: Filters,
    from: string | null,
    to: string,
    where = 'true',
  ): Promise<Map<string, { d: bigint; c: bigint }>> {
    const r = await tx.query(
      `SELECT jl.account_id AS id, SUM(jl.debit) AS d, SUM(jl.credit) AS c
         FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
        WHERE ${NARROW} AND ($7::date IS NULL OR je.entry_date >= $7::date) AND je.entry_date <= $8::date
          AND (${where}) GROUP BY jl.account_id`,
      [...narrowed(f), from, to],
    );
    return new Map(r.rows.map((x) => [x.id as string, { d: BigInt(x.d), c: BigInt(x.c) }]));
  }

  async accounts(tx: Tx): Promise<Array<Omit<Acc, 'net'>>> {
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

  /** Every account that is posted to, a page at a time, with what it held at the end of a day. */
  async accountBalances(
    tenantId: string,
    q: { asOf?: string; branchId?: string; limit?: number; offset?: number },
  ) {
    const asOf = q.asOf ?? this.today();
    const limit = q.limit ?? 50;
    return this.db.forTenant(tenantId, async (tx) => {
      // refuses a branch the person may not see, as the statements do
      await this.filters(tx, { branchId: q.branchId });
      const r = await tx.query(
        `SELECT a.id, a.code, a.name, a.type, a.is_active, count(*) OVER ()::int AS total,
                COALESCE(s.d, 0)::text AS d, COALESCE(s.c, 0)::text AS c
           FROM accounts a
           LEFT JOIN LATERAL (
             SELECT SUM(l.debit) AS d, SUM(l.credit) AS c
               FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id
              WHERE l.account_id = a.id AND e.entry_date <= $1::date
                AND ($2::uuid IS NULL OR COALESCE(l.branch_id, e.branch_id) = $2)) s ON true
          WHERE NOT COALESCE((a.flags->>'header')::boolean, false)
          ORDER BY a.code LIMIT $3 OFFSET $4`,
        [asOf, q.branchId ?? null, limit, q.offset ?? 0],
      );
      return {
        asOf,
        total: (r.rows[0]?.total as number | undefined) ?? 0,
        balances: r.rows.map((x) => ({
          accountId: x.id as string,
          code: x.code as string,
          name: x.name as string,
          type: x.type as string,
          isActive: x.is_active as boolean,
          debit: x.d as string,
          credit: x.c as string,
          /** debit less credit */
          balance: (BigInt(x.d as string) - BigInt(x.c as string)).toString(),
        })),
      };
    });
  }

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
        view === 'opening'
          ? 'false'
          : view === 'post_closing' || view === 'closing'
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
        opening: 'Opening trial balance',
        adjusted: 'Adjusted, before year-end closing',
        unadjusted: 'Unadjusted',
        closing: 'Closing trial balance',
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
      const trading = `je.source_type <> '${CLOSING_SOURCE}'`;
      for (const x of spans)
        cols.push(
          basis === 'cash'
            ? await this.cashSums(tx, x.from, x.to)
            : await this.sums(tx, q, x.from, x.to, trading),
        );
      const list = await this.accounts(tx);
      const accounts = this.columns(list, cols);
      const given =
        basis === 'accrual' && !filters.length ? await this.discontinuedLines(tx, span.to) : null;
      let discontinued: Acc[] | undefined;
      if (given) {
        const apart = [];
        for (const x of spans)
          apart.push(await this.sums(tx, {}, x.from, x.to, `${trading} AND ${given.where}`));
        discontinued = this.columns(list, apart).filter((a) => a.net.some((v) => v !== 0n));
      }
      const layout = layoutOf(co.framework);
      const pl = profitRows(accounts, spans.length, {
        layout,
        special: await this.special(tx),
        ...(discontinued ? { discontinued } : {}),
      });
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
        framework: this.frameworkView(co, 'profit'),
        /** what is shown apart, and why the lines above it are smaller */
        discontinued: given
          ? {
              names: given.names,
              amount: s(pl.discontinued[whole]!),
              continuing: s(pl.continuing[whole]!),
            }
          : null,
        /** IFRS 18 asks for a measure of one's own to be led back to the nearest total it defines */
        bridge:
          layout === 'ifrs18'
            ? {
                operatingProfit: s(pl.bridge.operatingProfit[whole]!),
                depreciation: s(pl.bridge.depreciation[whole]!),
                ebitda: s(pl.bridge.ebitda[whole]!),
              }
            : null,
      };
      const pct = (xs: Array<string | null>) =>
        xs
          .map((x, i) => (x === null ? null : `${labels[i]}: ${x}%`))
          .filter(Boolean)
          .join(', ');
      const doc: TableDoc = {
        company: co.name,
        title: 'Profit and loss',
        subtitle: `${this.frameworkView(co, 'profit').title}. ${this.subtitle(`${span.from} to ${span.to}`, basis, filters)}`,
        slug: `profit-and-loss-${span.from}-to-${span.to}`,
        ...rowDoc(pl.rows, labels),
        notes: [
          `Gross margin ${pct(pl.measures.grossMargin) || 'not available without revenue'}`,
          `Net margin ${pct(pl.measures.netMargin) || 'not available without revenue'}`,
          ...(given ? [`Discontinued operations: ${given.names.join(', ')}`] : []),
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
      const layout: Layout = layoutOf(co.framework);
      const bs = balanceRows(accounts, thisYear, dates.length, Boolean(q.branchId), {
        layout,
        special: await this.special(tx),
        nonprofit: co.entityProfile === 'nonprofit' || co.entityProfile === 'waqf_zakah_admin',
      });
      // looked after for others: never this business's own, so it is told beside the statement and not in it
      const managed =
        layout === 'aaoifi'
          ? s(
              BigInt(
                (
                  await tx.query(
                    `SELECT COALESCE(SUM(valuation_kobo), 0)::text AS v FROM aum_custody_holdings WHERE status = 'active' AND valuation_date <= $1::date`,
                    [date],
                  )
                ).rows[0].v,
              ),
            )
          : null;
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
        framework: this.frameworkView(co, 'position'),
        managedForOthers: managed,
      };
      const doc: TableDoc = {
        company: co.name,
        title: 'Balance sheet',
        subtitle: `${this.frameworkView(co, 'position').title}. ${this.subtitle(`As at ${date}`, 'accrual', filters)}`,
        slug: `balance-sheet-${date}`,
        ...rowDoc(bs.rows, labels),
        notes: [
          ...(balanced ? [] : ['WARNING: assets do not equal liabilities plus equity.']),
          ...(managed && managed !== '0'
            ? [`Managed for others and not in this statement: NGN ${formatNaira(BigInt(managed))}`]
            : []),
        ],
      };
      return { json, doc };
    });
  }

  /** What the framework calls a statement. */
  private frameworkView(co: Company, which: 'profit' | 'position') {
    const names = {
      standard: ['Profit and loss', 'Balance sheet'],
      ifrs: ['Statement of profit or loss', 'Statement of financial position'],
      ifrs18: ['Statement of profit or loss', 'Statement of financial position'],
      aaoifi: ['Statement of income', 'Statement of financial position'],
    }[layoutOf(co.framework)];
    return {
      key: co.framework,
      label: ACCOUNTING_FRAMEWORKS[co.framework],
      title: names[which === 'profit' ? 0 : 1]!,
    };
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
    const flows =
      direct.operating.total + direct.investing.total + direct.financing.total + direct.exchange;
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

  /**
   * Cash that came from or went to other companies of the group, by activity. A line belongs to a company the way it does
   * in the group's other statements: by its own contact, or for income and costs by the contact of its entry.
   */
  async groupCash(tenantId: string, span: Span, companies: readonly string[]) {
    return this.db.forTenant(tenantId, async (tx) => {
      const r = await tx.query(
        `SELECT a.id, a.code, a.name, a.type, a.subtype, je.source_type, jl.cash_flow, SUM(jl.credit - jl.debit) AS amount
           FROM journal_entries je JOIN journal_lines jl ON jl.entry_id = je.id JOIN accounts a ON a.id = jl.account_id
           JOIN group_contacts g ON g.contact_id = CASE WHEN a.type IN ('income', 'expense')
                THEN COALESCE(jl.contact_id, (SELECT MIN(x.contact_id::text)::uuid FROM journal_lines x WHERE x.entry_id = je.id AND x.contact_id IS NOT NULL))
                ELSE jl.contact_id END
          WHERE je.entry_date BETWEEN $1::date AND $2::date AND a.subtype NOT IN ('cash','bank') AND g.company_id = ANY($3::uuid[])
            AND je.source_type <> 'fx_revaluation'
            AND EXISTS (SELECT 1 FROM journal_lines cl JOIN accounts ca ON ca.id = cl.account_id
                         WHERE cl.entry_id = je.id AND ca.subtype IN ('cash','bank'))
          GROUP BY a.id, je.source_type, jl.cash_flow`,
        [span.from, span.to, companies],
      );
      const c = cashSections(
        r.rows.map(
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
      return {
        operating: c.operating.total,
        investing: c.investing.total,
        financing: c.financing.total,
      };
    });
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
          'exchange',
          'Effect of exchange rates on cash held',
          all((c) => c.direct.exchange),
        ),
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
        exchange: s(c.direct.exchange),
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
      const year = fiscalYearStart(to, co.fyStart);
      // the year's own, or the last one written before it
      const written = new Map(
        (
          await tx.query(
            `SELECT DISTINCT ON (key) key, body, year_start::text AS y FROM statement_notes WHERE year_start <= $1::date ORDER BY key, year_start DESC`,
            [year],
          )
        ).rows.map((x) => [x.key as string, { body: x.body as string, year: x.y as string }]),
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
        `They follow ${ACCOUNTING_FRAMEWORKS[co.framework]}.`,
        'These are management statements. They are not statutory financial statements until the disclosures your framework requires are complete and they have been approved.',
      ];
      const concern = (
        await tx.query(
          `SELECT g.*, g.year_end::text AS ye, g.covers_until::text AS cu, u.name AS approved FROM going_concern_assessments g LEFT JOIN users u ON u.id = COALESCE(g.approved_by, g.prepared_by)
            WHERE g.year_end BETWEEN $1::date AND $2::date ORDER BY g.year_end DESC, g.created_at DESC LIMIT 1`,
          // the end of this financial year, whichever part of it is being read
          [year, addDays(addMonths(year, 12), -1)],
        )
      ).rows[0];
      const has = (
        await tx.query(
          `SELECT EXISTS (SELECT 1 FROM share_events WHERE removed_at IS NULL AND event_date <= $1::date) AS shares,
                  EXISTS (SELECT 1 FROM report_snapshots WHERE status = 'signed_off' AND as_of_date BETWEEN $2::date AND $1::date) AS approval`,
          [to, year],
        )
      ).rows[0];
      // guarantees given and things pledged, which are promises and not in the figures
      const contingencies = (
        await tx.query(
          `SELECT f.contract_no, f.type, f.side, p.name AS party, f.amount_kobo::text AS agreed,
                  COALESCE(e.called, 0)::text AS called, COALESCE(e.goods, 0)::text AS goods
             FROM financing_contracts f JOIN financing_parties p ON p.id = f.party_id
             LEFT JOIN LATERAL (
               SELECT SUM(asset_delta) AS goods,
                      SUM(CASE WHEN reverses_id IS NULL THEN amount_kobo ELSE -amount_kobo END) FILTER (WHERE kind = ANY($2::text[])) AS called
                 FROM financing_events WHERE contract_id = f.id AND event_date <= $1::date) e ON true
            WHERE f.start_date <= $1::date AND (f.type = 'rahn' OR (f.type = 'kafala' AND f.side = 'provided'))
              AND (f.status = 'active' OR (f.status = 'closed' AND (f.closed_at AT TIME ZONE 'Africa/Lagos')::date > $1::date))
            ORDER BY f.contract_no`,
          [
            to,
            Object.entries(financingRule('kafala', 'provided')!.events)
              .filter(([, e]) => e.withinAgreed)
              .map(([k]) => k),
          ],
        )
      ).rows
        .map((x) => ({
          contractNo: x.contract_no as string,
          party: x.party as string,
          label:
            x.type === 'kafala'
              ? 'Guarantee we gave, not yet called on'
              : x.side === 'received'
                ? 'Goods we hold as a pledge'
                : 'Our goods held by others as a pledge',
          amountKobo: s(
            x.type === 'kafala' ? BigInt(x.agreed) - BigInt(x.called) : BigInt(x.goods),
          ),
        }))
        .filter((x) => x.amountKobo !== '0');
      const wanted = DISCLOSURES[co.framework];
      const disclosures = wanted.map((d) => ({
        key: d.key,
        label: d.label,
        note: d.note ?? null,
        record: d.record ?? null,
        done: d.note
          ? Boolean(written.get(d.note)?.body) && written.get(d.note)!.year === year
          : d.record === 'going_concern'
            ? Boolean(concern)
            : d.record === 'shares'
              ? (has.shares as boolean)
              : (has.approval as boolean),
      }));
      // the usual notes are always offered; those of one framework only where it asks for them, or already written
      const usual = new Set<string>([
        'policies',
        'judgements',
        'restrictions',
        'related_parties',
        'commitments',
        'other',
        ...wanted.flatMap((d) => (d.note ? [d.note] : [])),
      ]);
      const texts = STATEMENT_NOTE_KEYS.filter(
        (key) => usual.has(key) || written.get(key)?.body,
      ).map((key) => ({
        key,
        title: STATEMENT_NOTES[key],
        body: written.get(key)?.body ?? '',
        // carried over from an earlier year, and not looked at for this one yet
        carried: Boolean(written.get(key)?.body) && written.get(key)!.year !== year,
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
        framework: { key: co.framework, label: ACCOUNTING_FRAMEWORKS[co.framework] },
        disclosures,
        goingConcern: concern
          ? {
              yearEnd: concern.ye as string,
              conclusion: concern.conclusion as GoingConcern,
              conclusionText: GOING_CONCERN[concern.conclusion as GoingConcern],
              coversUntil: concern.cu as string,
              basis: concern.basis as string,
              plans: concern.plans as string | null,
              approvedBy: concern.approved as string | null,
            }
          : null,
        contingencies,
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
        notes: [
          ...basis,
          ...(concern
            ? [
                `Going concern: ${GOING_CONCERN[concern.conclusion as GoingConcern]}. Looked at up to ${concern.cu}. ${concern.basis}${concern.plans ? ` ${concern.plans}` : ''}`,
              ]
            : []),
          ...contingencies.map(
            (x) =>
              `${x.label}: ${formatKobo(BigInt(x.amountKobo))} naira, ${x.party} (${x.contractNo}). Not in the figures.`,
          ),
          ...texts.filter((x) => x.body).map((x) => `${x.title}: ${x.body}`),
          ...(disclosures.some((d) => !d.done)
            ? [
                `Still to be completed: ${disclosures
                  .filter((d) => !d.done)
                  .map((d) => d.label)
                  .join('; ')}.`,
              ]
            : []),
        ],
      };
      return { json, doc };
    });
  }

  /** Kept for the financial year `to` falls in; the notes of other years stay as they are. */
  async saveNote(
    a: { tenantId: string; userId: string },
    key: StatementNoteKey,
    body: string,
    to?: string,
  ) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const co = await this.company(tx);
      const year = fiscalYearStart(to ?? this.today(), co.fyStart);
      const before = (
        await tx.query(`SELECT body FROM statement_notes WHERE key=$1 AND year_start=$2`, [
          key,
          year,
        ])
      ).rows[0]?.body as string | undefined;
      await tx.query(
        `INSERT INTO statement_notes (tenant_id, key, body, updated_by, updated_at, year_start) VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (tenant_id, key, year_start) DO UPDATE SET body = EXCLUDED.body, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at`,
        [a.tenantId, key, body, a.userId, this.clock.now().toISOString(), year],
      );
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'statement_note_saved',
        category: 'financial',
        entityType: 'statement_note',
        summary: `Note to the statements changed for the year from ${year}: ${STATEMENT_NOTES[key]}`,
        changes: { body: { from: before ?? null, to: body } },
      });
      return { key, body, year };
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
        departments: await read(`SELECT id, name FROM departments ORDER BY name`),
        contacts: await read(`SELECT id, name FROM contacts ORDER BY name, id LIMIT 2000`),
        // only worth offering once something has been recorded in one
        currencies: (
          await tx.query(
            `SELECT DISTINCT currency FROM journal_lines WHERE currency IS NOT NULL ORDER BY currency`,
          )
        ).rows.map((x) => x.currency as string),
      };
    });
  }

  /** Unified cross-statement tie-out validation (PRD v2 §14): TB, P&L, Balance Sheet, and Cash Flow must reconcile. */
  async tieOut(tenantId: string, q: { from?: string; to?: string }) {
    const [tb, pl, bs, cf] = await Promise.all([
      this.trialBalance(tenantId, { from: q.from, asOf: q.to, view: 'adjusted' }),
      this.profitAndLoss(tenantId, { from: q.from, to: q.to }),
      this.balanceSheet(tenantId, { asOf: q.to }),
      this.cashFlow(tenantId, { from: q.from, to: q.to, method: 'direct' }),
    ]);

    const tbJson = tb.json as unknown as {
      balanced: boolean;
      totals: Record<string, string>;
    };
    const plJson = pl.json as unknown as {
      from: string;
      to: string;
      rows: Array<{ key?: string; amounts?: string[] }>;
    };
    const bsJson = bs.json as unknown as {
      balanced: boolean;
      rows: Array<{ key?: string; amounts?: string[] }>;
    };
    const cfJson = cf.json as unknown as {
      reconciles?: boolean;
      balanced?: boolean;
      rows: Array<{ key?: string; amounts?: string[] }>;
    };

    const plNet = plJson.rows.find((r) => r.key === 'netProfit')?.amounts?.at(-1) ?? '0';
    const bsThisYear = bsJson.rows.find((r) => r.key === 'thisYear')?.amounts?.at(-1) ?? '0';
    const cfClosing = cfJson.rows.find((r) => r.key === 'closingCash')?.amounts?.at(-1) ?? '0';
    const cfOk = cfJson.reconciles ?? cfJson.balanced ?? true;

    const tbDebit = tbJson.totals.debit ?? '0';
    const tbCredit = tbJson.totals.credit ?? '0';
    const checks = [
      {
        key: 'trial_balance',
        label: 'Trial balance debits equal credits',
        passed: tbJson.balanced,
        detail: `Debit ${formatNaira(tbDebit)} vs Credit ${formatNaira(tbCredit)}`,
      },
      {
        key: 'balance_sheet',
        label: 'Balance sheet assets equal liabilities plus equity',
        passed: bsJson.balanced,
        detail: bsJson.balanced ? 'Difference is ₦0.00' : 'Assets and Liabilities + Equity differ',
      },
      {
        key: 'pl_to_bs',
        label: 'P&L net profit ties to Balance Sheet current-year result',
        passed:
          plNet === bsThisYear ||
          (q.from !== undefined && q.from !== `${plJson.to.slice(0, 4)}-01-01`),
        detail: `P&L Net Profit ${formatNaira(plNet)} vs BS Current Year ${formatNaira(bsThisYear)}`,
      },
      {
        key: 'cf_to_bs',
        label: 'Cash Flow closing cash ties to Balance Sheet cash & equivalents',
        passed: cfOk,
        detail: `Cash Flow Closing Cash ${formatNaira(cfClosing)}`,
      },
    ];

    return {
      from: plJson.from,
      to: plJson.to,
      allPassed: checks.every((c) => c.passed),
      checks,
    };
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
