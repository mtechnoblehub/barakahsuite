import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  type createGivingPlanSchema,
  GIVING_FREQUENCIES,
  givingDates,
  type GivingFrequency,
  type settleGivingSchema,
} from '@barakah/contracts';
import type { z } from 'zod';
import { fail, lagosDate } from '../accounting/shared.js';
import { AuditService } from '../audit/audit.service.js';
import { Clock } from '../common/clock.js';
import { DbService, type Tx } from '../db/db.service.js';
import type { TableDoc, TableRow } from '../reports/table-doc.js';
import { donorName } from './foundation.service.js';
import { IslamicService } from './islamic.service.js';

const METHOD: Record<string, string> = {
  cash: 'Cash',
  bank_transfer: 'Bank transfer',
  card: 'Card',
  pos: 'POS',
  mobile_money: 'Mobile money',
  in_kind: 'Goods or help',
};

/** Donations people promised to repeat, and the statement of what one donor gave. A promise is never posted. */
@Injectable()
export class GivingService {
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(IslamicService) private readonly islamic: IslamicService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(Clock) private readonly clock: Clock,
  ) {}

  private today = () => lagosDate(this.clock.now());

  private log(tx: Tx, action: string, id: string, summary: string) {
    return this.audit.record(tx, {
      module: 'islamic',
      action,
      category: 'financial',
      entityType: 'giving_plan',
      entityId: id,
      summary,
    });
  }

  /** Every promise, with the donations still waited for and the next date. */
  async plans(tenantId: string, seeAnon: boolean, donorId?: string) {
    const today = this.today();
    return this.db.forTenant(tenantId, async (tx) => {
      const rows = (
        await tx.query(
          `SELECT g.id, g.donor_id, ${donorName('dn', '$1')} AS donor_name, g.fund_id, f.name AS fund_name, c.name AS campaign_name,
                  g.amount_kobo::text, g.method, g.frequency, g.first_date::text, g.end_date::text, g.counts_from::text, g.status, g.notes,
                  COALESCE((SELECT array_agg(d.due_date::text) FROM giving_plan_dues d WHERE d.plan_id = g.id), '{}') AS settled,
                  (SELECT COUNT(*) FROM giving_plan_dues d WHERE d.plan_id = g.id AND d.outcome = 'received')::int AS received_count,
                  (SELECT COUNT(*) FROM giving_plan_dues d WHERE d.plan_id = g.id AND d.outcome = 'missed')::int AS missed_count,
                  COALESCE((SELECT SUM(x.amount_kobo) FROM giving_plan_dues d JOIN islamic_donations x ON x.id = d.donation_id
                             WHERE d.plan_id = g.id), 0)::text AS received_kobo
             FROM giving_plans g JOIN islamic_donors dn ON dn.id = g.donor_id JOIN islamic_funds f ON f.id = g.fund_id
             LEFT JOIN islamic_campaigns c ON c.id = g.campaign_id
            WHERE $2::uuid IS NULL OR g.donor_id = $2::uuid
            ORDER BY (g.status = 'ended'), g.created_at DESC`,
          [seeAnon, donorId ?? null],
        )
      ).rows;
      const plans = rows.map(({ settled, ...g }) => {
        const plan = {
          first: g.first_date as string,
          end: g.end_date as string | null,
          frequency: g.frequency as GivingFrequency,
        };
        const done = new Set(settled as string[]);
        const open = (from: string, to: string) =>
          g.status === 'active' ? givingDates(plan, from, to).filter((x) => !done.has(x)) : [];
        const year = `${Number(today.slice(0, 4)) + 2}${today.slice(4, 8)}01`;
        return {
          ...g,
          frequency_label: GIVING_FREQUENCIES[plan.frequency],
          waiting: open(g.counts_from as string, today),
          next_date: open(today, year).find((x) => x > today) ?? null,
        };
      });
      const waited = plans.flatMap((g) => g.waiting.map(() => BigInt(g.amount_kobo as string)));
      return {
        plans,
        waitingCount: waited.length,
        waitingKobo: waited.reduce((s, v) => s + v, 0n).toString(),
      };
    });
  }

  async create(tenantId: string, userId: string, input: z.infer<typeof createGivingPlanSchema>) {
    return this.db.forTenant(tenantId, async (tx) => {
      const donor = (await tx.query(`SELECT 1 FROM islamic_donors WHERE id=$1`, [input.donorId]))
        .rowCount;
      if (!donor) throw fail('NOT_FOUND', 404, 'Donor not found.');
      const fund = (await tx.query(`SELECT name FROM islamic_funds WHERE id=$1`, [input.fundId]))
        .rows[0];
      if (!fund) throw fail('NOT_FOUND', 404, 'Fund not found.');
      if (
        input.campaignId &&
        !(
          await tx.query(`SELECT 1 FROM islamic_campaigns WHERE id=$1 AND fund_id=$2`, [
            input.campaignId,
            input.fundId,
          ])
        ).rowCount
      )
        throw fail('NOT_FOUND', 404, 'That appeal does not collect for this fund.');
      const id = randomUUID();
      await tx.query(
        `INSERT INTO giving_plans (id, tenant_id, donor_id, fund_id, campaign_id, amount_kobo, method, frequency, first_date, end_date, counts_from, notes, created_by)
         VALUES ($1,$2,$3,$4,$5,$6::bigint,$7,$8,$9::date,$10,$9::date,$11,$12)`,
        [
          id,
          tenantId,
          input.donorId,
          input.fundId,
          input.campaignId ?? null,
          input.amountKobo,
          input.method,
          input.frequency,
          input.firstDate,
          input.endDate ?? null,
          input.notes || null,
          userId,
        ],
      );
      await this.log(tx, 'giving_plan.created', id, `Regular donation to ${fund.name} added`);
      return { id, status: 'active' };
    });
  }

  private async lock(tx: Tx, id: string) {
    const g = (
      await tx.query(
        `SELECT *, amount_kobo::text AS amount, first_date::text AS first, end_date::text AS until, counts_from::text AS counts
           FROM giving_plans WHERE id = $1 FOR UPDATE`,
        [id],
      )
    ).rows[0];
    if (!g) throw fail('NOT_FOUND', 404, 'Regular donation not found.');
    return g;
  }

  async setStatus(tenantId: string, id: string, status: 'active' | 'paused' | 'ended') {
    return this.db.forTenant(tenantId, async (tx) => {
      const g = await this.lock(tx, id);
      if (g.status === 'ended')
        throw fail('INVALID_STATE', 409, 'This regular donation has ended. Add a new one.');
      if (g.status === status) return { id, status };
      await tx.query(
        `UPDATE giving_plans SET status=$2, updated_at=now(),
                counts_from = CASE WHEN $2 = 'active' THEN GREATEST(counts_from, $3::date) ELSE counts_from END WHERE id=$1`,
        [id, status, this.today()],
      );
      await this.log(tx, `giving_plan.${status}`, id, `Regular donation is now ${status}`);
      return { id, status };
    });
  }

  /** One promised donation arrived, and is recorded as a donation like any other; or it did not come. */
  async settle(
    tenantId: string,
    userId: string,
    id: string,
    input: z.infer<typeof settleGivingSchema>,
  ) {
    const today = this.today();
    const check = async (tx: Tx) => {
      const g = await this.lock(tx, id);
      if (g.status !== 'active')
        throw fail('INVALID_STATE', 409, 'This regular donation is paused or has ended.');
      const plan = { first: g.first, end: g.until, frequency: g.frequency as GivingFrequency };
      if (
        input.dueDate < g.counts ||
        !givingDates(plan, input.dueDate, input.dueDate).includes(input.dueDate)
      )
        throw fail('NOT_DUE', 422, `No donation was promised for ${input.dueDate}.`);
      if (input.outcome === 'missed' && input.dueDate > today)
        throw fail('NOT_DUE', 422, 'That day has not come yet.');
      if (
        (
          await tx.query(`SELECT 1 FROM giving_plan_dues WHERE plan_id=$1 AND due_date=$2::date`, [
            id,
            input.dueDate,
          ])
        ).rowCount
      )
        throw fail('ALREADY_RECORDED', 409, 'This one has already been recorded.');
      return g;
    };
    const keep = (tx: Tx, donationId: string | null) =>
      tx.query(
        `INSERT INTO giving_plan_dues (tenant_id, plan_id, due_date, outcome, donation_id, created_by) VALUES ($1,$2,$3::date,$4,$5,$6)`,
        [tenantId, id, input.dueDate, input.outcome, donationId, userId],
      );
    if (input.outcome === 'missed')
      return this.db.forTenant(tenantId, async (tx) => {
        await check(tx);
        await keep(tx, null);
        await this.log(tx, 'giving_plan.missed', id, `Donation due ${input.dueDate} did not come`);
        return { outcome: 'missed', donationId: null, receiptNo: null };
      });
    const g = await this.db.forTenant(tenantId, check);
    const date = input.donationDate ?? today;
    if (date > today) throw fail('VALIDATION_ERROR', 422, 'The donation has not arrived yet.');
    const r = await this.islamic.recordDonation(
      tenantId,
      userId,
      {
        donorId: g.donor_id,
        fundId: g.fund_id,
        campaignId: g.campaign_id ?? undefined,
        amountKobo: input.amountKobo ?? g.amount,
        donationDate: date,
        method: input.method ?? g.method,
        kind: (input.method ?? g.method) === 'cash' ? 'cash' : 'money',
      },
      // in the same transaction as the money, so two people can never record the same one twice
      async (tx, donationId) => {
        await check(tx);
        await keep(tx, donationId);
      },
    );
    return { outcome: 'received', donationId: r.id, receiptNo: r.receiptNo };
  }

  // ------------------------------------------------------------- what one donor gave

  async statement(
    tenantId: string,
    donorId: string,
    seeAnon: boolean,
    q: { from?: string; to?: string },
  ) {
    const to = q.to ?? this.today();
    const from = q.from ?? `${to.slice(0, 4)}-01-01`;
    if (from > to) throw fail('VALIDATION_ERROR', 400, 'The dates are the wrong way round.');
    return this.db.forTenant(tenantId, async (tx) => {
      const donor = (
        await tx.query(
          `SELECT dn.id, ${donorName('dn', '$2')} AS name, (SELECT name FROM tenants WHERE id = $3) AS company
             FROM islamic_donors dn WHERE dn.id = $1`,
          [donorId, seeAnon, tenantId],
        )
      ).rows[0];
      if (!donor) throw fail('NOT_FOUND', 404, 'Donor not found.');
      const rows = (
        await tx.query(
          `SELECT d.receipt_no, d.donation_date::text AS date, f.id AS fund_id, f.name AS fund, c.name AS appeal, d.method, d.donation_kind AS kind,
                  d.amount_kobo::text, d.description,
                  (SELECT string_agg(rtrim(rtrim(m.quantity::text, '0'), '.') || ' ' || i.unit || ' ' || i.name, ', ' ORDER BY i.name)
                     FROM foundation_stock_moves m JOIN foundation_stock_items i ON i.id = m.item_id WHERE m.donation_id = d.id) AS items
             FROM islamic_donations d JOIN islamic_funds f ON f.id = d.fund_id LEFT JOIN islamic_campaigns c ON c.id = d.campaign_id
            WHERE d.donor_id = $1 AND d.donation_date BETWEEN $2::date AND $3::date
            ORDER BY d.donation_date, d.created_at`,
          [donorId, from, to],
        )
      ).rows;
      // money and goods are never added together: a value put on goods is only an estimate
      const totals = new Map<
        string,
        { fund: string; money: bigint; goods: bigint; gifts: number }
      >();
      for (const r of rows) {
        const t = totals.get(r.fund_id) ?? { fund: r.fund, money: 0n, goods: 0n, gifts: 0 };
        t[r.method === 'in_kind' ? 'goods' : 'money'] += BigInt(r.amount_kobo);
        t.gifts++;
        totals.set(r.fund_id, t);
      }
      const funds = [...totals.values()].sort((a, b) => a.fund.localeCompare(b.fund));
      const all = (k: 'money' | 'goods') => funds.reduce((s, x) => s + x[k], 0n);
      const json = {
        donor: { id: donor.id as string, name: donor.name as string },
        from,
        to,
        donations: rows.map((r) => ({
          receiptNo: r.receipt_no as string,
          date: r.date as string,
          fund: r.fund as string,
          appeal: r.appeal as string | null,
          method: r.method as string,
          what: (r.items ?? r.description) as string | null,
          amountKobo: r.amount_kobo as string,
        })),
        funds: funds.map((f) => ({
          fund: f.fund,
          gifts: f.gifts,
          moneyKobo: f.money.toString(),
          goodsKobo: f.goods.toString(),
        })),
        moneyKobo: all('money').toString(),
        goodsKobo: all('goods').toString(),
      };
      const doc: TableDoc = {
        company: donor.company as string,
        title: `Donor statement: ${donor.name}`,
        subtitle: `${from} to ${to}. Amounts in naira`,
        slug: `donor-statement-${donor.name}-${to}`,
        columns: [
          { key: 'date', label: 'Date', weight: 2 },
          { key: 'receipt', label: 'Receipt', weight: 2.6 },
          { key: 'fund', label: 'Fund', weight: 4 },
          { key: 'method', label: 'How', weight: 3 },
          { key: 'money', label: 'Money', kind: 'money', weight: 2.4 },
          { key: 'goods', label: 'Value of goods', kind: 'money', weight: 2.4 },
        ],
        rows: [
          ...rows.map((r): TableRow => {
            const goods = r.method === 'in_kind';
            const value = BigInt(r.amount_kobo);
            return {
              cells: {
                date: r.date,
                receipt: r.receipt_no,
                fund: [r.fund, r.appeal].filter(Boolean).join(', '),
                method: goods ? (r.items ?? r.description ?? METHOD.in_kind) : METHOD[r.method],
                money: goods ? null : value,
                goods: goods && value > 0n ? value : null,
              },
            };
          }),
          ...funds.map(
            (f): TableRow => ({
              style: 'subtotal',
              cells: { fund: `Total: ${f.fund}`, money: f.money, goods: f.goods },
            }),
          ),
          {
            style: 'total',
            cells: { fund: 'Total given', money: all('money'), goods: all('goods') },
          },
        ],
        notes: [
          'Only donations that arrived are shown. Promised donations are not counted.',
          ...(rows.some((r) => r.method === 'in_kind')
            ? ['Goods without a value are listed but not added up.']
            : []),
        ],
      };
      return { json, doc };
    });
  }
}
