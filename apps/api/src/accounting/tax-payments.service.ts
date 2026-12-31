import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  type Tax,
  TAX_KEYS,
  TAX_REFUND_SOURCE_KEYS,
  TAX_REFUND_SOURCES,
  TAXES,
  type taxPaymentSchema,
  type TaxRefundSource,
  type taxRefundSchema,
} from '@barakah/contracts';
import type { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { Clock } from '../common/clock.js';
import { PostingEngine } from '../core/ledger/posting.engine.js';
import { DbService, type Tx } from '../db/db.service.js';
import { holding, type Method } from './sales.logic.js';
import { bankCodeFor, fail, lagosDate, nextNumber } from './shared.js';
import { formatNaira } from '../notifications/format.js';

interface Actor {
  tenantId: string;
  userId: string;
}

/** Tax the business holds for the authorities, and paying it over. */
@Injectable()
export class TaxPaymentsService {
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(PostingEngine) private readonly posting: PostingEngine,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(Clock) private readonly clock: Clock,
  ) {}

  /** Net debit on the account behind each posting name; 0 where the business has none yet. */
  private async balances(tx: Tx): Promise<(key: string) => bigint> {
    const keys = [
      ...new Set<string>([
        ...TAX_KEYS.flatMap((t) => [TAXES[t].key, ...TAXES[t].credits]),
        ...TAX_REFUND_SOURCE_KEYS,
      ]),
    ];
    const r = await tx.query(
      `SELECT m.key, COALESCE(SUM(l.debit - l.credit),0) AS net FROM account_mappings m
         LEFT JOIN journal_lines l ON l.account_id = m.account_id AND l.tenant_id = m.tenant_id
        WHERE m.key = ANY($1::text[]) GROUP BY m.key`,
      [keys],
    );
    const net = new Map(r.rows.map((x) => [x.key as string, BigInt(x.net)]));
    return (key) => net.get(key) ?? 0n;
  }

  private async history(tx: Tx, id?: string) {
    const r = await tx.query(
      `SELECT t.*, t.paid_date::text AS d FROM tax_payments t WHERE $1::uuid IS NULL OR t.id=$1
        ORDER BY t.paid_date DESC, t.created_at DESC LIMIT 100`,
      [id ?? null],
    );
    return r.rows.map((x) => ({
      id: x.id as string,
      number: x.number as string,
      tax: x.tax as Tax,
      label: TAXES[x.tax as Tax].label,
      date: x.d as string,
      period: x.period as string | null,
      amount: String(x.amount),
      credits: x.credits as Record<string, string>,
      settled: String(x.settled),
      method: x.method as string,
      reference: x.reference as string | null,
      status: x.status as 'posted' | 'reversed',
      entryId: x.entry_id as string,
    }));
  }

  private async refunds(tx: Tx, id?: string) {
    const r = await tx.query(
      `SELECT t.*, t.received_date::text AS d FROM tax_refunds t WHERE $1::uuid IS NULL OR t.id=$1
        ORDER BY t.received_date DESC, t.created_at DESC LIMIT 100`,
      [id ?? null],
    );
    return r.rows.map((x) => ({
      id: x.id as string,
      number: x.number as string,
      source: x.source as TaxRefundSource,
      label: TAX_REFUND_SOURCES[x.source as TaxRefundSource],
      date: x.d as string,
      period: x.period as string | null,
      amount: String(x.amount),
      reference: x.reference as string | null,
      status: x.status as 'posted' | 'reversed',
      entryId: x.entry_id as string,
    }));
  }

  overview(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const net = await this.balances(tx);
      const pos = (v: bigint) => (v > 0n ? v : 0n).toString();
      return {
        taxes: TAX_KEYS.map((tax) => ({
          tax,
          label: TAXES[tax].label,
          owed: pos(-net(TAXES[tax].key)),
          credits: TAXES[tax].credits.map((key) => ({ key, available: pos(net(key)) })),
        })),
        payments: await this.history(tx),
        refundable: TAX_REFUND_SOURCE_KEYS.map((key) => ({
          key,
          label: TAX_REFUND_SOURCES[key],
          available: pos(net(key)),
        })).filter((x) => x.available !== '0'),
        refunds: await this.refunds(tx),
      };
    });
  }

  async create(a: Actor, i: z.infer<typeof taxPaymentSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      // two people paying the same tax at once must not both see the full amount owed
      await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`tax-payment:${a.tenantId}`]);
      const def = TAXES[i.tax];
      const net = await this.balances(tx);
      const amount = BigInt(i.amount);
      const credits = Object.entries(i.credits ?? {})
        .map(([key, v]) => ({ key, amount: BigInt(v ?? '0') }))
        .filter((c) => c.amount > 0n);
      for (const c of credits) {
        if (!(def.credits as readonly string[]).includes(c.key))
          throw fail('CREDIT_NOT_ALLOWED', 422, `That credit cannot be used against ${def.label}`);
        if (c.amount > net(c.key))
          throw fail(
            'INSUFFICIENT_TAX_CREDIT',
            409,
            `Only ${formatNaira(net(c.key) > 0n ? net(c.key) : 0n)} of that credit is available`,
          );
      }
      const settled = amount + credits.reduce((s, c) => s + c.amount, 0n);
      if (settled <= 0n) throw fail('INVALID_AMOUNT', 422, 'The amount must be above zero');
      const owed = -net(def.key);
      if (settled > owed)
        throw fail(
          'MORE_THAN_OWED',
          409,
          `The books show ${formatNaira(owed > 0n ? owed : 0n)} of ${def.label} to pay`,
        );
      const id = randomUUID();
      const number = await nextNumber(tx, a.tenantId, 'tax_payment', 'TAX-');
      const bank = holding(i.method as Method, await bankCodeFor(tx, i.method, i.bankAccountId));
      const entry = await this.posting.post(tx, a.tenantId, {
        entryDate: i.date,
        sourceType: 'tax_payment',
        sourceId: id,
        currency: 'NGN',
        memo: `${def.label} payment ${number}${i.period ? ` for ${i.period}` : ''}`,
        postedBy: a.userId,
        journalType: 'J25',
        lines: [
          { accountKey: def.key, debit: settled },
          ...credits.map((c) => ({ accountKey: c.key, credit: c.amount })),
          ...(amount > 0n ? [{ ...bank, credit: amount }] : []),
        ],
      });
      await tx.query(
        `INSERT INTO tax_payments (id, tenant_id, number, tax, paid_date, period, amount, credits, settled, method, bank_account_id, reference, entry_id, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [
          id,
          a.tenantId,
          number,
          i.tax,
          i.date,
          i.period ?? null,
          amount.toString(),
          JSON.stringify(Object.fromEntries(credits.map((c) => [c.key, c.amount.toString()]))),
          settled.toString(),
          i.method,
          i.bankAccountId ?? null,
          i.reference ?? null,
          entry.id,
          a.userId,
        ],
      );
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'tax_paid',
        category: 'financial',
        entityType: 'tax_payment',
        entityId: id,
        summary: `${def.label} payment ${number}`,
        changes: { amount: { from: null, to: settled.toString() } },
      });
      return (await this.history(tx, id))[0]!;
    });
  }

  async reverse(a: Actor, id: string, reason: string) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const t = (await tx.query(`SELECT * FROM tax_payments WHERE id=$1 FOR UPDATE`, [id])).rows[0];
      if (!t) throw fail('TAX_PAYMENT_NOT_FOUND', 404, 'Tax payment not found');
      if (t.status === 'reversed')
        throw fail('ALREADY_REVERSED', 409, 'This payment has already been reversed');
      const rev = await this.posting.reverse(tx, a.tenantId, t.entry_id, {
        entryDate: lagosDate(this.clock.now()),
        memo: `Reversal of ${t.number}: ${reason}`,
        postedBy: a.userId,
      });
      await tx.query(
        `UPDATE tax_payments SET status='reversed', reversal_entry_id=$2, reversal_reason=$3 WHERE id=$1`,
        [id, rev.id, reason],
      );
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'tax_payment_reversed',
        category: 'financial',
        entityType: 'tax_payment',
        entityId: id,
        summary: `Tax payment ${t.number} reversed: ${reason}`,
      });
      return (await this.history(tx, id))[0]!;
    });
  }

  /** Money the tax authority paid back. It uses up the credit it came from, and is never income. */
  async refund(a: Actor, i: z.infer<typeof taxRefundSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      // the same lock as paying tax: a credit must not be used against a payment and refunded at once
      await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`tax-payment:${a.tenantId}`]);
      const amount = BigInt(i.amount);
      if (amount <= 0n) throw fail('INVALID_AMOUNT', 422, 'The amount must be above zero');
      const net = (await this.balances(tx))(i.source);
      const available = net > 0n ? net : 0n;
      if (amount > available)
        throw fail(
          'MORE_THAN_REFUNDABLE',
          409,
          `The books show only ${formatNaira(available)} to get back there`,
        );
      const id = randomUUID();
      const number = await nextNumber(tx, a.tenantId, 'tax_refund', 'TRF-');
      const entry = await this.posting.post(tx, a.tenantId, {
        entryDate: i.date,
        sourceType: 'tax_refund',
        sourceId: id,
        currency: 'NGN',
        memo: `Tax refund ${number}: ${TAX_REFUND_SOURCES[i.source]}${i.period ? ` for ${i.period}` : ''}`,
        postedBy: a.userId,
        journalType: 'J25',
        lines: [
          {
            ...holding(i.method as Method, await bankCodeFor(tx, i.method, i.bankAccountId)),
            debit: amount,
          },
          { accountKey: i.source, credit: amount },
        ],
      });
      await tx.query(
        `INSERT INTO tax_refunds (id, tenant_id, number, source, received_date, period, amount, method, bank_account_id, reference, entry_id, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [
          id,
          a.tenantId,
          number,
          i.source,
          i.date,
          i.period || null,
          amount.toString(),
          i.method,
          i.bankAccountId ?? null,
          i.reference || null,
          entry.id,
          a.userId,
        ],
      );
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'tax_refunded',
        category: 'financial',
        entityType: 'tax_refund',
        entityId: id,
        summary: `Tax refund ${number} received: ${TAX_REFUND_SOURCES[i.source]}`,
        changes: { amount: { from: null, to: amount.toString() } },
      });
      return (await this.refunds(tx, id))[0]!;
    });
  }

  async reverseRefund(a: Actor, id: string, reason: string) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const t = (await tx.query(`SELECT * FROM tax_refunds WHERE id=$1 FOR UPDATE`, [id])).rows[0];
      if (!t) throw fail('TAX_REFUND_NOT_FOUND', 404, 'Tax refund not found');
      if (t.status === 'reversed')
        throw fail('ALREADY_REVERSED', 409, 'This refund has already been reversed');
      const rev = await this.posting.reverse(tx, a.tenantId, t.entry_id, {
        entryDate: lagosDate(this.clock.now()),
        memo: `Reversal of ${t.number}: ${reason}`,
        postedBy: a.userId,
      });
      await tx.query(
        `UPDATE tax_refunds SET status='reversed', reversal_entry_id=$2, reversal_reason=$3 WHERE id=$1`,
        [id, rev.id, reason],
      );
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'tax_refund_reversed',
        category: 'financial',
        entityType: 'tax_refund',
        entityId: id,
        summary: `Tax refund ${t.number} reversed: ${reason}`,
      });
      return (await this.refunds(tx, id))[0]!;
    });
  }
}
