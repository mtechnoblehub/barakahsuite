import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  type discontinuedSchema,
  dilute,
  GOING_CONCERN,
  type GoingConcern,
  type goingConcernSchema,
  perShare,
  type potentialSharesSchema,
  SEGMENT_DIMENSIONS,
  type SegmentDimension,
  type ShareChange,
  SHARE_EVENTS,
  type ShareEventKind,
  type shareEventSchema,
  weightedShares,
} from '@barakah/contracts';
import type { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { Clock } from '../common/clock.js';
import { DbService, type Tx } from '../db/db.service.js';
import { type Acc, addDays, addMonths, profitRows } from '../reports/statement-rows.js';
import { CLOSING_SOURCE, StatementsService } from '../reports/statements.service.js';
import type { TableDoc } from '../reports/table-doc.js';
import { PostingRequestsService } from './posting-requests.service.js';
import { fail, lagosDate } from './shared.js';

interface Actor {
  tenantId: string;
  userId: string;
  branchScope?: 'all' | string[] | null;
}
type Concern = z.infer<typeof goingConcernSchema>;
type Discontinued = z.infer<typeof discontinuedSchema>;
const TABLE: Record<SegmentDimension, string> = {
  branch: 'branches',
  department: 'departments',
  project: 'projects',
};
const days = (from: string, to: string) =>
  Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000) + 1;

/** What the statements rest on besides the ledger: judgements, parts being given up, shares, and results by segment. */
@Injectable()
export class ReportingRecordsService {
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(StatementsService) private readonly statements: StatementsService,
    @Inject(PostingRequestsService) private readonly requests: PostingRequestsService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(Clock) private readonly clock: Clock,
  ) {
    this.requests.handle(
      'going_concern',
      (tx, a, p: { input: Concern; indicators: unknown; by: string }) =>
        this.saveConcern(tx, a, p.input, p.indicators, p.by),
    );
    this.requests.handle(
      'discontinued_operation',
      (tx, a, p: { input: Discontinued; by: string }) =>
        this.saveDiscontinued(tx, a, p.input, p.by),
    );
  }
  private today = () => lagosDate(this.clock.now());
  private log(tx: Tx, action: string, type: string, id: string, summary: string) {
    return this.audit.record(tx, {
      module: 'accounting',
      action,
      category: 'financial',
      entityType: type,
      entityId: id,
      summary,
    });
  }
  /** These figures are for the whole business. */
  private assertWhole(a: Actor) {
    if (Array.isArray(a.branchScope) && a.branchScope.length)
      throw fail('BRANCH_LIMITED', 403, 'Only someone who sees every branch can open this');
  }

  // ------------------------------------------------------------------ going concern

  /** Signs in the books that the business may not be able to carry on. They warn; a person concludes. */
  async indicators(a: Actor, yearEnd: string) {
    this.assertWhole(a);
    const today = this.today();
    const to = yearEnd > today ? today : yearEnd;
    const pl = (
      await this.statements.profitAndLoss(a.tenantId, {
        to,
        basis: 'accrual',
        compare: 'previous_year',
      })
    ).json;
    const bs = (await this.statements.balanceSheet(a.tenantId, { asOf: to })).json;
    const cash = (await this.statements.cashFlow(a.tenantId, { to })).json;
    const figure = (rows: Array<{ key?: string; amounts?: string[] }>, key: string, col = 0) =>
      BigInt(rows.find((r) => r.key === key)?.amounts?.[col] ?? '0');
    const profit = figure(pl.rows, 'netProfit');
    const before = figure(pl.rows, 'netProfit', 1);
    const current = figure(bs.rows, 'currentAssets') - figure(bs.rows, 'currentLiabilities');
    const equity = figure(bs.rows, 'equity');
    const operating = figure(cash.rows, 'operating');
    const late = await this.db.forTenant(a.tenantId, async (tx) =>
      BigInt(
        (
          await tx.query(
            `SELECT COALESCE(SUM(b.total - COALESCE((SELECT SUM(x.amount) FROM payables_allocations x WHERE x.bill_id = b.id), 0)), 0)::text AS v
               FROM bills b WHERE b.status = 'posted' AND b.due_date < $1::date - 30`,
            [to],
          )
        ).rows[0].v,
      ),
    );
    const sign = (key: string, label: string, amount: bigint, warns: boolean) => ({
      key,
      label,
      amountKobo: amount.toString(),
      warns,
    });
    return {
      asOf: to,
      indicators: [
        sign('profit', 'Profit for the year so far', profit, profit < 0n),
        sign('profit_before', 'Profit for the same time last year', before, before < 0n),
        sign('operating_cash', 'Cash from operating activities', operating, operating < 0n),
        sign('working_capital', 'Current assets less current liabilities', current, current < 0n),
        sign('equity', 'Assets less liabilities', equity, equity < 0n),
        sign('late_bills', 'Bills more than 30 days late', late, late > 0n),
      ],
    };
  }

  concerns(a: Actor) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const r = await tx.query(
        `SELECT g.*, g.year_end::text AS ye, g.covers_until::text AS cu, p.name AS prepared, q.name AS approved
           FROM going_concern_assessments g LEFT JOIN users p ON p.id = g.prepared_by LEFT JOIN users q ON q.id = g.approved_by
          ORDER BY g.year_end DESC, g.created_at DESC LIMIT 50`,
      );
      return {
        assessments: r.rows.map((g) => ({
          id: g.id as string,
          yearEnd: g.ye as string,
          conclusion: g.conclusion as GoingConcern,
          conclusionText: GOING_CONCERN[g.conclusion as GoingConcern],
          coversUntil: g.cu as string,
          basis: g.basis as string,
          plans: g.plans as string | null,
          indicators: g.indicators as Awaited<ReturnType<typeof this.indicators>>,
          preparedBy: g.prepared as string | null,
          approvedBy: g.approved as string | null,
        })),
      };
    });
  }

  async assess(a: Actor, i: Concern) {
    if (i.coversUntil < addMonths(i.yearEnd, 12))
      throw fail('TOO_SHORT', 422, 'Look at least 12 months past the year end');
    const indicators = await this.indicators(a, i.yearEnd);
    return this.requests.submit(
      a,
      'going_concern',
      { input: i, indicators, by: a.userId },
      { title: `${i.yearEnd}: ${GOING_CONCERN[i.conclusion]}`, amount: 0n },
    );
  }

  private async saveConcern(tx: Tx, a: Actor, i: Concern, indicators: unknown, by: string) {
    const id = randomUUID();
    await tx.query(
      `INSERT INTO going_concern_assessments (id, tenant_id, year_end, conclusion, covers_until, basis, plans, indicators, prepared_by, approved_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [
        id,
        a.tenantId,
        i.yearEnd,
        i.conclusion,
        i.coversUntil,
        i.basis,
        i.plans ?? null,
        JSON.stringify(indicators),
        by,
        a.userId,
      ],
    );
    await this.log(
      tx,
      'going_concern_assessed',
      'going_concern_assessment',
      id,
      `Year to ${i.yearEnd}: ${GOING_CONCERN[i.conclusion]}`,
    );
    return { id };
  }

  // ------------------------------------------------------------------ parts being given up

  discontinued(a: Actor) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const r = await tx.query(
        `SELECT d.*, d.classified_on::text AS co, d.ended_on::text AS eo,
                COALESCE(b.name, p.name, j.name) AS part
           FROM discontinued_operations d
           LEFT JOIN branches b ON d.dimension = 'branch' AND b.id = d.ref_id
           LEFT JOIN departments p ON d.dimension = 'department' AND p.id = d.ref_id
           LEFT JOIN projects j ON d.dimension = 'project' AND j.id = d.ref_id
          ORDER BY d.withdrawn_at IS NOT NULL, d.classified_on DESC`,
      );
      return {
        operations: r.rows.map((d) => ({
          id: d.id as string,
          name: d.name as string,
          dimension: d.dimension as SegmentDimension,
          part: d.part as string | null,
          classifiedOn: d.co as string,
          reason: d.reason as string,
          endedOn: d.eo as string | null,
          withdrawn: d.withdrawn_at !== null,
        })),
      };
    });
  }

  private async partName(tx: Tx, dimension: SegmentDimension, id: string) {
    const r = (await tx.query(`SELECT name FROM ${TABLE[dimension]} WHERE id=$1`, [id])).rows[0];
    if (!r) throw fail('PART_NOT_FOUND', 404, `${SEGMENT_DIMENSIONS[dimension]} not found`);
    return r.name as string;
  }

  async discontinue(a: Actor, i: Discontinued) {
    if (i.classifiedOn > this.today())
      throw fail('DATE_IN_FUTURE', 422, 'Choose today or an earlier date');
    const part = await this.db.forTenant(a.tenantId, async (tx) => {
      const name = await this.partName(tx, i.dimension, i.refId);
      await this.assertNotGiven(tx, i);
      return name;
    });
    return this.requests.submit(
      a,
      'discontinued_operation',
      { input: i, by: a.userId },
      { title: `${i.name} (${part}), from ${i.classifiedOn}`, amount: 0n },
    );
  }
  private async assertNotGiven(tx: Tx, i: Discontinued) {
    const r = await tx.query(
      `SELECT 1 FROM discontinued_operations WHERE dimension=$1 AND ref_id=$2 AND withdrawn_at IS NULL`,
      [i.dimension, i.refId],
    );
    if (r.rowCount) throw fail('ALREADY_DISCONTINUED', 409, 'That part is already shown apart');
  }

  private async saveDiscontinued(tx: Tx, a: Actor, i: Discontinued, by: string) {
    await this.partName(tx, i.dimension, i.refId);
    await this.assertNotGiven(tx, i);
    const id = randomUUID();
    await tx.query(
      `INSERT INTO discontinued_operations (id, tenant_id, name, dimension, ref_id, classified_on, reason, created_by, approved_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [id, a.tenantId, i.name, i.dimension, i.refId, i.classifiedOn, i.reason, by, a.userId],
    );
    await this.log(
      tx,
      'operation_discontinued',
      'discontinued_operation',
      id,
      `${i.name} is shown as discontinued from ${i.classifiedOn}`,
    );
    return { id };
  }

  async endDiscontinued(a: Actor, id: string, endedOn: string) {
    if (endedOn > this.today())
      throw fail('DATE_IN_FUTURE', 422, 'Choose today or an earlier date');
    await this.db.forTenant(a.tenantId, async (tx) => {
      const r = await tx.query(
        `UPDATE discontinued_operations SET ended_on=$2 WHERE id=$1 AND withdrawn_at IS NULL AND classified_on <= $2::date RETURNING name`,
        [id, endedOn],
      );
      if (!r.rowCount)
        throw fail('NOT_FOUND', 404, 'Not found, or that date is before it was classified');
      await this.log(
        tx,
        'discontinued_operation_ended',
        'discontinued_operation',
        id,
        `${r.rows[0].name} ended on ${endedOn}`,
      );
    });
    return this.discontinued(a);
  }
  /** The business keeps it after all, so its lines go back where they were. */
  async withdraw(a: Actor, id: string, reason: string) {
    await this.db.forTenant(a.tenantId, async (tx) => {
      const r = await tx.query(
        `UPDATE discontinued_operations SET withdrawn_at=$2 WHERE id=$1 AND withdrawn_at IS NULL AND ended_on IS NULL RETURNING name`,
        [id, this.clock.now().toISOString()],
      );
      if (!r.rowCount) throw fail('NOT_OPEN', 409, 'Only one that has not ended can be taken back');
      await this.log(
        tx,
        'discontinued_operation_withdrawn',
        'discontinued_operation',
        id,
        `${r.rows[0].name} is kept after all: ${reason}`,
      );
    });
    return this.discontinued(a);
  }

  // ------------------------------------------------------------------ shares

  private async shareData(tx: Tx) {
    const events = (
      await tx.query(
        `SELECT *, event_date::text AS d FROM share_events WHERE removed_at IS NULL ORDER BY event_date, created_at`,
      )
    ).rows.map((e) => ({
      id: e.id as string,
      kind: e.kind as ShareEventKind,
      date: e.d as string,
      note: e.note as string | null,
      ...(e.shares === null ? {} : { shares: BigInt(e.shares) }),
      ...(e.ratio_new === null
        ? {}
        : { ratioNew: e.ratio_new as number, ratioOld: e.ratio_old as number }),
    }));
    const potential = (
      await tx.query(
        `SELECT *, from_date::text AS f, to_date::text AS t FROM potential_shares WHERE removed_at IS NULL ORDER BY from_date, name`,
      )
    ).rows.map((p) => ({
      id: p.id as string,
      name: p.name as string,
      extraShares: BigInt(p.extra_shares),
      yearlyEarnings: BigInt(p.yearly_earnings_kobo),
      from: p.f as string,
      to: p.t as string | null,
    }));
    return { events, potential };
  }

  /** Shares out can never have been below nothing, on any day. */
  private assertPossible(events: ShareChange[]) {
    for (const e of events)
      if (weightedShares(events, e.date, e.date).atEnd < 0n)
        throw fail('TOO_MANY_BOUGHT_BACK', 422, `More shares than there were on ${e.date}`);
  }

  async addShareEvent(a: Actor, i: z.infer<typeof shareEventSchema>) {
    if (i.date > this.today()) throw fail('DATE_IN_FUTURE', 422, 'Choose today or an earlier date');
    await this.db.forTenant(a.tenantId, async (tx) => {
      const id = randomUUID();
      await tx.query(
        `INSERT INTO share_events (id, tenant_id, kind, event_date, shares, ratio_new, ratio_old, note, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          id,
          a.tenantId,
          i.kind,
          i.date,
          i.shares ?? null,
          i.ratioNew ?? null,
          i.ratioOld ?? null,
          i.note ?? null,
          a.userId,
        ],
      );
      this.assertPossible((await this.shareData(tx)).events);
      await this.log(
        tx,
        'share_event_added',
        'share_event',
        id,
        `${SHARE_EVENTS[i.kind]} on ${i.date}: ${i.shares ?? `${i.ratioNew} for ${i.ratioOld}`}`,
      );
    });
    return this.earningsPerShare(a, {});
  }
  async addPotential(a: Actor, i: z.infer<typeof potentialSharesSchema>) {
    await this.db.forTenant(a.tenantId, async (tx) => {
      const id = randomUUID();
      await tx.query(
        `INSERT INTO potential_shares (id, tenant_id, name, extra_shares, yearly_earnings_kobo, from_date, to_date, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [
          id,
          a.tenantId,
          i.name,
          i.extraShares,
          i.yearlyEarningsKobo ?? '0',
          i.from,
          i.to ?? null,
          a.userId,
        ],
      );
      await this.log(
        tx,
        'potential_shares_added',
        'potential_shares',
        id,
        `${i.name}: ${i.extraShares} shares`,
      );
    });
    return this.earningsPerShare(a, {});
  }
  async removeShares(a: Actor, kind: 'share_events' | 'potential_shares', id: string) {
    await this.db.forTenant(a.tenantId, async (tx) => {
      const r = await tx.query(
        `UPDATE ${kind} SET removed_at=$2 WHERE id=$1 AND removed_at IS NULL RETURNING id`,
        [id, this.clock.now().toISOString()],
      );
      if (!r.rowCount) throw fail('NOT_FOUND', 404, 'Not found');
      this.assertPossible((await this.shareData(tx)).events);
      await this.log(tx, 'share_record_removed', kind, id, 'A share record was removed');
    });
    return this.earningsPerShare(a, {});
  }

  /** What each ordinary share earned, and would have earned with every option and convertible taken up. */
  async earningsPerShare(a: Actor, q: { from?: string; to?: string; preferenceKobo?: string }) {
    this.assertWhole(a);
    const pl = (
      await this.statements.profitAndLoss(a.tenantId, {
        from: q.from,
        to: q.to,
        basis: 'accrual',
      })
    ).json;
    const { events, potential } = await this.db.forTenant(a.tenantId, (tx) => this.shareData(tx));
    const today = this.today();
    const w = weightedShares(events, pl.from, pl.to, today > pl.to ? today : pl.to);
    const preference = BigInt(q.preferenceKobo ?? '0');
    const net = BigInt(pl.netProfit) - preference;
    const given = pl.discontinued ? BigInt(pl.discontinued.amount) : 0n;
    const continuing = net - given;
    const span = days(pl.from, pl.to);
    const extra = potential
      .map((p) => {
        const from = p.from > pl.from ? p.from : pl.from;
        const to = p.to && p.to < pl.to ? p.to : pl.to;
        const out = from > to ? 0 : days(from, to);
        return {
          name: p.name,
          shares: (p.extraShares * BigInt(out)) / BigInt(span),
          earnings: (p.yearlyEarnings * BigInt(out)) / 365n,
        };
      })
      .filter((p) => p.shares > 0n);
    // whether a share dilutes is judged on the operations that continue, for every figure shown
    const d = dilute(continuing, w.average, extra);
    const added = d.earnings - continuing;
    const text = (v: bigint | null) => (v === null ? null : v.toString());
    return {
      from: pl.from,
      to: pl.to,
      earningsKobo: net.toString(),
      preferenceKobo: preference.toString(),
      discontinuedKobo: given.toString(),
      sharesAtEnd: w.atEnd.toString(),
      averageShares: w.average.toString(),
      dilutedShares: d.shares.toString(),
      /** hundredths of a kobo for one share; empty while there are no shares */
      basic: text(perShare(net, w.average)),
      basicContinuing: text(perShare(continuing, w.average)),
      diluted: text(perShare(net + added, d.shares)),
      dilutedContinuing: text(perShare(d.earnings, d.shares)),
      diluting: d.used,
      notDiluting: extra.map((p) => p.name).filter((n) => !d.used.includes(n)),
      events: events.map((e) => ({ ...e, shares: e.shares?.toString() ?? null })).reverse(),
      potential: potential.map((p) => ({
        ...p,
        extraShares: p.extraShares.toString(),
        yearlyEarnings: p.yearlyEarnings.toString(),
      })),
    };
  }

  // ------------------------------------------------------------------ segments

  /** Income, costs and assets of each branch, department or project, with what was given to none, up to the total. */
  async segments(a: Actor, q: { from?: string; to?: string; by: SegmentDimension }) {
    this.assertWhole(a);
    return this.db.forTenant(a.tenantId, async (tx) => {
      const co = await this.statements.company(tx);
      const span = this.statements.range(q, co.fyStart);
      const names = new Map<string, string>(
        (await tx.query(`SELECT id, name FROM ${TABLE[q.by]}`)).rows.map((x) => [
          x.id as string,
          x.name as string,
        ]),
      );
      const [part, join] =
        q.by === 'branch'
          ? ['COALESCE(jl.branch_id, je.branch_id)', '']
          : [
              `COALESCE(jl.${q.by}_id, v.ref)`,
              // a document names its department or project once, for all its lines
              `LEFT JOIN (SELECT source_type, source_id, MIN(${q.by}_id::text)::uuid AS ref FROM entry_${q.by}s GROUP BY 1, 2) v ON v.source_type = je.source_type AND v.source_id = je.source_id`,
            ];
      const read = async (from: string | null, where: string) =>
        (
          await tx.query(
            `SELECT ${part} AS part, jl.account_id, SUM(jl.debit - jl.credit) AS net
               FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id JOIN accounts acc ON acc.id = jl.account_id ${join}
              WHERE ($1::date IS NULL OR je.entry_date >= $1::date) AND je.entry_date <= $2::date AND ${where} GROUP BY 1, 2`,
            [from, span.to],
          )
        ).rows.map((x) => ({
          part: x.part as string | null,
          account: x.account_id as string,
          net: BigInt(x.net),
        }));
      const flows = await read(
        span.from,
        `acc.type IN ('income','expense') AND je.source_type <> '${CLOSING_SOURCE}'`,
      );
      const held = await read(null, `acc.type IN ('asset','liability')`);
      const ids = [...new Set([...flows, ...held].flatMap((x) => (x.part ? [x.part] : [])))].sort(
        (x, y) => ((names.get(x) ?? '') < (names.get(y) ?? '') ? -1 : 1),
      );
      const col = new Map<string | null, number>(ids.map((id, i) => [id, i]));
      col.set(null, ids.length);
      const n = ids.length + 1;
      const accounts = await this.statements.accounts(tx);
      const table = (xs: typeof flows): Acc[] => {
        const by = new Map<string, bigint[]>();
        for (const x of xs) {
          const net = by.get(x.account) ?? Array.from({ length: n }, () => 0n);
          net[col.get(x.part)!]! += x.net;
          by.set(x.account, net);
        }
        return accounts.filter((x) => by.has(x.id)).map((x) => ({ ...x, net: by.get(x.id)! }));
      };
      const pl = profitRows(table(flows), n);
      const row = (key: string) =>
        pl.rows.find((r) => r.key === key)?.amounts ?? Array.from({ length: n }, () => 0n);
      const balances = table(held);
      const sum = (type: string, sign: bigint) =>
        Array.from({ length: n }, (_, i) =>
          balances.filter((x) => x.type === type).reduce((s, x) => s + sign * x.net[i]!, 0n),
        );
      const revenue = row('netRevenue');
      const result = row('operatingProfit');
      const measures = {
        revenue,
        grossProfit: row('grossProfit'),
        depreciation: pl.bridge.depreciation,
        result,
        netProfit: pl.netProfit,
        assets: sum('asset', 1n),
        liabilities: sum('liability', -1n),
      };
      const own = (xs: bigint[]) => xs.slice(0, ids.length);
      const total = (xs: bigint[]) => xs.reduce((s, x) => s + x, 0n);
      const abs = (x: bigint) => (x < 0n ? -x : x);
      const profits = total(own(result).filter((x) => x > 0n));
      const losses = -total(own(result).filter((x) => x < 0n));
      const tenth = (x: bigint, of: bigint) => of > 0n && abs(x) * 10n >= of;
      const reportable = ids.map(
        (_, i) =>
          tenth(revenue[i]!, total(own(revenue))) ||
          tenth(result[i]!, profits > losses ? profits : losses) ||
          tenth(measures.assets[i]!, total(own(measures.assets))),
      );
      const covered = total(revenue.filter((_, i) => reportable[i]));
      const figures = (i: number) =>
        Object.fromEntries(
          Object.entries(measures).map(([k, xs]) => [k, xs[i]!.toString()]),
        ) as Record<keyof typeof measures, string>;
      const segments = ids.map((id, i) => ({
        id: id as string | null,
        name: names.get(id) ?? 'A part that no longer exists',
        /** a tenth or more of the income, the result or the assets */
        reportable: reportable[i]!,
        ...figures(i),
      }));
      const json = {
        by: q.by,
        from: span.from,
        to: span.to,
        segments,
        unassigned: figures(ids.length),
        total: Object.fromEntries(
          Object.entries(measures).map(([k, xs]) => [k, total(xs).toString()]),
        ) as Record<keyof typeof measures, string>,
        /** the segments shown on their own should bring in three quarters of the income */
        enough: covered * 4n >= total(revenue) * 3n,
      };
      const labels: Array<[keyof typeof measures, string]> = [
        ['revenue', 'Net revenue'],
        ['grossProfit', 'Gross profit'],
        ['depreciation', 'Depreciation'],
        ['result', 'Operating profit'],
        ['netProfit', 'Net profit'],
        ['assets', 'Assets'],
        ['liabilities', 'Liabilities'],
      ];
      const line = (name: string, f: Record<string, string>, style?: 'total') => ({
        cells: { name, ...f },
        ...(style ? { style } : {}),
      });
      const doc: TableDoc = {
        company: co.name,
        title: 'Results by segment',
        subtitle: `${span.from} to ${span.to}, by ${SEGMENT_DIMENSIONS[q.by].toLowerCase()}. Amounts in naira`,
        slug: `segments-${q.by}-${span.to}`,
        columns: [
          { key: 'name', label: SEGMENT_DIMENSIONS[q.by], weight: 3 },
          ...labels.map(([key, label]) => ({ key, label, kind: 'money' as const, weight: 2 })),
        ],
        rows: [
          ...segments.map((x) => line(x.name, x as unknown as Record<string, string>)),
          line('Not given to any', json.unassigned),
          line('Whole business', json.total, 'total'),
        ],
      };
      return { json, doc };
    });
  }

  /** The end of the financial year a day falls in, to start a form with. */
  yearEnd(a: Actor) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const co = await this.statements.company(tx);
      const from = this.statements.range({ to: this.today() }, co.fyStart).from;
      return { yearEnd: addDays(addMonths(from, 12), -1) };
    });
  }
}
