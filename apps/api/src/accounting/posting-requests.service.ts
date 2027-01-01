import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { decisionSchema } from '@barakah/contracts';
import type { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { Clock } from '../common/clock.js';
import { DbService, type Tx } from '../db/db.service.js';
import { membersWithPermission } from '../notifications/recipients.js';
import { fail } from './shared.js';

interface Actor {
  tenantId: string;
  userId: string;
}

export const REQUEST_LABELS = {
  lease: 'Lease',
  lease_change: 'Change to a lease',
  lease_end: 'Lease ended early',
  employee_benefits: 'Leave and gratuity earned by staff',
  revaluation: 'Asset revaluation or impairment',
  provision: 'Provision',
  provision_movement: 'Change to a provision',
  tax_accrual: 'Tax accrual',
  deferred_tax: 'Deferred tax',
  acquisition: 'Company acquisition',
  acquisition_link: 'Acquisition added to the group statements',
  owner_money_out: 'Money taken out by an owner',
  dividend: 'Dividend',
  dividend_payment: 'Dividend payment',
  entry_reversal: 'Reversal of an entry',
  petty_cash_count: 'Petty cash difference',
  posting_rule: 'Change of posting account',
  going_concern: 'Going concern assessment',
  discontinued_operation: 'Part of the business being given up',
  ar_ap_offset: 'Customer/supplier set-off',
  customer_refund: 'Customer refund',
  cooperative_withdrawal: 'Cooperative member withdrawal',
} as const;
export type RequestKind = keyof typeof REQUEST_LABELS;

/** Who may agree to each kind: the same permission it takes to ask. */
const PERMISSION: Record<RequestKind, string> = {
  lease: 'accounting:journal:approve',
  lease_change: 'accounting:journal:approve',
  lease_end: 'accounting:journal:approve',
  employee_benefits: 'payroll:run:approve',
  revaluation: 'accounting:journal:approve',
  provision: 'accounting:journal:approve',
  provision_movement: 'accounting:journal:approve',
  tax_accrual: 'accounting:payment:approve',
  deferred_tax: 'accounting:journal:approve',
  acquisition: 'accounting:period:approve',
  acquisition_link: 'accounting:period:approve',
  owner_money_out: 'accounting:journal:approve',
  dividend: 'accounting:journal:approve',
  dividend_payment: 'accounting:journal:approve',
  entry_reversal: 'accounting:journal:approve',
  petty_cash_count: 'accounting:payment:approve',
  posting_rule: 'accounting:account:edit',
  going_concern: 'accounting:period:approve',
  discontinued_operation: 'accounting:period:approve',
  ar_ap_offset: 'accounting:payment:approve',
  customer_refund: 'accounting:payment:approve',
  cooperative_withdrawal: 'accounting:payment:approve',
};

type Run = (tx: Tx, a: Actor, payload: never) => Promise<object>;

/**
 * Entries that rest on someone's judgement (a valuation, an estimate, a tax charge) need a second person. The first
 * asks, and nothing reaches the books until another approves. A business with nobody else to ask posts at once.
 */
@Injectable()
export class PostingRequestsService {
  private readonly runners = new Map<RequestKind, Run>();
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(Clock) private readonly clock: Clock,
  ) {}

  /** Each service says here how its kind is recorded once approved. */
  handle<P>(kind: RequestKind, run: (tx: Tx, a: Actor, payload: P) => Promise<object>) {
    this.runners.set(kind, run as Run);
  }

  private async others(tx: Tx, kind: RequestKind, userId: string | null) {
    return (await membersWithPermission(tx, PERMISSION[kind])).some((m) => m.userId !== userId);
  }

  submit<R extends object>(
    a: Actor,
    kind: RequestKind,
    payload: object,
    about: { title: string; amount: bigint },
  ): Promise<R | { requestId: string; approval: 'requested' }> {
    const run = this.runners.get(kind)!;
    return this.db.forTenant(a.tenantId, async (tx) => {
      if (!(await this.others(tx, kind, a.userId)))
        return (await run(tx, a, payload as never)) as R;
      // tried and undone, so a mistake is shown to the one who made it and not to the approver
      await tx.query('SAVEPOINT posting_request');
      await run(tx, a, payload as never);
      await tx.query('ROLLBACK TO SAVEPOINT posting_request');
      const id = randomUUID();
      await tx.query(
        `INSERT INTO posting_requests (id, tenant_id, kind, title, amount_kobo, payload, requested_by) VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7)`,
        [
          id,
          a.tenantId,
          kind,
          about.title,
          about.amount.toString(),
          JSON.stringify(payload),
          a.userId,
        ],
      );
      await this.log(
        tx,
        id,
        'requested',
        `${REQUEST_LABELS[kind]} waits for approval: ${about.title}`,
      );
      return { requestId: id, approval: 'requested' as const };
    });
  }

  private log(tx: Tx, id: string, action: string, summary: string) {
    return this.audit.record(tx, {
      module: 'accounting',
      action: `posting_request_${action}`,
      category: 'financial',
      entityType: 'posting_request',
      entityId: id,
      summary,
    });
  }

  list(a: Actor) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const rows = (
        await tx.query(
          `SELECT r.*, u.name AS asked FROM posting_requests r LEFT JOIN users u ON u.id = r.requested_by
            WHERE r.status = 'requested' ORDER BY r.created_at LIMIT 200`,
        )
      ).rows;
      const able = new Map<string, string[]>();
      for (const p of new Set(rows.map((r) => PERMISSION[r.kind as RequestKind])))
        able.set(
          p,
          (await membersWithPermission(tx, p)).map((m) => m.userId),
        );
      // the one who asked may approve only when there is nobody else
      const mayApprove = (r: { kind: string; requested_by: string | null }) => {
        const who = able.get(PERMISSION[r.kind as RequestKind])!;
        return who.includes(a.userId) && (r.requested_by !== a.userId || who.length === 1);
      };
      return {
        requests: rows.map((r) => ({
          id: r.id as string,
          kind: r.kind as RequestKind,
          label: REQUEST_LABELS[r.kind as RequestKind],
          title: r.title as string,
          amountKobo: String(r.amount_kobo),
          requestedBy: (r.asked as string | null) ?? null,
          requestedAt: new Date(r.created_at as string).toISOString(),
          mine: r.requested_by === a.userId,
          canDecide: mayApprove(r as { kind: string; requested_by: string | null }),
        })),
      };
    });
  }

  decide(a: Actor, id: string, i: z.infer<typeof decisionSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const r = (await tx.query(`SELECT * FROM posting_requests WHERE id=$1 FOR UPDATE`, [id]))
        .rows[0];
      if (!r) throw fail('NOT_FOUND', 404, 'That request was not found');
      if (r.status !== 'requested')
        throw fail('ALREADY_DECIDED', 409, 'This has already been decided');
      const kind = r.kind as RequestKind;
      const mine = r.requested_by === a.userId;
      const may = (await membersWithPermission(tx, PERMISSION[kind])).some(
        (m) => m.userId === a.userId,
      );
      if (!may) throw fail('FORBIDDEN', 403, 'You do not have permission to decide this');
      let result: object | null = null;
      if (i.decision === 'approved') {
        if (mine && (await this.others(tx, kind, a.userId)))
          throw fail('SAME_PERSON', 403, 'Someone else has to approve what you asked for');
        result = await this.runners.get(kind)!(tx, a, r.payload as never);
      }
      await tx.query(
        `UPDATE posting_requests SET status=$2, decided_by=$3, decided_at=$4, note=$5 WHERE id=$1`,
        [id, i.decision, a.userId, this.clock.now().toISOString(), i.note ?? null],
      );
      await this.log(
        tx,
        id,
        i.decision,
        `${REQUEST_LABELS[kind]} ${i.decision}: ${r.title}${i.note ? ` (${i.note})` : ''}`,
      );
      return { id, status: i.decision, result };
    });
  }
}
