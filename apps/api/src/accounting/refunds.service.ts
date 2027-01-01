import { randomUUID } from 'node:crypto';
import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import type { refundSchema, RefundSource } from '@barakah/contracts';
import type { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { Clock } from '../common/clock.js';
import type { PostingLine } from '../core/ledger/domain/posting.js';
import { PostingEngine } from '../core/ledger/posting.engine.js';
import { DbService, type Tx } from '../db/db.service.js';
import { CREDIT_SOURCES, creditUsed, takeHeld } from './credits.js';
import { PostingRequestsService } from './posting-requests.service.js';
import { holding, type Method } from './sales.logic.js';
import { bankCodeFor, ensureMapped, fail, lagosDate, lockContact, nextNumber } from './shared.js';
import { formatNaira } from '../notifications/format.js';

interface Actor {
  tenantId: string;
  userId: string;
}

/** Credit handed back as money: paid out to a customer, or paid back to us by a supplier. */
@Injectable()
export class RefundsService implements OnModuleInit {
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(PostingEngine) private readonly posting: PostingEngine,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(Clock) private readonly clock: Clock,
    @Inject(PostingRequestsService) private readonly requests: PostingRequestsService,
  ) {}

  onModuleInit() {
    this.requests.handle<z.infer<typeof refundSchema>>('customer_refund', (tx, a, i) =>
      this.createIn(tx, a, i),
    );
  }

  private async view(tx: Tx, where: string, params: unknown[]) {
    const r = await tx.query(
      `SELECT r.*, r.refund_date::text AS d, c.name AS contact_name FROM refunds r
         JOIN contacts c ON c.id = r.contact_id AND c.tenant_id = r.tenant_id
        WHERE ${where} ORDER BY r.refund_date DESC, r.created_at DESC LIMIT 200`,
      params,
    );
    return r.rows.map((x) => ({
      id: x.id as string,
      number: x.number as string,
      side: x.side as 'customer' | 'supplier',
      sourceType: x.source_type as RefundSource,
      sourceId: x.source_id as string,
      contact: { id: x.contact_id as string, name: x.contact_name as string },
      date: x.d as string,
      method: x.method as string,
      amount: String(x.amount),
      reference: x.reference as string | null,
      notes: x.notes as string | null,
      status: x.status as 'posted' | 'reversed',
      reversalReason: x.reversal_reason as string | null,
      entryId: x.entry_id as string,
    }));
  }

  list(tenantId: string, sourceType: RefundSource, sourceId: string) {
    return this.db.forTenant(tenantId, async (tx) => ({
      refunds: await this.view(tx, 'r.source_type=$1 AND r.source_id=$2', [sourceType, sourceId]),
    }));
  }

  create(a: Actor, i: z.infer<typeof refundSchema>) {
    if (CREDIT_SOURCES[i.sourceType].side === 'customer') {
      return this.requests.submit(a, 'customer_refund', i, {
        title: `Customer refund (${i.sourceType})`,
        amount: BigInt(i.amount),
      });
    }
    return this.db.forTenant(a.tenantId, (tx) => this.createIn(tx, a, i));
  }

  /** `from`: the account the money leaves when it is neither cash nor the bank, for a marketplace that pays the buyer back. */
  async createIn(
    tx: Tx,
    a: Actor,
    i: Omit<z.infer<typeof refundSchema>, 'method'> & { method: string },
    from?: 'MARKETPLACE_SETTLEMENT',
  ) {
    const s = CREDIT_SOURCES[i.sourceType];
    const expense = i.sourceType === 'payment' ? 'expense_account_id' : 'NULL::uuid';
    const load = async (lock: boolean) =>
      (
        await tx.query(
          `SELECT contact_id, number, status, ${s.amount} AS amount, ${expense} AS expense FROM ${s.table} WHERE id=$1${lock ? ' FOR UPDATE' : ''}`,
          [i.sourceId],
        )
      ).rows[0];
    const pre = await load(false);
    if (!pre) throw fail('SOURCE_NOT_FOUND', 404, 'Nothing to refund was found');
    const c = await lockContact(tx, pre.contact_id, 'any');
    const src = await load(true);
    if (src.status !== s.live || src.expense)
      throw fail('NOT_REFUNDABLE', 409, 'There is no credit on this document to refund');
    const amount = BigInt(i.amount);
    if (amount <= 0n) throw fail('INVALID_AMOUNT', 422, 'The amount must be above zero');
    const left = BigInt(src.amount) - (await creditUsed(tx, i.sourceType, i.sourceId)).used;
    if (amount > left)
      throw fail('INSUFFICIENT_CREDIT', 409, `Only ${formatNaira(left)} is left to refund`);

    const fromAdvance = await takeHeld(tx, i.sourceType, i.sourceId, amount);
    if (fromAdvance > 0n) await ensureMapped(tx, a.tenantId, [s.held]);
    const id = randomUUID();
    const customer = s.side === 'customer';
    const number = await nextNumber(tx, a.tenantId, 'refund', 'RFD-');
    const side = customer ? 'debit' : 'credit';
    const credit: PostingLine[] = [
      { accountKey: s.held, contactId: c.id, [side]: fromAdvance },
      { accountKey: s.control, contactId: c.id, [side]: amount - fromAdvance },
    ].filter((l) => ((l as PostingLine)[side] ?? 0n) > 0n);
    const money: PostingLine = {
      ...(from
        ? { accountKey: from }
        : holding(i.method as Method, await bankCodeFor(tx, i.method, i.bankAccountId))),
      [customer ? 'credit' : 'debit']: amount,
    };
    const cash = i.method === 'cash';
    const entry = await this.posting.post(tx, a.tenantId, {
      entryDate: i.date,
      sourceType: customer ? 'customer_refund' : 'supplier_refund',
      sourceId: id,
      currency: 'NGN',
      memo: `Refund ${number} ${customer ? 'to' : 'from'} ${c.name} (${src.number})`,
      postedBy: a.userId,
      journalType: from ? 'J04' : customer ? (cash ? 'J08' : 'J10') : cash ? 'J07' : 'J09',
      lines: customer ? [...credit, money] : [money, ...credit],
    });
    await tx.query(
      `INSERT INTO refunds (id, tenant_id, number, side, contact_id, source_type, source_id, refund_date, method, bank_account_id, amount, reference, notes, from_advance, entry_id, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
      [
        id,
        a.tenantId,
        number,
        s.side,
        c.id,
        i.sourceType,
        i.sourceId,
        i.date,
        i.method,
        i.bankAccountId ?? null,
        amount.toString(),
        i.reference ?? null,
        i.notes ?? null,
        fromAdvance.toString(),
        entry.id,
        a.userId,
      ],
    );
    await this.audit.record(tx, {
      module: 'accounting',
      action: 'refund_recorded',
      category: 'financial',
      entityType: 'refund',
      entityId: id,
      summary: `Refund ${number} ${customer ? 'to' : 'from'} ${c.name}`,
      changes: { amount: { from: null, to: amount.toString() } },
    });
    return (await this.view(tx, 'r.id=$1', [id]))[0]!;
  }

  async reverse(a: Actor, id: string, reason: string) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const pre = (await tx.query(`SELECT contact_id FROM refunds WHERE id=$1`, [id])).rows[0];
      if (!pre) throw fail('REFUND_NOT_FOUND', 404, 'Refund not found');
      await lockContact(tx, pre.contact_id, 'any');
      const r = (await tx.query(`SELECT * FROM refunds WHERE id=$1 FOR UPDATE`, [id])).rows[0];
      if (r.status === 'reversed')
        throw fail('ALREADY_REVERSED', 409, 'This refund has already been reversed');
      if (r.method === 'marketplace')
        throw fail(
          'MARKETPLACE_REFUND',
          409,
          'The marketplace paid this back, so it cannot be reversed here',
        );
      const rev = await this.posting.reverse(tx, a.tenantId, r.entry_id, {
        entryDate: lagosDate(this.clock.now()),
        memo: `Reversal of ${r.number}: ${reason}`,
        postedBy: a.userId,
      });
      await tx.query(
        `UPDATE refunds SET status='reversed', reversal_entry_id=$2, reversal_reason=$3 WHERE id=$1`,
        [id, rev.id, reason],
      );
      await tx.query(
        `UPDATE ${CREDIT_SOURCES[r.source_type as RefundSource].table} SET advance_held = advance_held + $2 WHERE id=$1`,
        [r.source_id, String(r.from_advance)],
      );
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'refund_reversed',
        category: 'financial',
        entityType: 'refund',
        entityId: id,
        summary: `Refund ${r.number} reversed: ${reason}`,
      });
      return (await this.view(tx, 'r.id=$1', [id]))[0]!;
    });
  }
}
