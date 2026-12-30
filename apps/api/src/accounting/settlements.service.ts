import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { SettlementChannel, settlementSchema } from '@barakah/contracts';
import type { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { Clock } from '../common/clock.js';
import { PostingEngine } from '../core/ledger/posting.engine.js';
import { DbService, type Tx } from '../db/db.service.js';
import { holding } from './sales.logic.js';
import { bankCodeFor, ensureMapped, fail, lagosDate, nextNumber } from './shared.js';
import { formatNaira } from '../notifications/format.js';

interface Actor {
  tenantId: string;
  userId: string;
}

export const SETTLEMENT_KEYS = { pos: 'POS_SETTLEMENT', gateway: 'GATEWAY_SETTLEMENT' } as const;

/** Card, POS and online money: it waits in its own account until the bank pays it out, less the provider's fee. */
@Injectable()
export class SettlementsService {
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(PostingEngine) private readonly posting: PostingEngine,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(Clock) private readonly clock: Clock,
  ) {}

  private async history(tx: Tx, id?: string) {
    const r = await tx.query(
      `SELECT s.*, s.settled_date::text AS d, b.name AS bank_name,
              (SELECT COUNT(*)::int FROM receipts r WHERE r.settlement_id = s.id) AS receipts
         FROM payment_settlements s LEFT JOIN bank_accounts b ON b.id = s.bank_account_id AND b.tenant_id = s.tenant_id
        WHERE $1::uuid IS NULL OR s.id = $1 ORDER BY s.settled_date DESC, s.created_at DESC LIMIT 100`,
      [id ?? null],
    );
    return r.rows.map((x) => ({
      id: x.id as string,
      number: x.number as string,
      channel: x.channel as SettlementChannel,
      date: x.d as string,
      bank: x.bank_name as string | null,
      gross: String(x.gross),
      fee: String(x.fee),
      net: String(x.net),
      reference: x.reference as string | null,
      status: x.status as 'posted' | 'reversed',
      receipts: x.receipts as number,
      entryId: x.entry_id as string,
    }));
  }

  overview(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const enabled = Boolean(
        (await tx.query(`SELECT settlement_tracking FROM tenant_settings`)).rows[0]
          ?.settlement_tracking,
      );
      const waiting = (
        await tx.query(
          `SELECT r.id, r.number, r.received_date::text AS d, r.amount, r.settlement_channel, r.reference, c.name AS contact_name
             FROM receipts r JOIN contacts c ON c.id = r.contact_id AND c.tenant_id = r.tenant_id
            WHERE r.settlement_channel IN ('pos','gateway') AND r.settlement_id IS NULL AND r.status = 'posted'
            ORDER BY r.received_date, r.created_at LIMIT 500`,
        )
      ).rows;
      const totals = (
        await tx.query(
          `SELECT settlement_channel AS channel, SUM(amount)::text AS total FROM receipts
            WHERE settlement_channel IN ('pos','gateway') AND settlement_id IS NULL AND status = 'posted' GROUP BY 1`,
        )
      ).rows;
      const total = (c: string) => (totals.find((t) => t.channel === c)?.total as string) ?? '0';
      return {
        enabled,
        totals: { pos: total('pos'), gateway: total('gateway') },
        waiting: waiting.map((x) => ({
          id: x.id as string,
          number: x.number as string,
          date: x.d as string,
          amount: String(x.amount),
          channel: x.settlement_channel as SettlementChannel,
          reference: x.reference as string | null,
          contact: x.contact_name as string,
        })),
        settlements: await this.history(tx),
      };
    });
  }

  async setEnabled(a: Actor, enabled: boolean) {
    await this.db.forTenant(a.tenantId, async (tx) => {
      if (enabled)
        await ensureMapped(tx, a.tenantId, [
          'POS_SETTLEMENT',
          'GATEWAY_SETTLEMENT',
          'PROCESSING_FEES',
        ]);
      await tx.query(
        `INSERT INTO tenant_settings (tenant_id, settlement_tracking) VALUES ($1,$2)
         ON CONFLICT (tenant_id) DO UPDATE SET settlement_tracking = EXCLUDED.settlement_tracking`,
        [a.tenantId, enabled],
      );
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'settlement_tracking_changed',
        category: 'financial',
        entityType: 'settings',
        entityId: a.tenantId,
        summary: `Card and online payment settlement turned ${enabled ? 'on' : 'off'}`,
      });
    });
    return { enabled };
  }

  async create(a: Actor, i: z.infer<typeof settlementSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const ids = [...new Set(i.receiptIds)];
      const rows = (
        await tx.query(
          `SELECT id, number, amount, status, settlement_channel, settlement_id, received_date::text AS d
             FROM receipts WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`,
          [ids],
        )
      ).rows;
      if (rows.length !== ids.length) throw fail('RECEIPT_NOT_FOUND', 404, 'Receipt not found');
      for (const r of rows) {
        if (r.status !== 'posted' || r.settlement_channel !== i.channel || r.settlement_id)
          throw fail(
            'RECEIPT_NOT_WAITING',
            409,
            `${r.number} is not waiting to be paid out on this channel`,
          );
        if (r.d > i.date)
          throw fail(
            'SETTLED_BEFORE_RECEIVED',
            422,
            `${r.number} was received after the payout date`,
          );
      }
      const gross = rows.reduce((s, r) => s + BigInt(r.amount), 0n);
      const net = BigInt(i.received);
      if (net > gross)
        throw fail(
          'SETTLEMENT_TOO_LARGE',
          422,
          `The chosen receipts come to ${formatNaira(gross)}, less than what was paid out`,
        );
      const fee = gross - net;
      const key = SETTLEMENT_KEYS[i.channel];
      await ensureMapped(tx, a.tenantId, [key, 'PROCESSING_FEES']);
      const bank = holding(
        'bank_transfer',
        await bankCodeFor(tx, 'bank_transfer', i.bankAccountId),
      );
      const id = randomUUID();
      const number = await nextNumber(tx, a.tenantId, 'payment_settlement', 'STL-');
      const entry = await this.posting.post(tx, a.tenantId, {
        entryDate: i.date,
        sourceType: 'payment_settlement',
        sourceId: id,
        currency: 'NGN',
        memo: `Payout ${number}${i.reference ? ` (${i.reference})` : ''}`,
        postedBy: a.userId,
        journalType: 'J38',
        lines: [
          ...(net > 0n ? [{ ...bank, debit: net }] : []),
          ...(fee > 0n ? [{ accountKey: 'PROCESSING_FEES', debit: fee }] : []),
          { accountKey: key, credit: gross },
        ],
      });
      await tx.query(
        `INSERT INTO payment_settlements (id, tenant_id, number, channel, settled_date, bank_account_id, gross, fee, net, reference, entry_id, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [
          id,
          a.tenantId,
          number,
          i.channel,
          i.date,
          i.bankAccountId ?? null,
          gross.toString(),
          fee.toString(),
          net.toString(),
          i.reference ?? null,
          entry.id,
          a.userId,
        ],
      );
      await tx.query(`UPDATE receipts SET settlement_id=$1 WHERE id = ANY($2::uuid[])`, [id, ids]);
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'payout_recorded',
        category: 'financial',
        entityType: 'payment_settlement',
        entityId: id,
        summary: `Payout ${number} for ${ids.length} receipt(s)`,
        changes: {
          net: { from: null, to: net.toString() },
          fee: { from: null, to: fee.toString() },
        },
      });
      return (await this.history(tx, id))[0]!;
    });
  }

  async reverse(a: Actor, id: string, reason: string) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const s = (await tx.query(`SELECT * FROM payment_settlements WHERE id=$1 FOR UPDATE`, [id]))
        .rows[0];
      if (!s) throw fail('SETTLEMENT_NOT_FOUND', 404, 'Payout not found');
      if (s.status === 'reversed')
        throw fail('ALREADY_REVERSED', 409, 'This payout has already been reversed');
      const rev = await this.posting.reverse(tx, a.tenantId, s.entry_id, {
        entryDate: lagosDate(this.clock.now()),
        memo: `Reversal of ${s.number}: ${reason}`,
        postedBy: a.userId,
      });
      await tx.query(`UPDATE receipts SET settlement_id=NULL WHERE settlement_id=$1`, [id]);
      await tx.query(
        `UPDATE payment_settlements SET status='reversed', reversal_entry_id=$2, reversal_reason=$3 WHERE id=$1`,
        [id, rev.id, reason],
      );
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'payout_reversed',
        category: 'financial',
        entityType: 'payment_settlement',
        entityId: id,
        summary: `Payout ${s.number} reversed: ${reason}`,
      });
      return (await this.history(tx, id))[0]!;
    });
  }
}
