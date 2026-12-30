import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type {
  agentCustomersSchema,
  CommissionBasis,
  commissionPaymentSchema,
  commissionRateSchema,
  decisionSchema,
} from '@barakah/contracts';
import type { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { Clock } from '../common/clock.js';
import type { PostingLine } from '../core/ledger/domain/posting.js';
import { PostingEngine } from '../core/ledger/posting.engine.js';
import { DbService, type Tx } from '../db/db.service.js';
import { assertSecondPerson } from './adjustments.service.js';
import { holding } from './sales.logic.js';
import { bankCodeFor, ensureMapped, fail, lagosDate, nextNumber } from './shared.js';
import { formatNaira } from '../notifications/format.js';

interface Actor {
  tenantId: string;
  userId: string;
}
interface Earned {
  invoiceId: string;
  number: string;
  userId: string | null;
  agentId: string | null;
  name: string;
  rateBp: number;
  base: bigint;
  amount: bigint;
}

/**
 * What every invoice has earned so far, less what earlier runs recorded. Working from the whole amount each time means a
 * credit note, a cancelled invoice or a returned payment takes its commission back in the next run without a rule of its own.
 */
const EARNED = `
  WITH earner AS (
    SELECT i.id, i.number, i.status, i.issue_date, i.net_total, i.total, i.sales_person_id AS user_id, NULL::uuid AS agent_id
      FROM sales_invoices i WHERE i.sales_person_id IS NOT NULL AND i.number IS NOT NULL AND i.issue_date <= $1::date
    UNION ALL
    SELECT i.id, i.number, i.status, i.issue_date, i.net_total, i.total, NULL, c.agent_id
      FROM sales_invoices i JOIN commission_agent_customers c ON c.customer_id = i.contact_id
     WHERE i.number IS NOT NULL AND i.issue_date <= $1::date
  ), rated AS (
    SELECT e.*, r.rate_bp, r.basis FROM earner e
      JOIN LATERAL (
        SELECT rate_bp, basis FROM commission_rates r
         WHERE e.issue_date >= r.starts_on AND (r.ends_on IS NULL OR e.issue_date <= r.ends_on)
           AND CASE WHEN e.agent_id IS NOT NULL THEN r.agent_id = e.agent_id
                    ELSE r.agent_id IS NULL AND (r.user_id = e.user_id OR r.user_id IS NULL) END
         ORDER BY (r.user_id IS NOT NULL) DESC, r.starts_on DESC, r.created_at DESC LIMIT 1
      ) r ON true
  ), based AS (
    SELECT r.*, cn.net AS credited, cn.total AS credited_total, COALESCE(p.paid, 0) AS paid
      FROM rated r
      LEFT JOIN LATERAL (SELECT COALESCE(SUM(net_total), 0) AS net, COALESCE(SUM(total), 0) AS total FROM credit_notes
                          WHERE invoice_id = r.id AND status = 'issued' AND issue_date <= $1::date) cn ON true
      LEFT JOIN LATERAL (SELECT SUM(a.amount) AS paid FROM allocations a JOIN receipts rc ON rc.id = a.source_id
                          WHERE a.invoice_id = r.id AND a.source_type = 'receipt' AND rc.status = 'posted' AND rc.received_date <= $1::date) p ON true
  ), target AS (
    SELECT id, number, user_id, agent_id, rate_bp,
           CASE WHEN status <> 'issued' OR net_total <= credited OR total <= credited_total THEN 0
                WHEN basis = 'invoiced' THEN net_total - credited
                ELSE ROUND((net_total - credited)::numeric * LEAST(paid, total - credited_total) / (total - credited_total)) END AS base
      FROM based
  ), before AS (
    SELECT l.invoice_id, l.user_id, l.agent_id, SUM(l.amount) AS done, MAX(l.rate_bp) AS rate_bp
      FROM commission_lines l JOIN commission_runs r ON r.id = l.run_id AND r.status = 'posted'
     GROUP BY 1, 2, 3
  )
  SELECT COALESCE(t.id, b.invoice_id) AS invoice_id, i.number, COALESCE(t.user_id, b.user_id) AS user_id,
         COALESCE(t.agent_id, b.agent_id) AS agent_id, COALESCE(t.rate_bp, b.rate_bp) AS rate_bp, COALESCE(t.base, 0)::bigint AS base,
         (COALESCE(ROUND(t.base::numeric * t.rate_bp / 10000), 0) - COALESCE(b.done, 0))::bigint AS amount,
         COALESCE(u.name, c.name) AS name
    FROM target t FULL JOIN before b ON (b.invoice_id::text || COALESCE(b.user_id::text, '') || '/' || COALESCE(b.agent_id::text, ''))
                                       = (t.id::text || COALESCE(t.user_id::text, '') || '/' || COALESCE(t.agent_id::text, ''))
    JOIN sales_invoices i ON i.id = COALESCE(t.id, b.invoice_id)
    LEFT JOIN users u ON u.id = COALESCE(t.user_id, b.user_id)
    LEFT JOIN contacts c ON c.id = COALESCE(t.agent_id, b.agent_id)
   ORDER BY name, i.issue_date, i.number`;

/** Commission to sales people and outside agents: worked out from invoices, agreed by a second person, then paid. */
@Injectable()
export class CommissionService {
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(PostingEngine) private readonly posting: PostingEngine,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(Clock) private readonly clock: Clock,
  ) {}

  private async earned(tx: Tx, upTo: string): Promise<Earned[]> {
    return (await tx.query(EARNED, [upTo])).rows
      .map((x) => ({
        invoiceId: x.invoice_id as string,
        number: x.number as string,
        userId: x.user_id as string | null,
        agentId: x.agent_id as string | null,
        name: (x.name as string | null) ?? 'Former team member',
        rateBp: x.rate_bp as number,
        base: BigInt(x.base),
        amount: BigInt(x.amount),
      }))
      .filter((x) => x.amount !== 0n);
  }

  // ------------------------------------------------------------------ reading

  private async runs(tx: Tx, id?: string) {
    const r = await tx.query(
      `SELECT r.*, r.up_to::text AS d, u.name AS asked, w.name AS decided FROM commission_runs r
         LEFT JOIN users u ON u.id = r.requested_by LEFT JOIN users w ON w.id = r.decided_by
        WHERE $1::uuid IS NULL OR r.id = $1 ORDER BY r.created_at DESC LIMIT 50`,
      [id ?? null],
    );
    const lines = (
      await tx.query(
        `SELECT l.*, i.number, COALESCE(u.name, c.name, 'Former team member') AS name FROM commission_lines l
           JOIN sales_invoices i ON i.id = l.invoice_id LEFT JOIN users u ON u.id = l.user_id LEFT JOIN contacts c ON c.id = l.agent_id
          WHERE l.run_id = ANY($1::uuid[]) ORDER BY name, i.number`,
        [r.rows.map((x) => x.id)],
      )
    ).rows;
    return r.rows.map((x) => ({
      id: x.id as string,
      number: x.number as string,
      upTo: x.d as string,
      total: String(x.total),
      status: x.status as 'requested' | 'posted' | 'rejected' | 'reversed',
      requestedBy: x.asked as string | null,
      requestedById: x.requested_by as string | null,
      decidedBy: x.decided as string | null,
      note: (x.reversal_reason ?? x.decision_note) as string | null,
      entryId: x.entry_id as string | null,
      lines: lines
        .filter((l) => l.run_id === x.id)
        .map((l) => ({
          invoiceId: l.invoice_id as string,
          invoice: l.number as string,
          name: l.name as string,
          agent: l.agent_id !== null,
          rateBp: l.rate_bp as number,
          base: String(l.base),
          amount: String(l.amount),
        })),
    }));
  }

  private async balances(tx: Tx) {
    const r = await tx.query(
      `SELECT x.user_id, x.agent_id, COALESCE(u.name, c.name, 'Former team member') AS name,
              SUM(x.earned)::text AS earned, SUM(x.paid)::text AS paid, SUM(x.earned - x.paid)::text AS due
         FROM (SELECT l.user_id, l.agent_id, l.amount AS earned, 0::bigint AS paid FROM commission_lines l
                 JOIN commission_runs r ON r.id = l.run_id AND r.status = 'posted'
               UNION ALL SELECT user_id, agent_id, 0, amount FROM commission_payments WHERE status = 'posted') x
         LEFT JOIN users u ON u.id = x.user_id LEFT JOIN contacts c ON c.id = x.agent_id
        GROUP BY x.user_id, x.agent_id, 3 ORDER BY 3`,
    );
    return r.rows.map((x) => ({
      userId: x.user_id as string | null,
      agentId: x.agent_id as string | null,
      name: x.name as string,
      earned: x.earned as string,
      paid: x.paid as string,
      due: x.due as string,
    }));
  }

  private async payments(tx: Tx, id?: string) {
    const r = await tx.query(
      `SELECT p.*, p.paid_date::text AS d, COALESCE(u.name, c.name, 'Former team member') AS name FROM commission_payments p
         LEFT JOIN users u ON u.id = p.user_id LEFT JOIN contacts c ON c.id = p.agent_id
        WHERE $1::uuid IS NULL OR p.id = $1 ORDER BY p.paid_date DESC, p.created_at DESC LIMIT 100`,
      [id ?? null],
    );
    return r.rows.map((x) => ({
      id: x.id as string,
      number: x.number as string,
      name: x.name as string,
      date: x.d as string,
      amount: String(x.amount),
      wht: String(x.wht),
      method: x.method as string,
      reference: x.reference as string | null,
      status: x.status as 'posted' | 'reversed',
      reversalReason: x.reversal_reason as string | null,
      entryId: x.entry_id as string,
    }));
  }

  overview(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const rates = await tx.query(
        `SELECT r.*, r.starts_on::text AS s, r.ends_on::text AS e, COALESCE(u.name, c.name) AS name FROM commission_rates r
           LEFT JOIN users u ON u.id = r.user_id LEFT JOIN contacts c ON c.id = r.agent_id
          ORDER BY (r.ends_on IS NOT NULL), name NULLS FIRST, r.starts_on DESC LIMIT 200`,
      );
      const brought = await tx.query(
        `SELECT x.agent_id, a.name AS agent, x.customer_id, c.name AS customer FROM commission_agent_customers x
           JOIN contacts a ON a.id = x.agent_id JOIN contacts c ON c.id = x.customer_id ORDER BY a.name, c.name`,
      );
      const today = lagosDate(this.clock.now());
      return {
        rates: rates.rows.map((x) => ({
          id: x.id as string,
          userId: x.user_id as string | null,
          agentId: x.agent_id as string | null,
          name: (x.name as string | null) ?? 'Everyone who makes sales',
          rateBp: x.rate_bp as number,
          basis: x.basis as CommissionBasis,
          startsOn: x.s as string,
          endsOn: x.e as string | null,
        })),
        agentCustomers: brought.rows.map((x) => ({
          agentId: x.agent_id as string,
          agent: x.agent as string,
          customerId: x.customer_id as string,
          customer: x.customer as string,
        })),
        waiting: (await this.earned(tx, today)).reduce((s, l) => s + l.amount, 0n).toString(),
        balances: await this.balances(tx),
        runs: await this.runs(tx),
        payments: await this.payments(tx),
      };
    });
  }

  // ------------------------------------------------------------------ rates

  private async lastRun(tx: Tx): Promise<string | null> {
    return (
      await tx.query(
        `SELECT MAX(up_to)::text AS d FROM commission_runs WHERE status IN ('posted','requested')`,
      )
    ).rows[0].d as string | null;
  }

  async addRate(a: Actor, i: z.infer<typeof commissionRateSchema>) {
    await this.db.forTenant(a.tenantId, async (tx) => {
      const who = i.userId
        ? (
            await tx.query(
              `SELECT u.name FROM tenant_users t JOIN users u ON u.id = t.user_id WHERE t.user_id=$1 AND t.status='active'`,
              [i.userId],
            )
          ).rows[0]
        : i.agentId
          ? (await tx.query(`SELECT name FROM contacts WHERE id=$1 AND is_active`, [i.agentId]))
              .rows[0]
          : { name: 'everyone who makes sales' };
      if (!who) throw fail('EARNER_NOT_FOUND', 404, 'That person was not found');
      const same = `user_id IS NOT DISTINCT FROM $1::uuid AND agent_id IS NOT DISTINCT FROM $2::uuid`;
      const mine = [i.userId ?? null, i.agentId ?? null];
      const last = await this.lastRun(tx);
      if (last && i.startsOn <= last)
        throw fail(
          'RATE_TOO_EARLY',
          422,
          `Commission is already worked out up to ${last}, so a new rate starts after that`,
        );
      const later = await tx.query(
        `SELECT 1 FROM commission_rates WHERE ${same} AND starts_on >= $3::date AND (ends_on IS NULL OR ends_on >= starts_on)`,
        [...mine, i.startsOn],
      );
      if (later.rowCount)
        throw fail('RATE_OVERLAPS', 409, 'There is already a rate from that date or later');
      await tx.query(
        `UPDATE commission_rates SET ends_on = $3::date - 1 WHERE ${same} AND (ends_on IS NULL OR ends_on >= $3::date)`,
        [...mine, i.startsOn],
      );
      const id = randomUUID();
      await tx.query(
        `INSERT INTO commission_rates (id, tenant_id, user_id, agent_id, rate_bp, basis, starts_on, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [id, a.tenantId, ...mine, i.rateBp, i.basis, i.startsOn, a.userId],
      );
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'commission_rate_added',
        category: 'financial',
        entityType: 'commission_rate',
        entityId: id,
        summary: `Commission of ${i.rateBp / 100}% for ${who.name} from ${i.startsOn}`,
      });
    });
    return this.overview(a.tenantId);
  }

  async endRate(a: Actor, id: string, endsOn: string) {
    await this.db.forTenant(a.tenantId, async (tx) => {
      const r = (
        await tx.query(
          `SELECT starts_on::text AS s, ends_on FROM commission_rates WHERE id=$1 FOR UPDATE`,
          [id],
        )
      ).rows[0];
      if (!r) throw fail('RATE_NOT_FOUND', 404, 'Rate not found');
      if (r.ends_on) throw fail('RATE_ENDED', 409, 'This rate has already ended');
      const last = await this.lastRun(tx);
      if (endsOn < r.s || (last && endsOn < last))
        throw fail(
          'END_TOO_EARLY',
          422,
          `The rate can end on ${last && last > r.s ? last : r.s} at the earliest`,
        );
      await tx.query(`UPDATE commission_rates SET ends_on=$2 WHERE id=$1`, [id, endsOn]);
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'commission_rate_ended',
        category: 'financial',
        entityType: 'commission_rate',
        entityId: id,
        summary: `Commission rate ends on ${endsOn}`,
      });
    });
    return this.overview(a.tenantId);
  }

  /** Sets which customers an agent brought. Taking a customer from another agent moves what they earn from now on. */
  async setCustomers(a: Actor, agentId: string, i: z.infer<typeof agentCustomersSchema>) {
    await this.db.forTenant(a.tenantId, async (tx) => {
      const ids = [...new Set(i.customerIds)];
      if (!(await tx.query(`SELECT 1 FROM contacts WHERE id=$1`, [agentId])).rowCount)
        throw fail('EARNER_NOT_FOUND', 404, 'That agent was not found');
      if (ids.includes(agentId))
        throw fail('AGENT_IS_CUSTOMER', 422, 'An agent does not earn on their own purchases');
      const known = await tx.query(
        `SELECT id FROM contacts WHERE id = ANY($1::uuid[]) AND is_customer AND NOT is_walk_in`,
        [ids],
      );
      if (known.rowCount !== ids.length)
        throw fail('CUSTOMER_NOT_FOUND', 404, 'One of the customers was not found');
      const taken = await tx.query(
        `SELECT c.name, g.name AS agent FROM commission_agent_customers x JOIN contacts c ON c.id = x.customer_id JOIN contacts g ON g.id = x.agent_id
          WHERE x.customer_id = ANY($1::uuid[]) AND x.agent_id <> $2 LIMIT 1`,
        [ids, agentId],
      );
      if (taken.rowCount)
        throw fail(
          'CUSTOMER_HAS_AGENT',
          409,
          `${taken.rows[0].name} already belongs to ${taken.rows[0].agent}. Remove them there first`,
        );
      // what an invoice earned stays with the agent who had the customer when it was worked out
      const earned = await tx.query(
        `SELECT c.name FROM commission_agent_customers x JOIN contacts c ON c.id = x.customer_id
          WHERE x.agent_id = $1 AND NOT x.customer_id = ANY($2::uuid[]) AND EXISTS (
            SELECT 1 FROM commission_lines l JOIN commission_runs r ON r.id = l.run_id AND r.status IN ('posted','requested')
              JOIN sales_invoices i ON i.id = l.invoice_id WHERE l.agent_id = x.agent_id AND i.contact_id = x.customer_id) LIMIT 1`,
        [agentId, ids],
      );
      if (earned.rowCount)
        throw fail(
          'CUSTOMER_EARNED',
          409,
          `Commission has already been recorded on ${earned.rows[0].name}. End the agent’s rate instead`,
        );
      await tx.query(
        `DELETE FROM commission_agent_customers WHERE agent_id=$1 AND NOT customer_id = ANY($2::uuid[])`,
        [agentId, ids],
      );
      await tx.query(
        `INSERT INTO commission_agent_customers (tenant_id, customer_id, agent_id) SELECT $1, x, $2 FROM unnest($3::uuid[]) x ON CONFLICT DO NOTHING`,
        [a.tenantId, agentId, ids],
      );
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'agent_customers_changed',
        category: 'financial',
        entityType: 'contact',
        entityId: agentId,
        summary: `${ids.length} customer(s) set for a commission agent`,
      });
    });
    return this.overview(a.tenantId);
  }

  // ------------------------------------------------------------------ working it out

  preview(tenantId: string, upTo: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const lines = await this.earned(tx, upTo);
      return {
        upTo,
        total: lines.reduce((s, l) => s + l.amount, 0n).toString(),
        lines: lines.map((l) => ({
          invoiceId: l.invoiceId,
          invoice: l.number,
          name: l.name,
          agent: l.agentId !== null,
          rateBp: l.rateBp,
          base: l.base.toString(),
          amount: l.amount.toString(),
        })),
      };
    });
  }

  async request(a: Actor, upTo: string) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`commission:${a.tenantId}`]);
      if (upTo > lagosDate(this.clock.now()))
        throw fail('DATE_IN_FUTURE', 422, 'Choose today or an earlier date');
      if ((await tx.query(`SELECT 1 FROM commission_runs WHERE status='requested'`)).rowCount)
        throw fail('RUN_WAITING', 409, 'Commission is already waiting for approval');
      const last = await this.lastRun(tx);
      if (last && upTo < last)
        throw fail('RUN_TOO_EARLY', 422, `Commission is already worked out up to ${last}`);
      const lines = await this.earned(tx, upTo);
      if (!lines.length) throw fail('NOTHING_EARNED', 409, 'There is no new commission to record');
      const id = randomUUID();
      const number = await nextNumber(tx, a.tenantId, 'commission_run', 'COM-');
      const total = lines.reduce((s, l) => s + l.amount, 0n);
      await tx.query(
        `INSERT INTO commission_runs (id, tenant_id, number, up_to, total, status, requested_by) VALUES ($1,$2,$3,$4,$5,'requested',$6)`,
        [id, a.tenantId, number, upTo, total.toString(), a.userId],
      );
      for (const l of lines)
        await tx.query(
          `INSERT INTO commission_lines (id, tenant_id, run_id, invoice_id, user_id, agent_id, rate_bp, base, amount) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [
            randomUUID(),
            a.tenantId,
            id,
            l.invoiceId,
            l.userId,
            l.agentId,
            l.rateBp,
            l.base.toString(),
            l.amount.toString(),
          ],
        );
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'commission_worked_out',
        category: 'financial',
        entityType: 'commission_run',
        entityId: id,
        summary: `Commission ${number} up to ${upTo}, waiting for approval`,
        changes: { total: { from: null, to: total.toString() } },
      });
      return (await this.runs(tx, id))[0]!;
    });
  }

  async decide(a: Actor, id: string, i: z.infer<typeof decisionSchema>) {
    const approve = i.decision === 'approved';
    return this.db.forTenant(a.tenantId, async (tx) => {
      const r = (
        await tx.query(`SELECT *, up_to::text AS d FROM commission_runs WHERE id=$1 FOR UPDATE`, [
          id,
        ])
      ).rows[0];
      if (!r) throw fail('RUN_NOT_FOUND', 404, 'Commission not found');
      if (r.status !== 'requested') throw fail('NOT_WAITING', 409, `${r.number} is not waiting`);
      let entryId: string | null = null;
      if (approve) {
        await assertSecondPerson(tx, a.userId, r.requested_by);
        await ensureMapped(tx, a.tenantId, [
          'COMMISSION_PAYABLE',
          'SALES_COMMISSION',
          'AGENT_COMMISSION',
        ]);
        const sums = (
          await tx.query(
            `SELECT (agent_id IS NOT NULL) AS agent, agent_id, SUM(amount)::bigint AS amount FROM commission_lines WHERE run_id=$1 GROUP BY 1, 2`,
            [id],
          )
        ).rows;
        const lines: PostingLine[] = [];
        for (const x of sums) {
          const v = BigInt(x.amount);
          if (v === 0n) continue;
          const abs = v < 0n ? -v : v;
          const own = { contactId: (x.agent_id as string | null) ?? undefined };
          const cost = { accountKey: x.agent ? 'AGENT_COMMISSION' : 'SALES_COMMISSION', ...own };
          const owed = { accountKey: 'COMMISSION_PAYABLE', ...own };
          lines.push(
            v > 0n ? { ...cost, debit: abs } : { ...owed, debit: abs },
            v > 0n ? { ...owed, credit: abs } : { ...cost, credit: abs },
          );
        }
        if (!lines.length)
          throw fail(
            'NOTHING_TO_POST',
            409,
            'What was earned and what was taken back come to nothing. Reject this and work it out later',
          );
        const entry = await this.posting.post(tx, a.tenantId, {
          entryDate: r.d,
          sourceType: 'commission_run',
          sourceId: id,
          currency: 'NGN',
          memo: `Commission ${r.number} up to ${r.d}`,
          postedBy: a.userId,
          journalType: 'J39',
          lines,
        });
        entryId = entry.id;
      }
      await tx.query(
        `UPDATE commission_runs SET status=$2, entry_id=$3, decided_by=$4, decided_at=$5, decision_note=$6 WHERE id=$1`,
        [
          id,
          approve ? 'posted' : 'rejected',
          entryId,
          a.userId,
          this.clock.now().toISOString(),
          i.note ?? null,
        ],
      );
      await this.audit.record(tx, {
        module: 'accounting',
        action: approve ? 'commission_approved' : 'commission_rejected',
        category: 'financial',
        entityType: 'commission_run',
        entityId: id,
        summary: `Commission ${r.number} ${approve ? 'approved' : 'rejected'}`,
      });
      return (await this.runs(tx, id))[0]!;
    });
  }

  /** Only the latest one, and only while nobody has been paid more than would be left. */
  async reverseRun(a: Actor, id: string, reason: string) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`commission:${a.tenantId}`]);
      const r = (await tx.query(`SELECT * FROM commission_runs WHERE id=$1 FOR UPDATE`, [id]))
        .rows[0];
      if (!r) throw fail('RUN_NOT_FOUND', 404, 'Commission not found');
      if (r.status !== 'posted') throw fail('NOT_POSTED', 409, `${r.number} is not recorded`);
      const later = await tx.query(
        `SELECT number FROM commission_runs WHERE status IN ('posted','requested') AND id <> $1
            AND created_at > (SELECT created_at FROM commission_runs WHERE id = $1) LIMIT 1`,
        [id],
      );
      if (later.rowCount)
        throw fail('LATER_RUN', 409, `${later.rows[0].number} came after it. Undo that one first`);
      const rev = await this.posting.reverse(tx, a.tenantId, r.entry_id, {
        entryDate: lagosDate(this.clock.now()),
        memo: `Reversal of ${r.number}: ${reason}`,
        postedBy: a.userId,
      });
      await tx.query(
        `UPDATE commission_runs SET status='reversed', reversal_entry_id=$2, reversal_reason=$3 WHERE id=$1`,
        [id, rev.id, reason],
      );
      const over = (await this.balances(tx)).find((b) => BigInt(b.due) < 0n && BigInt(b.paid) > 0n);
      if (over)
        throw fail(
          'ALREADY_PAID',
          409,
          `${over.name} has been paid from it. Reverse the payment first`,
        );
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'commission_reversed',
        category: 'financial',
        entityType: 'commission_run',
        entityId: id,
        summary: `Commission ${r.number} reversed: ${reason}`,
      });
      return (await this.runs(tx, id))[0]!;
    });
  }

  // ------------------------------------------------------------------ paying it

  async pay(a: Actor, i: z.infer<typeof commissionPaymentSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`commission:${a.tenantId}`]);
      const amount = BigInt(i.amount);
      const wht = BigInt(i.wht ?? '0');
      if (amount <= 0n) throw fail('INVALID_AMOUNT', 422, 'The amount must be above zero');
      if (wht > 0n && !i.agentId)
        throw fail('TAX_THROUGH_PAYROLL', 422, 'Tax on what staff earn goes through payroll');
      if (wht >= amount)
        throw fail('WHT_TOO_LARGE', 422, 'The tax kept back must be less than the commission');
      const b = (await this.balances(tx)).find(
        (x) => x.userId === (i.userId ?? null) && x.agentId === (i.agentId ?? null),
      );
      if (!b || amount > BigInt(b.due))
        throw fail(
          'MORE_THAN_OWED',
          409,
          b ? `Only ${formatNaira(b.due)} is owed to ${b.name}` : 'No commission is owed to them',
        );
      await ensureMapped(tx, a.tenantId, [
        'COMMISSION_PAYABLE',
        ...(wht > 0n ? (['WHT_PAYABLE'] as const) : []),
      ]);
      const id = randomUUID();
      const number = await nextNumber(tx, a.tenantId, 'commission_payment', 'CMP-');
      const own = { contactId: i.agentId };
      const entry = await this.posting.post(tx, a.tenantId, {
        entryDate: i.date,
        sourceType: 'commission_payment',
        sourceId: id,
        currency: 'NGN',
        memo: `Commission ${number} to ${b.name}`,
        postedBy: a.userId,
        journalType: i.method === 'cash' ? 'J08' : 'J10',
        lines: [
          { accountKey: 'COMMISSION_PAYABLE', debit: amount, ...own },
          ...(wht > 0n ? [{ accountKey: 'WHT_PAYABLE', credit: wht, ...own }] : []),
          {
            ...holding(i.method, await bankCodeFor(tx, i.method, i.bankAccountId)),
            credit: amount - wht,
          },
        ],
      });
      await tx.query(
        `INSERT INTO commission_payments (id, tenant_id, number, user_id, agent_id, paid_date, amount, wht, method, bank_account_id, reference, entry_id, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [
          id,
          a.tenantId,
          number,
          i.userId ?? null,
          i.agentId ?? null,
          i.date,
          amount.toString(),
          wht.toString(),
          i.method,
          i.bankAccountId ?? null,
          i.reference ?? null,
          entry.id,
          a.userId,
        ],
      );
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'commission_paid',
        category: 'financial',
        entityType: 'commission_payment',
        entityId: id,
        summary: `Commission ${number} paid to ${b.name}`,
        changes: { amount: { from: null, to: amount.toString() } },
      });
      return (await this.payments(tx, id))[0]!;
    });
  }

  async reversePayment(a: Actor, id: string, reason: string) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const p = (await tx.query(`SELECT * FROM commission_payments WHERE id=$1 FOR UPDATE`, [id]))
        .rows[0];
      if (!p) throw fail('PAYMENT_NOT_FOUND', 404, 'Payment not found');
      if (p.status === 'reversed')
        throw fail('ALREADY_REVERSED', 409, 'This payment has already been reversed');
      const rev = await this.posting.reverse(tx, a.tenantId, p.entry_id, {
        entryDate: lagosDate(this.clock.now()),
        memo: `Reversal of ${p.number}: ${reason}`,
        postedBy: a.userId,
      });
      await tx.query(
        `UPDATE commission_payments SET status='reversed', reversal_entry_id=$2, reversal_reason=$3 WHERE id=$1`,
        [id, rev.id, reason],
      );
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'commission_payment_reversed',
        category: 'financial',
        entityType: 'commission_payment',
        entityId: id,
        summary: `Commission payment ${p.number} reversed: ${reason}`,
      });
      return (await this.payments(tx, id))[0]!;
    });
  }
}
