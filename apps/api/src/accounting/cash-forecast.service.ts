import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  DEFAULT_VAT_BP,
  FORECAST_PRESETS,
  type ForecastAssumptions,
  type forecastItemSchema,
  type forecastScenarioSchema,
  lineAmounts,
  type Tax,
  TAXES,
  toMilli,
} from '@barakah/contracts';
import type { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { Clock } from '../common/clock.js';
import { DbService, type Tx } from '../db/db.service.js';
import { addDays, addMonths } from '../reports/statement-rows.js';
import { nextRun } from './journal-templates.service.js';
import { LeaseTermsService } from './lease-terms.service.js';
import { fail, lagosDate } from './shared.js';
import { TaxCalendarService } from './tax-calendar.service.js';

interface Actor {
  tenantId: string;
  userId: string;
  branchScope?: 'all' | string[] | null;
}
export const FORECAST_SOURCES = {
  invoices: 'Customers’ invoices',
  recurring_invoices: 'Invoices that come round again',
  bills: 'Suppliers’ bills',
  recurring_bills: 'Bills that come round again',
  payroll: 'Pay, with the taxes and pension on it',
  leases: 'Rent on leases',
  taxes: 'Taxes owed',
  requisitions: 'Approved requests not paid yet',
  added: 'Added by hand',
} as const;
type Source = keyof typeof FORECAST_SOURCES;
export interface Flow {
  source: Source;
  label: string;
  /** when it falls due; in the past for what is late */
  due: string;
  amount: bigint;
  direction: 'in' | 'out';
}

/**
 * The same expected money under one set of assumptions, week by week. Late money is counted from today, so a customer
 * who pays a month late pays what is overdue a month from now.
 */
export function project(
  flows: Flow[],
  opening: bigint,
  today: string,
  weeks: number,
  s: ForecastAssumptions,
) {
  const buckets = Array.from({ length: weeks }, (_, i) => ({
    from: addDays(today, i * 7),
    to: addDays(today, i * 7 + 6),
    in: 0n,
    out: 0n,
    lines: [] as Array<{ source: Source; label: string; amount: bigint; direction: 'in' | 'out' }>,
  }));
  const last = buckets.at(-1)!.to;
  let later = 0n;
  for (const f of flows) {
    const customer = f.source === 'invoices' || f.source === 'recurring_invoices';
    const supplier = f.source === 'bills' || f.source === 'recurring_bills';
    // what is already billed or owed does not grow; what is still to come may
    const grows =
      f.source === 'recurring_bills' ||
      f.source === 'payroll' ||
      f.source === 'requisitions' ||
      (f.source === 'added' && f.direction === 'out');
    const amount = customer
      ? (f.amount * BigInt(s.collectBp)) / 10_000n
      : grows
        ? (f.amount * BigInt(10_000 + s.costsBp)) / 10_000n
        : f.amount;
    const start = f.due < today ? today : f.due;
    const day = addDays(start, customer ? s.collectLate : supplier ? s.payLate : 0);
    if (amount === 0n) continue;
    if (day > last) {
      later += f.direction === 'in' ? amount : -amount;
      continue;
    }
    const b = buckets[Math.floor((Date.parse(day) - Date.parse(today)) / 86_400_000 / 7)]!;
    b[f.direction] += amount;
    b.lines.push({ source: f.source, label: f.label, amount, direction: f.direction });
  }
  let cash = opening;
  let lowest = { cash: opening, week: null as string | null };
  let runsOut: string | null = opening < 0n ? today : null;
  const out = buckets.map((b) => {
    cash += b.in - b.out;
    if (cash < lowest.cash) lowest = { cash, week: b.from };
    if (cash < 0n && !runsOut) runsOut = b.from;
    return { ...b, cash };
  });
  return { weeks: out, closing: cash, lowest, runsOut, later };
}

/** Cash week by week from what is already known to be coming and going, under different assumptions. */
@Injectable()
export class CashForecastService {
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(LeaseTermsService) private readonly leases: LeaseTermsService,
    @Inject(TaxCalendarService) private readonly taxes: TaxCalendarService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(Clock) private readonly clock: Clock,
  ) {}
  private today = () => lagosDate(this.clock.now());

  /** What one more invoice or bill of a schedule comes to: the last one it made, or its lines when it made none. */
  private async recurringAmount(tx: Tx, t: Record<string, unknown>) {
    const table = t.kind === 'invoice' ? 'sales_invoices' : 'bills';
    const made = (
      await tx.query(
        `SELECT d.total FROM recurring_document_runs r JOIN ${table} d ON d.id = r.document_id WHERE r.recurring_id=$1 ORDER BY r.run_date DESC LIMIT 1`,
        [t.id],
      )
    ).rows[0];
    if (made) return BigInt(made.total);
    const document = t.document as {
      lines?: Array<{
        quantity: string;
        unitPrice?: string;
        discountBp?: number;
        taxRateBp?: number;
        whtRateBp?: number;
      }>;
    };
    let total = 0n;
    for (const l of document.lines ?? []) {
      if (l.unitPrice === undefined) continue;
      total += lineAmounts({
        quantityMilli: toMilli(l.quantity),
        unitPrice: BigInt(l.unitPrice),
        discountBp: l.discountBp ?? 0,
        // the usual VAT applies when a line names none
        taxRateBp: l.taxRateBp ?? DEFAULT_VAT_BP,
        whtRateBp: l.whtRateBp ?? 0,
      }).total;
    }
    return total;
  }

  private async flows(tx: Tx, today: string, end: string): Promise<Flow[]> {
    const out: Flow[] = [];
    const docs = await tx.query(
      `SELECT 'in' AS side, i.number, c.name, i.due_date::text AS due, i.total - COALESCE((SELECT SUM(a.amount) FROM allocations a WHERE a.invoice_id = i.id), 0) AS amount
         FROM sales_invoices i JOIN contacts c ON c.id = i.contact_id WHERE i.status = 'issued'
       UNION ALL
       SELECT 'out', b.number, c.name, b.due_date::text, b.total - COALESCE((SELECT SUM(a.amount) FROM payables_allocations a WHERE a.bill_id = b.id), 0)
         FROM bills b JOIN contacts c ON c.id = b.contact_id WHERE b.status = 'posted'`,
    );
    for (const d of docs.rows)
      if (BigInt(d.amount) > 0n)
        out.push({
          source: d.side === 'in' ? 'invoices' : 'bills',
          label: `${d.number ?? ''} ${d.name}`.trim(),
          due: d.due ?? today,
          amount: BigInt(d.amount),
          direction: d.side,
        });
    const recurring = await tx.query(
      `SELECT t.*, t.first_date::text AS first, t.next_date::text AS next, t.end_date::text AS last FROM recurring_documents t WHERE t.is_active AND t.next_date IS NOT NULL`,
    );
    for (const t of recurring.rows) {
      const amount = await this.recurringAmount(tx, t);
      if (amount <= 0n) continue;
      for (
        let d = t.next as string;
        d <= end && (!t.last || d <= t.last);
        d = nextRun(t.first, t.frequency, d)
      )
        out.push({
          source: t.kind === 'invoice' ? 'recurring_invoices' : 'recurring_bills',
          label: t.name,
          due: addDays(d, (t.due_days as number | null) ?? 0),
          amount,
          direction: t.kind === 'invoice' ? 'in' : 'out',
        });
    }
    // pay not paid yet, then the last month paid once more for each month still to come
    const runs = await tx.query(
      `SELECT number, status, period_year AS y, period_month AS m, run_type, total_net::text AS net, (total_gross + total_pension_employer)::text AS cost, (paid_at AT TIME ZONE 'Africa/Lagos')::date::text AS paid
         FROM payroll_runs WHERE status IN ('approved', 'posted', 'paid') ORDER BY period_year, period_month`,
    );
    for (const r of runs.rows)
      if (r.status !== 'paid')
        out.push({
          source: 'payroll',
          label: `Payroll ${r.number}`,
          due: today,
          amount: BigInt(r.net),
          direction: 'out',
        });
    const month = (r: { y: number; m: number }) => `${r.y}-${String(r.m).padStart(2, '0')}`;
    const regular = runs.rows.filter((r) => r.run_type === 'regular');
    const newest = regular.length
      ? month(regular.at(-1) as unknown as { y: number; m: number })
      : null;
    // someone who stopped running payroll here long ago is not about to be paid
    if (newest && newest >= addMonths(today, -3).slice(0, 7)) {
      const same = regular.filter(
        (r) => month(r as unknown as { y: number; m: number }) === newest,
      );
      const cost = same.reduce((s, r) => s + BigInt(r.cost), 0n);
      const day = (same.find((r) => r.paid)?.paid as string | undefined)?.slice(8) ?? '28';
      for (let n = 1; ; n++) {
        const first = addMonths(`${newest}-01`, n);
        const lastDay = addDays(addMonths(first, 1), -1);
        const due =
          `${first.slice(0, 7)}-${day}` > lastDay ? lastDay : `${first.slice(0, 7)}-${day}`;
        if (due > end) break;
        out.push({
          source: 'payroll',
          label: `Payroll for ${first.slice(0, 7)}`,
          due,
          amount: cost,
          direction: 'out',
        });
      }
    }
    const asked = await tx.query(
      `SELECT r.number, r.title, r.amount::text AS amount, r.needed_by::text AS due FROM requisitions r JOIN workflow_instances w ON w.id = r.workflow_id
        WHERE w.state = 'approved' AND r.paid_at IS NULL`,
    );
    for (const r of asked.rows)
      out.push({
        source: 'requisitions',
        label: `${r.number} ${r.title}`,
        due: r.due ?? today,
        amount: BigInt(r.amount),
        direction: 'out',
      });
    const filed = await tx.query(
      `SELECT tax_type, due_date::text AS due, assessed_kobo::text AS amount FROM tax_filings WHERE status IN ('accrued', 'filed') AND tax_type IN ('cit', 'development_levy') ORDER BY due_date`,
    );
    for (const tax of ['income_tax', 'development_levy'] as Tax[]) {
      const owed = BigInt(
        (
          await tx.query(
            `SELECT COALESCE(SUM(l.credit - l.debit), 0) AS v FROM journal_lines l WHERE l.account_id = (SELECT account_id FROM account_mappings WHERE key=$1)`,
            [TAXES[tax].key],
          )
        ).rows[0].v,
      );
      if (owed <= 0n) continue;
      const due = filed.rows.find(
        (f) => (f.tax_type === 'development_levy') === (tax === 'development_levy') && f.due,
      )?.due as string | undefined;
      out.push({
        source: 'taxes',
        label: TAXES[tax].label,
        due: due ?? today,
        amount: owed,
        direction: 'out',
      });
    }
    for (const i of await this.items(tx)) {
      for (let n = 0; ; n++) {
        const due = addMonths(i.dueDate, n);
        if (due > end || (i.untilDate && due > i.untilDate)) break;
        if (due >= today)
          out.push({
            source: 'added',
            label: i.label,
            due,
            amount: BigInt(i.amountKobo),
            direction: i.direction,
          });
        if (i.repeats === 'once') break;
      }
    }
    return out;
  }

  private async items(tx: Tx) {
    const r = await tx.query(
      `SELECT *, due_date::text AS d, until_date::text AS u FROM cash_forecast_items WHERE removed_at IS NULL ORDER BY due_date, label`,
    );
    return r.rows.map((i) => ({
      id: i.id as string,
      label: i.label as string,
      direction: i.direction as 'in' | 'out',
      amountKobo: String(i.amount_kobo),
      dueDate: i.d as string,
      repeats: i.repeats as 'once' | 'monthly',
      untilDate: i.u as string | null,
    }));
  }
  private async scenarios(tx: Tx) {
    const r = await tx.query(
      `SELECT * FROM cash_forecast_scenarios WHERE removed_at IS NULL ORDER BY created_at`,
    );
    return [
      ...Object.entries(FORECAST_PRESETS).map(([id, p]) => ({ id, own: false, ...p })),
      ...r.rows.map((s) => ({
        id: s.id as string,
        own: true,
        name: s.name as string,
        collectBp: s.collect_bp as number,
        collectLate: s.collect_late as number,
        payLate: s.pay_late as number,
        costsBp: s.costs_bp as number,
      })),
    ];
  }

  async forecast(a: Actor, q: { weeks?: number; scenarioId?: string }) {
    if (Array.isArray(a.branchScope) && a.branchScope.length)
      throw fail('BRANCH_LIMITED', 403, 'Only someone who sees every branch can open this');
    const weeks = q.weeks ?? 13;
    const today = this.today();
    const end = addDays(today, weeks * 7 - 1);
    const read = await this.db.forTenant(a.tenantId, async (tx) => ({
      cash: BigInt(
        (
          await tx.query(
            `SELECT COALESCE(SUM(l.debit - l.credit), 0) AS v FROM journal_lines l JOIN accounts a ON a.id = l.account_id JOIN journal_entries e ON e.id = l.entry_id
              WHERE a.subtype IN ('cash', 'bank') AND e.entry_date <= $1::date`,
            [today],
          )
        ).rows[0].v,
      ),
      flows: await this.flows(tx, today, end),
      items: await this.items(tx),
      scenarios: await this.scenarios(tx),
      leases: (await tx.query(`SELECT id FROM lease_contracts WHERE status = 'active'`)).rows.map(
        (l) => l.id as string,
      ),
    }));
    const flows = read.flows;
    for (const id of read.leases) {
      const l = await this.leases.schedule(a.tenantId, id);
      for (const p of l.planned)
        if (p.due <= end)
          flows.push({
            source: 'leases',
            label: `${l.number} ${l.title}`,
            due: p.due,
            amount: BigInt(p.paymentKobo),
            direction: 'out',
          });
    }
    for (const t of (await this.taxes.view(a.tenantId)).taxes)
      if (BigInt(t.owed) > 0n)
        flows.push({
          source: 'taxes',
          label: `${t.label} for ${t.nextMonth}`,
          due: t.nextDue,
          amount: BigInt(t.owed),
          direction: 'out',
        });
    const chosen = read.scenarios.find((s) => s.id === (q.scenarioId ?? 'expected'));
    if (!chosen) throw fail('SCENARIO_NOT_FOUND', 404, 'That set of assumptions was not found');
    const p = project(flows, read.cash, today, weeks, chosen);
    const summary = (r: ReturnType<typeof project>) => ({
      closingKobo: r.closing.toString(),
      lowestKobo: r.lowest.cash.toString(),
      lowestWeek: r.lowest.week,
      runsOut: r.runsOut,
    });
    return {
      today,
      openingKobo: read.cash.toString(),
      scenarioId: chosen.id,
      ...summary(p),
      /** expected after the last week shown */
      laterKobo: p.later.toString(),
      weeks: p.weeks.map((w) => ({
        from: w.from,
        to: w.to,
        inKobo: w.in.toString(),
        outKobo: w.out.toString(),
        cashKobo: w.cash.toString(),
        lines: w.lines.map((l) => ({ ...l, amount: l.amount.toString() })),
      })),
      sources: (Object.keys(FORECAST_SOURCES) as Source[]).map((k) => {
        const of = (d: 'in' | 'out') =>
          p.weeks
            .flatMap((w) => w.lines)
            .filter((l) => l.source === k && l.direction === d)
            .reduce((s, l) => s + l.amount, 0n)
            .toString();
        return { source: k, label: FORECAST_SOURCES[k], inKobo: of('in'), outKobo: of('out') };
      }),
      scenarios: read.scenarios.map((s) => ({
        ...s,
        ...summary(project(flows, read.cash, today, weeks, s)),
      })),
      items: read.items,
    };
  }

  private log(tx: Tx, action: string, id: string, summary: string) {
    return this.audit.record(tx, {
      module: 'accounting',
      action,
      category: 'financial',
      entityType: 'cash_forecast',
      entityId: id,
      summary,
    });
  }
  async addItem(a: Actor, i: z.infer<typeof forecastItemSchema>) {
    if (i.untilDate && i.untilDate < i.dueDate)
      throw fail('INVALID_DATES', 422, 'The last date is before the first');
    return this.db.forTenant(a.tenantId, async (tx) => {
      const id = randomUUID();
      await tx.query(
        `INSERT INTO cash_forecast_items (id, tenant_id, label, direction, amount_kobo, due_date, repeats, until_date, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          id,
          a.tenantId,
          i.label,
          i.direction,
          i.amountKobo,
          i.dueDate,
          i.repeats ?? 'once',
          i.repeats === 'monthly' ? (i.untilDate ?? null) : null,
          a.userId,
        ],
      );
      await this.log(tx, 'forecast_item_added', id, `${i.label} added to the cash forecast`);
      return { id };
    });
  }
  async addScenario(a: Actor, i: z.infer<typeof forecastScenarioSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const id = randomUUID();
      const r = await tx.query(
        `INSERT INTO cash_forecast_scenarios (id, tenant_id, name, collect_bp, collect_late, pay_late, costs_bp, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING RETURNING id`,
        [id, a.tenantId, i.name, i.collectBp, i.collectLate, i.payLate, i.costsBp, a.userId],
      );
      if (!r.rowCount) throw fail('NAME_TAKEN', 409, 'You already use that name');
      await this.log(tx, 'forecast_scenario_added', id, `${i.name} added to the cash forecast`);
      return { id };
    });
  }
  async remove(a: Actor, kind: 'items' | 'scenarios', id: string) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const r = await tx.query(
        `UPDATE cash_forecast_${kind} SET removed_at=$2 WHERE id=$1 AND removed_at IS NULL RETURNING id`,
        [id, this.clock.now().toISOString()],
      );
      if (!r.rowCount) throw fail('NOT_FOUND', 404, 'Not found');
      await this.log(tx, 'forecast_removed', id, 'Taken off the cash forecast');
      return { id };
    });
  }
}
