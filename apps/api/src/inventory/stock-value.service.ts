import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { stockValueReviewSchema } from '@barakah/contracts';
import type { z } from 'zod';
import { ensureMapped, fail, lagosDate, nextNumber } from '../accounting/shared.js';
import { AuditService } from '../audit/audit.service.js';
import { Clock } from '../common/clock.js';
import { EntryUndoRegistry, type UndoEntry, usedSince } from '../core/ledger/entry-undo.js';
import { PostingEngine } from '../core/ledger/posting.engine.js';
import { DbService, type Tx } from '../db/db.service.js';
import { formatNaira } from '../notifications/format.js';

interface Actor {
  tenantId: string;
  userId: string;
}

/** What has to be taken off stock that will bring in less than it cost. */
export const stockLoss = (cost: bigint, quantityMilli: bigint, unitValue: bigint) => {
  const worth = (quantityMilli * unitValue) / 1000n;
  return cost > worth ? cost - worth : 0n;
};

/**
 * Stock is kept at what it cost, or at what it will bring in when that is less. The difference sits beside the stock
 * account and not in it, so what each item cost stays known, and it can be taken back up to what was written down.
 */
@Injectable()
export class StockValueService {
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(PostingEngine) private readonly posting: PostingEngine,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(Clock) private readonly clock: Clock,
    @Inject(EntryUndoRegistry) undo: EntryUndoRegistry,
  ) {
    undo.handle('stock_write_down', { undo: (tx, _a, e) => this.undo(tx, e) });
  }

  private async stock(tx: Tx, itemId: string) {
    const r = (
      await tx.query(
        `SELECT i.name, COALESCE((SELECT SUM(b.quantity_milli) FROM stock_balances b WHERE b.item_id = i.id), 0)::text AS qty,
                COALESCE((SELECT SUM(b.value) FROM stock_balances b WHERE b.item_id = i.id), 0)::text AS cost,
                COALESCE((SELECT SUM(w.change_kobo) FROM stock_write_downs w WHERE w.item_id = i.id AND w.reversed_at IS NULL), 0)::text AS held
           FROM items i WHERE i.id = $1 AND i.track_stock FOR UPDATE OF i`,
        [itemId],
      )
    ).rows[0];
    if (!r) throw fail('ITEM_NOT_FOUND', 404, 'That item is not kept in stock');
    return {
      name: r.name as string,
      quantity: BigInt(r.qty),
      cost: BigInt(r.cost),
      held: BigInt(r.held),
    };
  }

  /** Items in stock or written down, with what their last review calls for now. */
  list(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const items = (
        await tx.query(
          `SELECT i.id, i.name, COALESCE(b.qty, 0)::text AS qty, COALESCE(b.cost, 0)::text AS cost, COALESCE(w.held, 0)::text AS held,
                  l.unit_value_kobo::text AS unit, l.review_date::text AS reviewed
             FROM items i
             LEFT JOIN (SELECT item_id, SUM(quantity_milli) AS qty, SUM(value) AS cost FROM stock_balances GROUP BY 1) b ON b.item_id = i.id
             LEFT JOIN (SELECT item_id, SUM(change_kobo) AS held FROM stock_write_downs WHERE reversed_at IS NULL GROUP BY 1) w ON w.item_id = i.id
             LEFT JOIN LATERAL (SELECT unit_value_kobo, review_date FROM stock_write_downs x WHERE x.item_id = i.id AND x.reversed_at IS NULL
                                 ORDER BY x.created_at DESC LIMIT 1) l ON true
            WHERE i.track_stock AND (COALESCE(b.cost, 0) <> 0 OR COALESCE(w.held, 0) <> 0)
            ORDER BY COALESCE(w.held, 0) DESC, lower(i.name) LIMIT 500`,
        )
      ).rows.map((x) => {
        const [qty, cost, held] = [BigInt(x.qty), BigInt(x.cost), BigInt(x.held)];
        const needed = x.unit === null ? 0n : stockLoss(cost, qty, BigInt(x.unit));
        return {
          id: x.id as string,
          name: x.name as string,
          quantityMilli: qty.toString(),
          costKobo: cost.toString(),
          writtenDownKobo: held.toString(),
          unitValueKobo: x.unit as string | null,
          reviewedOn: x.reviewed as string | null,
          /** stock came in or was sold since, so the write-down no longer fits it */
          outOfDate: held > 0n && needed !== held,
        };
      });
      const reviews = (
        await tx.query(
          `SELECT w.*, w.review_date::text AS d, i.name FROM stock_write_downs w JOIN items i ON i.id = w.item_id
            ORDER BY w.created_at DESC LIMIT 100`,
        )
      ).rows.map((w) => ({
        id: w.id as string,
        number: w.number as string,
        item: w.name as string,
        date: w.d as string,
        changeKobo: String(w.change_kobo),
        reason: w.reason as string,
        entryId: w.entry_id as string,
        reversed: w.reversed_at !== null,
      }));
      const held = items.reduce((s, x) => s + BigInt(x.writtenDownKobo), 0n);
      return { items, reviews, writtenDownKobo: held.toString() };
    });
  }

  review(a: Actor, i: z.infer<typeof stockValueReviewSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      if (i.date > lagosDate(this.clock.now()))
        throw fail('INVALID_DATE', 422, 'The date cannot be in the future');
      const s = await this.stock(tx, i.itemId);
      const unit = BigInt(i.unitValueKobo);
      const change = stockLoss(s.cost, s.quantity, unit) - s.held;
      if (change === 0n)
        throw fail(
          'NOTHING_TO_CHANGE',
          409,
          s.held > 0n
            ? `${s.name} is written down by the right amount already`
            : `${s.name} will bring in at least what it cost, so there is nothing to write down`,
        );
      await ensureMapped(tx, a.tenantId, ['INVENTORY_ALLOWANCE', 'INVENTORY_WRITE_DOWN']);
      const id = randomUUID();
      const number = await nextNumber(tx, a.tenantId, 'stock_write_down', 'SWD-');
      const down = change > 0n;
      const size = down ? change : -change;
      const entry = await this.posting.post(tx, a.tenantId, {
        entryDate: i.date,
        sourceType: 'stock_write_down',
        sourceId: id,
        currency: 'NGN',
        memo: `${s.name} ${down ? 'written down' : 'write-down taken back'} (${number}): ${i.reason}`,
        postedBy: a.userId,
        journalType: 'J21',
        lines: down
          ? [
              { accountKey: 'INVENTORY_WRITE_DOWN', debit: size },
              { accountKey: 'INVENTORY_ALLOWANCE', credit: size },
            ]
          : [
              { accountKey: 'INVENTORY_ALLOWANCE', debit: size },
              { accountKey: 'INVENTORY_WRITE_DOWN', credit: size },
            ],
      });
      await tx.query(
        `INSERT INTO stock_write_downs (id, tenant_id, number, item_id, review_date, unit_value_kobo, quantity_milli, cost_kobo, change_kobo, reason, entry_id, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [
          id,
          a.tenantId,
          number,
          i.itemId,
          i.date,
          unit.toString(),
          s.quantity.toString(),
          s.cost.toString(),
          change.toString(),
          i.reason,
          entry.id,
          a.userId,
        ],
      );
      await this.audit.record(tx, {
        module: 'inventory',
        action: down ? 'stock_written_down' : 'stock_write_down_reversed',
        category: 'financial',
        entityType: 'stock_write_down',
        entityId: id,
        summary: `${s.name} ${down ? 'written down' : 'write-down taken back'} by ${formatNaira(size)}: ${i.reason}`,
      });
      return {
        id,
        number,
        changeKobo: change.toString(),
        writtenDownKobo: (s.held + change).toString(),
        entryId: entry.id,
      };
    });
  }

  private async undo(tx: Tx, e: UndoEntry) {
    const w = (
      await tx.query(
        `SELECT w.id, w.number, EXISTS (SELECT 1 FROM stock_write_downs n WHERE n.item_id = w.item_id AND n.reversed_at IS NULL
                                           AND n.created_at > w.created_at) AS later
           FROM stock_write_downs w WHERE w.entry_id = $1 AND w.reversed_at IS NULL FOR UPDATE`,
        [e.id],
      )
    ).rows[0];
    if (!w) throw fail('ALREADY_REVERSED', 409, 'This entry has already been reversed');
    if (w.later)
      throw usedSince(`The item was reviewed again after ${w.number}. Reverse the latest first`);
    await tx.query(`UPDATE stock_write_downs SET reversed_at = now() WHERE id = $1`, [w.id]);
    return {};
  }
}
