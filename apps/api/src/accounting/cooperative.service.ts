import { randomUUID } from 'node:crypto';
import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import {
  COOP_PAYMENTS,
  type CoopPaymentKind,
  type CoopPot,
  type coopDistributionSchema,
  type coopGoalSchema,
  type coopGoalUpdateSchema,
  type coopGroupSchema,
  type coopMemberSchema,
  type coopOrderLinesSchema,
  type coopOrderSchema,
  type coopPaymentSchema,
  type coopSettingsSchema,
  type decisionSchema,
} from '@barakah/contracts';
import type { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { Clock } from '../common/clock.js';
import type { PostingLine } from '../core/ledger/domain/posting.js';
import { PostingEngine } from '../core/ledger/posting.engine.js';
import { DbService, type Tx } from '../db/db.service.js';
import { assertSecondPerson } from './adjustments.service.js';
import { ContactsService } from './contacts.service.js';
import { PostingRequestsService } from './posting-requests.service.js';
import { holding, spreadByWeight } from './sales.logic.js';
import { SalesService, toMilli } from './sales.service.js';
import {
  bankCodeFor,
  ensureMapped,
  fail,
  lagosDate,
  type LaterMapping,
  nextNumber,
} from './shared.js';
import { formatNaira } from '../notifications/format.js';

interface Actor {
  tenantId: string;
  userId: string;
}
type Pots = Record<CoopPot, bigint>;
const POTS: CoopPot[] = ['shares', 'contributions', 'savings', 'welfare', 'ajo', 'surplus'];
const IN_POT = (pot: CoopPot, out: boolean) =>
  (Object.keys(COOP_PAYMENTS) as CoopPaymentKind[])
    .filter((k) => COOP_PAYMENTS[k].pot === pot && COOP_PAYMENTS[k].out === out)
    .map((k) => `'${k}'`)
    .join(',');
/** One row per member with what is in each pot. */
export const COOP_BALANCES = `
  SELECT m.id AS member_id, ${POTS.map(
    (p) =>
      `(COALESCE(SUM(p.amount) FILTER (WHERE p.kind IN (${IN_POT(p, false) || "''"})), 0)
        - COALESCE(SUM(p.amount) FILTER (WHERE p.kind IN (${IN_POT(p, true) || "''"})), 0)${
          p === 'surplus'
            ? ` + COALESCE((SELECT SUM(l.amount) FROM coop_distribution_lines l JOIN coop_distributions d ON d.id = l.distribution_id
                             WHERE l.member_id = m.id AND d.status = 'posted'), 0)`
            : ''
        })::bigint AS ${p}`,
  ).join(', ')}
    FROM coop_members m LEFT JOIN coop_payments p ON p.member_id = m.id AND p.status = 'posted' GROUP BY m.id`;

const STEP = { week: '7 days', fortnight: '14 days', month: '1 month' } as const;

/**
 * A cooperative's members and the money they put in. Savings, refundable shares and Ajo money are owed back to members
 * and are never a sale; only a membership fee is income.
 */
@Injectable()
export class CooperativeService implements OnModuleInit {
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(PostingEngine) private readonly posting: PostingEngine,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(Clock) private readonly clock: Clock,
    @Inject(ContactsService) private readonly contacts: ContactsService,
    @Inject(SalesService) private readonly sales: SalesService,
    @Inject(PostingRequestsService) private readonly requests: PostingRequestsService,
  ) {}

  onModuleInit() {
    this.requests.handle<z.infer<typeof coopPaymentSchema>>('cooperative_withdrawal', (tx, a, i) =>
      this.payIn(tx, a, i),
    );
  }
  private today = () => lagosDate(this.clock.now());
  private lock = (tx: Tx, a: Actor) =>
    tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`cooperative:${a.tenantId}`]);
  private log(tx: Tx, action: string, type: string, id: string, summary: string) {
    return this.audit.record(tx, {
      module: 'accounting',
      action: `coop_${action}`,
      category: 'financial',
      entityType: `coop_${type}`,
      entityId: id,
      summary,
    });
  }

  // ------------------------------------------------------------------ reading

  private async settings(tx: Tx) {
    const s = (await tx.query(`SELECT * FROM coop_settings`)).rows[0];
    return s
      ? { sharesRefundable: s.shares_refundable as boolean, sharePrice: String(s.share_price) }
      : null;
  }
  private async pots(tx: Tx): Promise<Map<string, Pots>> {
    return new Map(
      (await tx.query(COOP_BALANCES)).rows.map((r) => [
        r.member_id as string,
        Object.fromEntries(POTS.map((p) => [p, BigInt(r[p])])) as Pots,
      ]),
    );
  }
  private async members(tx: Tx, id?: string) {
    const pots = await this.pots(tx);
    const r = await tx.query(
      `SELECT m.id, m.number, m.contact_id, c.name, c.phone, m.joined_on::text AS joined, m.left_on::text AS "left"
         FROM coop_members m JOIN contacts c ON c.id = m.contact_id WHERE $1::uuid IS NULL OR m.id = $1 ORDER BY m.left_on IS NOT NULL, c.name`,
      [id ?? null],
    );
    return r.rows.map((m) => ({
      id: m.id as string,
      number: m.number as string,
      contactId: m.contact_id as string,
      name: m.name as string,
      phone: m.phone as string | null,
      joinedOn: m.joined as string,
      leftOn: m.left as string | null,
      balances: Object.fromEntries(POTS.map((p) => [p, pots.get(m.id)![p].toString()])) as Record<
        CoopPot,
        string
      >,
    }));
  }

  private async payments(tx: Tx, where: string, params: unknown[]) {
    const r = await tx.query(
      `SELECT p.*, p.paid_date::text AS d, c.name, g.name AS group_name FROM coop_payments p JOIN coop_members m ON m.id = p.member_id
         JOIN contacts c ON c.id = m.contact_id LEFT JOIN coop_groups g ON g.id = p.group_id
        WHERE ${where} ORDER BY p.paid_date DESC, p.created_at DESC LIMIT 500`,
      params,
    );
    return r.rows.map((p) => ({
      id: p.id as string,
      number: p.number as string,
      memberId: p.member_id as string,
      member: p.name as string,
      kind: p.kind as CoopPaymentKind,
      label: COOP_PAYMENTS[p.kind as CoopPaymentKind].label,
      out: COOP_PAYMENTS[p.kind as CoopPaymentKind].out,
      date: p.d as string,
      amount: String(p.amount),
      group: p.group_name as string | null,
      round: p.round as number | null,
      method: p.method as string | null,
      reference: p.reference as string | null,
      note: p.note as string | null,
      status: p.status as 'posted' | 'reversed',
      reversalReason: p.reversal_reason as string | null,
      entryId: p.entry_id as string | null,
    }));
  }

  private async groups(tx: Tx, id?: string) {
    const groups = await tx.query(
      `SELECT g.*, g.starts_on::text AS s FROM coop_groups g WHERE $1::uuid IS NULL OR g.id = $1 ORDER BY g.created_at DESC`,
      [id ?? null],
    );
    const today = this.today();
    const out = [];
    for (const g of groups.rows) {
      const rounds = (
        await tx.query(
          `SELECT x.turn, x.member_id, c.name, ($2::date + (x.turn - 1) * $3::interval)::date::text AS due,
                  COALESCE((SELECT SUM(amount) FROM coop_payments p WHERE p.group_id = x.group_id AND p.round = x.turn AND p.kind = 'ajo' AND p.status = 'posted'), 0)::text AS collected,
                  COALESCE((SELECT SUM(amount) FROM coop_payments p WHERE p.group_id = x.group_id AND p.round = x.turn AND p.kind = 'ajo_payout' AND p.status = 'posted'), 0)::text AS paid_out
             FROM coop_group_members x JOIN coop_members m ON m.id = x.member_id JOIN contacts c ON c.id = m.contact_id
            WHERE x.group_id = $1 ORDER BY x.turn`,
          [g.id, g.s, STEP[g.every as keyof typeof STEP]],
        )
      ).rows;
      const paid = (
        await tx.query(
          `SELECT member_id, round, SUM(amount)::text AS v FROM coop_payments WHERE group_id = $1 AND kind = 'ajo' AND status = 'posted' GROUP BY 1, 2`,
          [g.id],
        )
      ).rows;
      const each = BigInt(g.amount);
      const paidBy = (member: string, round: number) =>
        BigInt(paid.find((p) => p.member_id === member && p.round === round)?.v ?? 0);
      out.push({
        id: g.id as string,
        name: g.name as string,
        amount: String(g.amount),
        every: g.every as keyof typeof STEP,
        startsOn: g.s as string,
        pot: (each * BigInt(rounds.length)).toString(),
        rounds: rounds.map((r) => ({
          round: r.turn as number,
          memberId: r.member_id as string,
          member: r.name as string,
          due: r.due as string,
          collected: r.collected as string,
          paidOut: r.paid_out as string,
          /** who has not paid all of their part of this round */
          unpaid: rounds
            .map((m) => ({
              memberId: m.member_id as string,
              member: m.name as string,
              amount: (each - paidBy(m.member_id, r.turn)).toString(),
            }))
            .filter((m) => m.amount !== '0'),
        })),
        arrears: rounds
          .map((m) => ({
            memberId: m.member_id as string,
            member: m.name as string,
            amount: rounds
              .filter((r) => r.due < today)
              .reduce((s, r) => s + each - paidBy(m.member_id, r.turn), 0n)
              .toString(),
          }))
          .filter((m) => m.amount !== '0'),
      });
    }
    return out;
  }

  private async distributions(tx: Tx, id?: string) {
    const r = await tx.query(
      `SELECT d.*, d.as_of::text AS d, u.name AS asked FROM coop_distributions d LEFT JOIN users u ON u.id = d.requested_by
        WHERE $1::uuid IS NULL OR d.id = $1 ORDER BY d.created_at DESC LIMIT 50`,
      [id ?? null],
    );
    const lines = (
      await tx.query(
        `SELECT l.*, c.name FROM coop_distribution_lines l JOIN coop_members m ON m.id = l.member_id JOIN contacts c ON c.id = m.contact_id
          WHERE l.distribution_id = ANY($1::uuid[]) ORDER BY c.name`,
        [r.rows.map((x) => x.id)],
      )
    ).rows;
    return r.rows.map((x) => ({
      id: x.id as string,
      number: x.number as string,
      asOf: x.d as string,
      basis: x.basis as z.infer<typeof coopDistributionSchema>['basis'],
      total: String(x.total),
      status: x.status as 'requested' | 'posted' | 'rejected' | 'reversed',
      requestedBy: x.asked as string | null,
      note: (x.reversal_reason ?? x.decision_note) as string | null,
      entryId: x.entry_id as string | null,
      lines: lines
        .filter((l) => l.distribution_id === x.id)
        .map((l) => ({
          memberId: l.member_id as string,
          member: l.name as string,
          amount: String(l.amount),
        })),
    }));
  }

  private async orders(tx: Tx, id?: string) {
    const r = await tx.query(
      `SELECT o.*, o.closes_on::text AS d FROM coop_orders o WHERE $1::uuid IS NULL OR o.id = $1 ORDER BY o.created_at DESC LIMIT 50`,
      [id ?? null],
    );
    const lines = (
      await tx.query(
        `SELECT l.*, c.name, i.number AS invoice, i.status AS invoice_status FROM coop_order_lines l JOIN coop_members m ON m.id = l.member_id JOIN contacts c ON c.id = m.contact_id
           LEFT JOIN sales_invoices i ON i.id = l.invoice_id WHERE l.order_id = ANY($1::uuid[]) ORDER BY c.name`,
        [r.rows.map((x) => x.id)],
      )
    ).rows;
    return r.rows.map((o) => {
      const own = lines.filter((l) => l.order_id === o.id);
      const milli = own.reduce((s, l) => s + BigInt(l.quantity_milli), 0n);
      return {
        id: o.id as string,
        number: o.number as string,
        title: o.title as string,
        unitPrice: String(o.unit_price),
        taxRateBp: o.tax_rate_bp as number,
        closesOn: o.d as string,
        status: o.status as 'open' | 'invoiced' | 'cancelled',
        quantity: (Number(milli) / 1000).toString(),
        value: ((milli * BigInt(o.unit_price)) / 1000n).toString(),
        lines: own.map((l) => ({
          memberId: l.member_id as string,
          member: l.name as string,
          quantity: (Number(l.quantity_milli) / 1000).toString(),
          invoiceId: l.invoice_id as string | null,
          invoice: (l.invoice as string | null) ?? null,
        })),
      };
    });
  }

  /** Surplus that can be shared out: what was kept in the cooperative, and closed years' profit. */
  private async surplus(tx: Tx, asOf: string) {
    const of = async (key: string) =>
      BigInt(
        (
          await tx.query(
            `SELECT COALESCE(SUM(jl.credit - jl.debit), 0) AS v FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
               JOIN account_mappings m ON m.account_id = jl.account_id AND m.key = $1 WHERE je.entry_date <= $2::date`,
            [key, asOf],
          )
        ).rows[0].v,
      );
    return { kept: await of('COOP_SURPLUS'), retained: await of('RETAINED_EARNINGS') };
  }

  overview(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const members = await this.members(tx);
      const { kept, retained } = await this.surplus(tx, this.today());
      const free = kept + retained;
      return {
        settings: await this.settings(tx),
        members,
        totals: Object.fromEntries(
          POTS.map((p) => [p, members.reduce((s, m) => s + BigInt(m.balances[p]), 0n).toString()]),
        ) as Record<CoopPot, string>,
        surplusAvailable: (free > 0n ? free : 0n).toString(),
        groups: await this.groups(tx),
        distributions: await this.distributions(tx),
        orders: await this.orders(tx),
        recent: (await this.payments(tx, 'true', [])).slice(0, 50),
      };
    });
  }

  /** A member's own statement: every payment, their share of surplus, goals, and what each pot holds. */
  member(tenantId: string, id: string) {
    return this.db.forTenant(tenantId, (tx) => this.memberIn(tx, id));
  }
  private async memberIn(tx: Tx, id: string) {
    const m = (await this.members(tx, id))[0];
    if (!m) throw fail('MEMBER_NOT_FOUND', 404, 'Member not found');
    const goals = await tx.query(
      `SELECT *, by_date::text AS d FROM coop_goals WHERE member_id=$1 ORDER BY is_open DESC, created_at`,
      [id],
    );
    const shared = await tx.query(
      `SELECT d.id, d.number, d.as_of::text AS d, l.amount FROM coop_distribution_lines l JOIN coop_distributions d ON d.id = l.distribution_id
        WHERE l.member_id=$1 AND d.status='posted' ORDER BY d.as_of DESC`,
      [id],
    );
    return {
      ...m,
      settings: await this.settings(tx),
      payments: await this.payments(tx, 'p.member_id = $1', [id]),
      surplus: shared.rows.map((x) => ({
        id: x.id as string,
        number: x.number as string,
        date: x.d as string,
        amount: String(x.amount),
      })),
      goals: goals.rows.map((g) => ({
        id: g.id as string,
        name: g.name as string,
        target: String(g.target),
        setAside: String(g.set_aside),
        byDate: g.d as string | null,
        isOpen: g.is_open as boolean,
      })),
    };
  }

  // ------------------------------------------------------------------ setting up

  async setSettings(a: Actor, i: z.infer<typeof coopSettingsSchema>) {
    await this.db.forTenant(a.tenantId, async (tx) => {
      await this.lock(tx, a);
      const now = await this.settings(tx);
      if (
        now &&
        now.sharesRefundable !== i.sharesRefundable &&
        (
          await tx.query(
            `SELECT 1 FROM coop_payments WHERE kind IN ('shares','shares_back') AND status='posted' LIMIT 1`,
          )
        ).rowCount
      )
        throw fail(
          'SHARES_RECORDED',
          409,
          'Shares have already been recorded, so what they are cannot change now',
        );
      await tx.query(
        `INSERT INTO coop_settings (tenant_id, shares_refundable, share_price, updated_by, updated_at) VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (tenant_id) DO UPDATE SET shares_refundable=$2, share_price=$3, updated_by=$4, updated_at=$5`,
        [a.tenantId, i.sharesRefundable, i.sharePrice, a.userId, this.clock.now().toISOString()],
      );
      await this.log(
        tx,
        'settings_changed',
        'settings',
        a.tenantId,
        `Shares are ${i.sharesRefundable ? 'given back on request' : 'a stake in the cooperative'}`,
      );
    });
    return this.overview(a.tenantId);
  }

  async addMember(a: Actor, i: z.infer<typeof coopMemberSchema>) {
    if (i.joinedOn > this.today())
      throw fail('DATE_IN_FUTURE', 422, 'Choose today or an earlier date');
    const contactId =
      i.contactId ??
      (await this.contacts.create(a.tenantId, a.userId, { ...i.person!, isCustomer: true })).id;
    return this.db.forTenant(a.tenantId, async (tx) => {
      const c = (await tx.query(`SELECT name, is_active FROM contacts WHERE id=$1`, [contactId]))
        .rows[0];
      if (!c?.is_active) throw fail('CONTACT_NOT_FOUND', 404, 'That person was not found');
      if ((await tx.query(`SELECT 1 FROM coop_members WHERE contact_id=$1`, [contactId])).rowCount)
        throw fail('ALREADY_A_MEMBER', 409, `${c.name} is already registered as a member`);
      if (
        i.number &&
        (await tx.query(`SELECT 1 FROM coop_members WHERE number=$1`, [i.number])).rowCount
      )
        throw fail('NUMBER_TAKEN', 409, `Member number ${i.number} is already used`);
      const id = randomUUID();
      const number = i.number ?? (await nextNumber(tx, a.tenantId, 'coop_member', 'MEM-'));
      await tx.query(
        `INSERT INTO coop_members (id, tenant_id, contact_id, number, joined_on, created_by) VALUES ($1,$2,$3,$4,$5,$6)`,
        [id, a.tenantId, contactId, number, i.joinedOn, a.userId],
      );
      await this.log(tx, 'member_added', 'member', id, `${c.name} joined as member ${number}`);
      return this.memberIn(tx, id);
    });
  }

  /** A member leaves once nothing is held for them. */
  async leave(a: Actor, id: string, leftOn: string) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      await this.lock(tx, a);
      const m = (await this.members(tx, id))[0];
      if (!m) throw fail('MEMBER_NOT_FOUND', 404, 'Member not found');
      if (m.leftOn) throw fail('ALREADY_LEFT', 409, `${m.name} has already left`);
      if (leftOn < m.joinedOn || leftOn > this.today())
        throw fail('INVALID_DATE', 422, 'The date must be between joining and today');
      // welfare is given to the pool, so it does not hold a member back
      if (POTS.some((p) => p !== 'welfare' && p !== 'ajo' && m.balances[p] !== '0'))
        throw fail('MONEY_HELD', 409, `Give ${m.name} back what you hold for them first`);
      const ajo = (await this.groups(tx)).find((g) =>
        g.rounds.some(
          (r) =>
            r.unpaid.some((u) => u.memberId === id) || (r.memberId === id && r.paidOut !== g.pot),
        ),
      );
      if (ajo) throw fail('AJO_RUNNING', 409, `${m.name} is still part of ${ajo.name}`);
      await tx.query(`UPDATE coop_members SET left_on=$2 WHERE id=$1`, [id, leftOn]);
      await this.log(tx, 'member_left', 'member', id, `${m.name} left on ${leftOn}`);
      return this.memberIn(tx, id);
    });
  }

  // ------------------------------------------------------------------ money

  private potKey(pot: CoopPot, sharesRefundable: boolean): LaterMapping {
    if (pot === 'shares') return sharesRefundable ? 'COOP_REFUNDABLE' : 'COOP_SHARES';
    return (
      {
        contributions: 'COOP_REFUNDABLE',
        savings: 'COOP_SAVINGS',
        welfare: 'COOP_WELFARE',
        ajo: 'COOP_AJO',
        surplus: 'COOP_SURPLUS_DUE',
      } as const
    )[pot];
  }

  /** Nothing can hold less than nothing: not a member's pot, the welfare pool, or a round of an Ajo. */
  private async assertHeld(tx: Tx, memberId: string, ajo?: { groupId: string; round: number }) {
    const pots = await this.pots(tx);
    const own = pots.get(memberId)!;
    for (const p of ['shares', 'contributions', 'savings', 'surplus'] as const)
      if (own[p] < 0n)
        throw fail('MORE_THAN_HELD', 409, 'That is more than is held for this member');
    if ([...pots.values()].reduce((s, x) => s + x.welfare, 0n) < 0n)
      throw fail('MORE_THAN_HELD', 409, 'That is more than the welfare money held');
    const aside = BigInt(
      (
        await tx.query(
          `SELECT COALESCE(SUM(set_aside), 0) AS v FROM coop_goals WHERE member_id=$1 AND is_open`,
          [memberId],
        )
      ).rows[0].v,
    );
    if (own.savings < aside)
      throw fail(
        'SET_ASIDE',
        409,
        'Part of these savings is set aside for a goal. Lower the goal first',
      );
    if (ajo) {
      const round = (await this.groups(tx, ajo.groupId))[0]!.rounds[ajo.round - 1]!;
      if (BigInt(round.paidOut) > BigInt(round.collected))
        throw fail('MORE_THAN_HELD', 409, 'That is more than was collected for this round');
    }
  }

  async pay(a: Actor, i: z.infer<typeof coopPaymentSchema>) {
    const rule = COOP_PAYMENTS[i.kind];
    const amount = BigInt(i.amount);
    if (amount <= 0n) throw fail('INVALID_AMOUNT', 422, 'The amount must be above zero');
    if (i.date > this.today()) throw fail('DATE_IN_FUTURE', 422, 'Choose today or an earlier date');
    const isWithdrawal =
      !i.alreadyInBooks &&
      (i.kind === 'savings_out' || i.kind === 'shares_back' || i.kind === 'contribution_back');
    if (isWithdrawal) {
      return this.requests.submit(a, 'cooperative_withdrawal', i, {
        title: `${rule.label}`,
        amount,
      });
    }
    return this.db.forTenant(a.tenantId, (tx) => this.payIn(tx, a, i));
  }

  private async payIn(tx: Tx, a: Actor, i: z.infer<typeof coopPaymentSchema>) {
    const rule = COOP_PAYMENTS[i.kind];
    const amount = BigInt(i.amount);
    await this.lock(tx, a);
    const m = (await this.members(tx, i.memberId))[0];
    if (!m) throw fail('MEMBER_NOT_FOUND', 404, 'Member not found');
    if (m.leftOn) throw fail('MEMBER_LEFT', 409, `${m.name} has left the cooperative`);
    const settings = await this.settings(tx);
    if (rule.pot === 'shares') {
      if (!settings)
        throw fail(
          'NO_SHARE_RULES',
          409,
          'First say what a share costs and whether it is given back',
        );
      if (!i.alreadyInBooks && amount % BigInt(settings.sharePrice) !== 0n)
        throw fail('PART_SHARE', 422, 'Shares are bought and given back whole');
    }
    if (i.groupId) {
      const g = (await this.groups(tx, i.groupId))[0];
      if (!g) throw fail('GROUP_NOT_FOUND', 404, 'Ajo group not found');
      const r = g.rounds[i.round! - 1];
      if (!r) throw fail('NO_SUCH_ROUND', 422, `${g.name} has ${g.rounds.length} rounds`);
      if (i.kind === 'ajo_payout' && r.memberId !== m.id)
        throw fail('NOT_THEIR_TURN', 409, `${r.member} collects round ${r.round}, not ${m.name}`);
      if (i.kind === 'ajo') {
        const left = r.unpaid.find((u) => u.memberId === m.id)?.amount ?? '0';
        if (!g.rounds.some((x) => x.memberId === m.id))
          throw fail('NOT_IN_GROUP', 409, `${m.name} is not in ${g.name}`);
        if (amount > BigInt(left))
          throw fail('TOO_MUCH', 409, `${m.name} owes ${formatNaira(left)} for round ${r.round}`);
      }
    }
    const id = randomUUID();
    const number = await nextNumber(tx, a.tenantId, 'coop_payment', 'COP-');
    let entryId: string | null = null;
    if (!i.alreadyInBooks) {
      const key: LaterMapping = rule.pot
        ? this.potKey(rule.pot, settings?.sharesRefundable ?? false)
        : 'COOP_FEES';
      await ensureMapped(tx, a.tenantId, [key]);
      const cash = holding(i.method, await bankCodeFor(tx, i.method, i.bankAccountId));
      const theirs = { accountKey: key, contactId: m.contactId };
      const entry = await this.posting.post(tx, a.tenantId, {
        entryDate: i.date,
        sourceType: 'coop_payment',
        sourceId: id,
        currency: 'NGN',
        memo: `${rule.label} ${number}, ${m.name}`,
        postedBy: a.userId,
        journalType: 'J36',
        lines: rule.out
          ? [
              { ...theirs, debit: amount },
              { ...cash, credit: amount },
            ]
          : [
              { ...cash, debit: amount },
              { ...theirs, credit: amount },
            ],
      });
      entryId = entry.id;
    }
    await tx.query(
      `INSERT INTO coop_payments (id, tenant_id, number, member_id, kind, paid_date, amount, group_id, round, method, bank_account_id, reference, note, entry_id, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
      [
        id,
        a.tenantId,
        number,
        m.id,
        i.kind,
        i.date,
        amount.toString(),
        i.groupId ?? null,
        i.round ?? null,
        i.alreadyInBooks ? null : i.method,
        i.alreadyInBooks ? null : (i.bankAccountId ?? null),
        i.reference ?? null,
        i.note ?? null,
        entryId,
        a.userId,
      ],
    );
    if (rule.out)
      await this.assertHeld(
        tx,
        m.id,
        i.groupId ? { groupId: i.groupId, round: i.round! } : undefined,
      );
    await this.log(tx, i.kind, 'payment', id, `${rule.label} ${number} for ${m.name}`);
    return (await this.payments(tx, 'p.id = $1', [id]))[0]!;
  }

  async reversePayment(a: Actor, id: string, reason: string) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      await this.lock(tx, a);
      const p = (await tx.query(`SELECT * FROM coop_payments WHERE id=$1 FOR UPDATE`, [id]))
        .rows[0];
      if (!p) throw fail('PAYMENT_NOT_FOUND', 404, 'Payment not found');
      if (p.status === 'reversed')
        throw fail('ALREADY_REVERSED', 409, 'This payment has already been reversed');
      const rev = p.entry_id
        ? await this.posting.reverse(tx, a.tenantId, p.entry_id, {
            entryDate: this.today(),
            memo: `Reversal of ${p.number}: ${reason}`,
            postedBy: a.userId,
          })
        : null;
      await tx.query(
        `UPDATE coop_payments SET status='reversed', reversal_entry_id=$2, reversal_reason=$3 WHERE id=$1`,
        [id, rev?.id ?? null, reason],
      );
      await this.assertHeld(
        tx,
        p.member_id,
        p.group_id ? { groupId: p.group_id, round: p.round } : undefined,
      );
      await this.log(tx, 'payment_reversed', 'payment', id, `${p.number} reversed: ${reason}`);
      return (await this.payments(tx, 'p.id = $1', [id]))[0]!;
    });
  }

  // ------------------------------------------------------------------ goals and Ajo

  async addGoal(a: Actor, memberId: string, i: z.infer<typeof coopGoalSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      await this.lock(tx, a);
      if (BigInt(i.target) <= 0n) throw fail('INVALID_AMOUNT', 422, 'Enter what the goal needs');
      await this.memberIn(tx, memberId);
      const id = randomUUID();
      await tx.query(
        `INSERT INTO coop_goals (id, tenant_id, member_id, name, target, set_aside, by_date) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [id, a.tenantId, memberId, i.name, i.target, i.setAside, i.byDate],
      );
      await this.assertHeld(tx, memberId);
      await this.log(tx, 'goal_added', 'goal', id, `Savings goal ${i.name}`);
      return this.memberIn(tx, memberId);
    });
  }
  async updateGoal(a: Actor, id: string, i: z.infer<typeof coopGoalUpdateSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      await this.lock(tx, a);
      const g = (
        await tx.query(
          `UPDATE coop_goals SET set_aside = COALESCE($2, set_aside), is_open = COALESCE($3, is_open) WHERE id=$1 RETURNING member_id, name`,
          [id, i.setAside ?? null, i.isOpen ?? null],
        )
      ).rows[0];
      if (!g) throw fail('GOAL_NOT_FOUND', 404, 'Goal not found');
      await this.assertHeld(tx, g.member_id);
      await this.log(tx, 'goal_changed', 'goal', id, `Savings goal ${g.name} changed`);
      return this.memberIn(tx, g.member_id);
    });
  }

  async addGroup(a: Actor, i: z.infer<typeof coopGroupSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      if (BigInt(i.amount) <= 0n) throw fail('INVALID_AMOUNT', 422, 'Enter what each member pays');
      const known = await tx.query(
        `SELECT id FROM coop_members WHERE id = ANY($1::uuid[]) AND left_on IS NULL`,
        [i.memberIds],
      );
      if (known.rowCount !== i.memberIds.length)
        throw fail('MEMBER_NOT_FOUND', 404, 'One of the members was not found or has left');
      const id = randomUUID();
      await tx.query(
        `INSERT INTO coop_groups (id, tenant_id, name, amount, every, starts_on, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [id, a.tenantId, i.name, i.amount, i.every, i.startsOn, a.userId],
      );
      await tx.query(
        `INSERT INTO coop_group_members (tenant_id, group_id, member_id, turn) SELECT $1, $2, m, n FROM unnest($3::uuid[]) WITH ORDINALITY AS x(m, n)`,
        [a.tenantId, id, i.memberIds],
      );
      await this.log(
        tx,
        'group_added',
        'group',
        id,
        `Ajo ${i.name}, ${i.memberIds.length} members`,
      );
      return (await this.groups(tx, id))[0]!;
    });
  }

  // ------------------------------------------------------------------ sharing the surplus

  async askDistribution(a: Actor, i: z.infer<typeof coopDistributionSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      await this.lock(tx, a);
      const total = BigInt(i.total);
      if (total <= 0n) throw fail('INVALID_AMOUNT', 422, 'The amount must be above zero');
      if (i.asOf > this.today())
        throw fail('DATE_IN_FUTURE', 422, 'Choose today or an earlier date');
      if ((await tx.query(`SELECT 1 FROM coop_distributions WHERE status='requested'`)).rowCount)
        throw fail('ONE_WAITING', 409, 'A share of surplus is already waiting for approval');
      await this.assertSurplus(tx, i.asOf, total);
      const weights = (
        await tx.query(
          i.basis === 'purchases'
            ? `SELECT m.id, GREATEST(COALESCE((SELECT SUM(i.net_total) FROM sales_invoices i WHERE i.contact_id = m.contact_id AND i.status = 'issued'
                   AND i.issue_date BETWEEN date_trunc('year', $1::date) AND $1::date), 0)
                 - COALESCE((SELECT SUM(n.net_total) FROM credit_notes n WHERE n.contact_id = m.contact_id AND n.status = 'issued'
                   AND n.issue_date BETWEEN date_trunc('year', $1::date) AND $1::date), 0), 0)::text AS w
                 FROM coop_members m WHERE m.joined_on <= $1::date AND (m.left_on IS NULL OR m.left_on > $1::date) ORDER BY m.number`
            : i.basis === 'shares'
              ? `SELECT m.id, COALESCE((SELECT SUM(CASE WHEN p.kind = 'shares' THEN p.amount ELSE -p.amount END) FROM coop_payments p
                   WHERE p.member_id = m.id AND p.status = 'posted' AND p.kind IN ('shares','shares_back') AND p.paid_date <= $1::date), 0)::text AS w
                 FROM coop_members m WHERE m.joined_on <= $1::date AND (m.left_on IS NULL OR m.left_on > $1::date) ORDER BY m.number`
              : `SELECT m.id, '1' AS w FROM coop_members m WHERE m.joined_on <= $1::date AND (m.left_on IS NULL OR m.left_on > $1::date) ORDER BY m.number`,
          [i.asOf],
        )
      ).rows
        .map((x) => ({ id: x.id as string, w: BigInt(x.w) }))
        .filter((x) => x.w > 0n);
      const parts = spreadByWeight(
        total,
        weights.map((x) => x.w),
      );
      const lines = weights
        .map((x, n) => ({ ...x, amount: parts[n]! }))
        .filter((x) => x.amount > 0n);
      if (!lines.length)
        throw fail('NOBODY_TO_PAY', 409, 'No member has anything to share by on that date');
      const id = randomUUID();
      const number = await nextNumber(tx, a.tenantId, 'coop_distribution', 'SUR-');
      await tx.query(
        `INSERT INTO coop_distributions (id, tenant_id, number, as_of, basis, total, status, requested_by) VALUES ($1,$2,$3,$4,$5,$6,'requested',$7)`,
        [id, a.tenantId, number, i.asOf, i.basis, total.toString(), a.userId],
      );
      for (const l of lines)
        await tx.query(
          `INSERT INTO coop_distribution_lines (tenant_id, distribution_id, member_id, weight, amount) VALUES ($1,$2,$3,$4,$5)`,
          [a.tenantId, id, l.id, l.w.toString(), l.amount.toString()],
        );
      await this.log(tx, 'surplus_requested', 'distribution', id, `${number} waits for approval`);
      return (await this.distributions(tx, id))[0]!;
    });
  }

  private async assertSurplus(tx: Tx, asOf: string, total: bigint) {
    const { kept, retained } = await this.surplus(tx, asOf);
    if (total > kept + retained)
      throw fail(
        'NOT_ENOUGH_SURPLUS',
        409,
        'That is more than the surplus of the years already closed. Close the year first, or share less',
      );
    // what was kept as surplus goes first, then profit brought forward
    const fromKept = kept <= 0n ? 0n : kept < total ? kept : total;
    return { fromKept, fromRetained: total - fromKept };
  }

  async decide(a: Actor, id: string, i: z.infer<typeof decisionSchema>) {
    const approve = i.decision === 'approved';
    return this.db.forTenant(a.tenantId, async (tx) => {
      await this.lock(tx, a);
      const d = (
        await tx.query(
          `SELECT *, as_of::text AS d FROM coop_distributions WHERE id=$1 FOR UPDATE`,
          [id],
        )
      ).rows[0];
      if (!d) throw fail('NOT_FOUND', 404, 'Share of surplus not found');
      if (d.status !== 'requested') throw fail('NOT_WAITING', 409, `${d.number} is not waiting`);
      let entryId: string | null = null;
      if (approve) {
        await assertSecondPerson(tx, a.userId, d.requested_by);
        await ensureMapped(tx, a.tenantId, [
          'COOP_SURPLUS',
          'COOP_SURPLUS_DUE',
          'RETAINED_EARNINGS',
        ]);
        const { fromKept, fromRetained } = await this.assertSurplus(tx, d.d, BigInt(d.total));
        const members = (
          await tx.query(
            `SELECT m.contact_id, l.amount FROM coop_distribution_lines l JOIN coop_members m ON m.id = l.member_id WHERE l.distribution_id=$1`,
            [id],
          )
        ).rows;
        const lines: PostingLine[] = [
          ...(fromKept > 0n ? [{ accountKey: 'COOP_SURPLUS', debit: fromKept }] : []),
          ...(fromRetained > 0n ? [{ accountKey: 'RETAINED_EARNINGS', debit: fromRetained }] : []),
          ...members.map((m) => ({
            accountKey: 'COOP_SURPLUS_DUE',
            credit: BigInt(m.amount),
            contactId: m.contact_id as string,
          })),
        ];
        entryId = (
          await this.posting.post(tx, a.tenantId, {
            entryDate: d.d,
            sourceType: 'coop_distribution',
            sourceId: id,
            currency: 'NGN',
            memo: `Surplus shared among members ${d.number}`,
            postedBy: a.userId,
            journalType: 'J36',
            lines,
          })
        ).id;
      }
      await tx.query(
        `UPDATE coop_distributions SET status=$2, entry_id=$3, decided_by=$4, decided_at=$5, decision_note=$6 WHERE id=$1`,
        [
          id,
          approve ? 'posted' : 'rejected',
          entryId,
          a.userId,
          this.clock.now().toISOString(),
          i.note ?? null,
        ],
      );
      await this.log(
        tx,
        approve ? 'surplus_approved' : 'surplus_rejected',
        'distribution',
        id,
        `${d.number} ${approve ? 'approved' : 'rejected'}`,
      );
      return (await this.distributions(tx, id))[0]!;
    });
  }

  async reverseDistribution(a: Actor, id: string, reason: string) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      await this.lock(tx, a);
      const d = (await tx.query(`SELECT * FROM coop_distributions WHERE id=$1 FOR UPDATE`, [id]))
        .rows[0];
      if (!d) throw fail('NOT_FOUND', 404, 'Share of surplus not found');
      if (d.status !== 'posted') throw fail('NOT_POSTED', 409, `${d.number} is not recorded`);
      const rev = await this.posting.reverse(tx, a.tenantId, d.entry_id, {
        entryDate: this.today(),
        memo: `Reversal of ${d.number}: ${reason}`,
        postedBy: a.userId,
      });
      await tx.query(
        `UPDATE coop_distributions SET status='reversed', reversal_entry_id=$2, reversal_reason=$3 WHERE id=$1`,
        [id, rev.id, reason],
      );
      if ([...(await this.pots(tx)).values()].some((p) => p.surplus < 0n))
        throw fail(
          'ALREADY_PAID',
          409,
          'A member has been paid from it. Reverse that payment first',
        );
      await this.log(tx, 'surplus_reversed', 'distribution', id, `${d.number} reversed: ${reason}`);
      return (await this.distributions(tx, id))[0]!;
    });
  }

  // ------------------------------------------------------------------ buying together

  async addOrder(a: Actor, i: z.infer<typeof coopOrderSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      if (BigInt(i.unitPrice) <= 0n) throw fail('INVALID_AMOUNT', 422, 'Enter the price of one');
      if (
        i.itemId &&
        !(await tx.query(`SELECT 1 FROM items WHERE id=$1 AND is_active`, [i.itemId])).rowCount
      )
        throw fail('ITEM_NOT_FOUND', 404, 'Item not found');
      const id = randomUUID();
      const number = await nextNumber(tx, a.tenantId, 'coop_order', 'GRP-');
      await tx.query(
        `INSERT INTO coop_orders (id, tenant_id, number, title, unit_price, tax_rate_bp, item_id, closes_on, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          id,
          a.tenantId,
          number,
          i.title,
          i.unitPrice,
          i.taxRateBp,
          i.itemId ?? null,
          i.closesOn,
          a.userId,
        ],
      );
      await this.log(tx, 'order_opened', 'order', id, `Group order ${number}: ${i.title}`);
      return (await this.orders(tx, id))[0]!;
    });
  }
  private async openOrder(tx: Tx, id: string) {
    const o = (await tx.query(`SELECT * FROM coop_orders WHERE id=$1 FOR UPDATE`, [id])).rows[0];
    if (!o) throw fail('ORDER_NOT_FOUND', 404, 'Group order not found');
    if (o.status !== 'open') throw fail('ORDER_CLOSED', 409, `${o.number} is already closed`);
    return o;
  }
  async setOrderLines(a: Actor, id: string, i: z.infer<typeof coopOrderLinesSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const o = await this.openOrder(tx, id);
      const known = await tx.query(
        `SELECT 1 FROM coop_members WHERE id = ANY($1::uuid[]) AND left_on IS NULL`,
        [i.lines.map((l) => l.memberId)],
      );
      if (known.rowCount !== i.lines.length)
        throw fail('MEMBER_NOT_FOUND', 404, 'One of the members was not found or has left');
      await tx.query(`DELETE FROM coop_order_lines WHERE order_id=$1`, [id]);
      for (const l of i.lines) {
        const milli = toMilli(l.quantity);
        if (milli <= 0n) throw fail('INVALID_QUANTITY', 422, 'Quantities must be above zero');
        await tx.query(
          `INSERT INTO coop_order_lines (tenant_id, order_id, member_id, quantity_milli) VALUES ($1,$2,$3,$4)`,
          [a.tenantId, id, l.memberId, milli.toString()],
        );
      }
      await this.log(tx, 'order_changed', 'order', id, `${o.number}: ${i.lines.length} members`);
      return (await this.orders(tx, id))[0]!;
    });
  }
  /** One draft invoice for each member; the supplier's bill is recorded like any other. */
  async invoiceOrder(a: Actor, id: string) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const o = await this.openOrder(tx, id);
      const lines = (
        await tx.query(
          `SELECT l.*, m.contact_id FROM coop_order_lines l JOIN coop_members m ON m.id = l.member_id WHERE l.order_id=$1 ORDER BY m.contact_id`,
          [id],
        )
      ).rows;
      if (!lines.length) throw fail('NOTHING_ORDERED', 409, 'No member has ordered anything yet');
      const today = this.today();
      for (const l of lines) {
        const inv = await this.sales.createDraftIn(tx, a, {
          contactId: l.contact_id,
          issueDate: today,
          notes: `Group order ${o.number}`,
          lines: [
            {
              description: o.title,
              quantity: (Number(l.quantity_milli) / 1000).toString(),
              unitPrice: String(o.unit_price),
              taxRateBp: o.tax_rate_bp,
              ...(o.item_id ? { itemId: o.item_id } : {}),
            },
          ],
        });
        await tx.query(
          `UPDATE coop_order_lines SET invoice_id=$3 WHERE order_id=$1 AND member_id=$2`,
          [id, l.member_id, inv.id],
        );
      }
      await tx.query(`UPDATE coop_orders SET status='invoiced' WHERE id=$1`, [id]);
      await this.log(
        tx,
        'order_invoiced',
        'order',
        id,
        `${o.number}: ${lines.length} draft invoices`,
      );
      return (await this.orders(tx, id))[0]!;
    });
  }
  async cancelOrder(a: Actor, id: string, reason: string) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const o = await this.openOrder(tx, id);
      await tx.query(`UPDATE coop_orders SET status='cancelled' WHERE id=$1`, [id]);
      await this.log(tx, 'order_cancelled', 'order', id, `${o.number} cancelled: ${reason}`);
      return (await this.orders(tx, id))[0]!;
    });
  }
}
