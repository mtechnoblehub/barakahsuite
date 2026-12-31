import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { toMilli } from '@barakah/contracts';
import type { stockAdjustmentSchema } from '@barakah/contracts';
import { AuditService } from '../audit/audit.service.js';
import { Clock } from '../common/clock.js';
import { PostingEngine } from '../core/ledger/posting.engine.js';
import { acrossBranches, DbService, type Tx } from '../db/db.service.js';
import { addLayer, costingMethod, issueFromLayers, takeLayers } from '../inventory/cost-layers.js';
import { applyReceipt, divHalfUp } from '../inventory/inventory.logic.js';
import { InventoryService } from '../inventory/inventory.service.js';
import { spreadByWeight } from './sales.logic.js';
import { ensureMapped, fail, lagosDate } from './shared.js';
import { syncInventoryItemToVendor } from '../vendor/vendor-inventory-sync.js';

export type StockKind =
  | 'purchase'
  | 'sale'
  | 'sale_return'
  | 'purchase_return'
  | 'adjustment'
  | 'cancellation'
  | 'receipt'
  | 'issue'
  | 'landed_cost'
  | 'transfer_in'
  | 'transfer_out'
  | 'opening';

interface Movement {
  itemId: string;

  quantityMilli: bigint;

  uomId?: string | null;
  kind: StockKind;
  sourceType: string;
  sourceId: string;
  date: string;
  warehouseId?: string;

  unitCost?: bigint;
  note?: string;
  /** for stock coming in: when this batch expires */
  expiryDate?: string | null;
  /** cancelling a document: the value its goods moved at, so the stock is put back exactly as it was */
  undoes?: bigint;
}

/** Goods a landed cost is added to, and the stock record they came in on. */
export interface LandedGoods {
  itemId: string;
  warehouseId: string;
  quantityMilli: bigint;
  sourceType: string;
  sourceId: string;
  /** the landed cost, or the supplier's credit, that changes what they cost */
  id: string;
  number: string;
  date: string;
  recordedAs?: 'landed_cost' | 'supplier_credit_note';
}
export interface BoughtGoods {
  itemId: string;
  name: string;
  warehouseId: string;
  quantityMilli: bigint;
  value: bigint;
  /** the stock record the goods came in on */
  sourceType: string;
  sourceId: string;
}

@Injectable()
export class StockService {
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(PostingEngine) private readonly posting: PostingEngine,
    @Inject(InventoryService) private readonly inventory: InventoryService,
    @Inject(Clock) private readonly clock: Clock,
  ) {}

  /** Where a branch's goods leave from or arrive. */
  warehouseFor(tx: Tx, tenantId: string, branchId: string | null, warehouseId?: string | null) {
    return this.inventory.warehouseFor(tx, tenantId, branchId, warehouseId);
  }

  warehouseBranch(tx: Tx, warehouseId: string) {
    return this.inventory.warehouseBranch(tx, warehouseId);
  }

  /** The warehouses a sale or a bill can use, the company default first. */
  async warehouses(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => ({
      warehouses: (
        await tx.query(
          `SELECT w.id, w.name, b.id AS branch_id, b.name AS branch_name FROM warehouses w
             LEFT JOIN branches b ON b.id = COALESCE(w.branch_id, (SELECT id FROM branches WHERE is_default LIMIT 1))
            WHERE w.is_active ORDER BY w.is_default DESC, w.created_at`,
        )
      ).rows.map((x) => ({
        id: x.id as string,
        name: x.name as string,
        branchId: (x.branch_id as string | null) ?? null,
        branchName: (x.branch_name as string | null) ?? null,
      })),
    }));
  }

  /** What is in stock: in one warehouse, or in every one this person can see. */
  async onHand(tx: Tx, itemIds?: string[], warehouseId?: string): Promise<Map<string, bigint>> {
    const r = await tx.query(
      `SELECT i.id, COALESCE(SUM(sb.quantity_milli), 0) AS q
         FROM items i
         LEFT JOIN stock_balances sb ON sb.item_id = i.id AND sb.tenant_id = i.tenant_id
                                    AND ($2::uuid IS NULL OR sb.warehouse_id = $2)
        WHERE i.track_stock AND ($1::uuid[] IS NULL OR i.id = ANY($1::uuid[]))
        GROUP BY i.id`,
      [itemIds ?? null, warehouseId ?? null],
    );
    return new Map(r.rows.map((x) => [x.id as string, BigInt(x.q)]));
  }

  private async policy(tx: Tx): Promise<'block' | 'warn' | 'allow'> {
    return ((await tx.query(`SELECT negative_stock_policy FROM tenant_settings`)).rows[0]
      ?.negative_stock_policy ?? 'block') as 'block' | 'warn' | 'allow';
  }

  async record(
    tx: Tx,
    tenantId: string,
    userId: string | null,
    moves: Movement[],
    opts: { checkNegative?: boolean } = { checkNegative: true },
  ): Promise<bigint> {
    if (!moves.length) return 0n;
    const itemIds = [...new Set(moves.map((m) => m.itemId))];
    const trackedRows = await tx.query(
      `SELECT id, name, unit, cost_price FROM items WHERE track_stock AND id = ANY($1::uuid[])`,
      [itemIds],
    );
    const trackedMap = new Map(
      trackedRows.rows.map((x) => [
        x.id as string,
        {
          name: x.name as string,
          unit: (x.unit as string | null) ?? null,
          costPrice: BigInt(x.cost_price ?? 0),
        },
      ]),
    );

    const live = moves.filter((m) => trackedMap.has(m.itemId) && m.quantityMilli !== 0n);
    if (!live.length) return 0n;

    const defaultWh = await this.inventory.ensureDefaultWarehouse(tx, tenantId);
    const resolved = [];
    for (const m of live) {
      let quantityMilli = m.quantityMilli;
      let unitCost = m.unitCost;
      if (m.uomId) {
        const factor = await this.inventory.conversionFactorToBase(tx, m.itemId, m.uomId);
        if (factor !== 1000n) {
          const sign = quantityMilli < 0n ? -1n : 1n;
          const absBase = divHalfUp(
            (quantityMilli < 0n ? -quantityMilli : quantityMilli) * factor,
            1000n,
          );
          quantityMilli = sign * absBase;
          if (unitCost !== undefined && factor > 0n) {
            unitCost = divHalfUp(unitCost * 1000n, factor);
          }
        }
      }
      resolved.push({ ...m, quantityMilli, unitCost, warehouseId: m.warehouseId ?? defaultWh });
    }

    // Lock (itemId, warehouseId) rows in deterministic sorted order to avoid deadlocks.
    const lockKeys = new Map<string, { itemId: string; warehouseId: string }>();
    for (const m of resolved) {
      lockKeys.set(`${m.itemId}:${m.warehouseId}`, {
        itemId: m.itemId,
        warehouseId: m.warehouseId,
      });
    }
    const sortedLocks = [...lockKeys.values()].sort((a, b) =>
      a.itemId !== b.itemId
        ? a.itemId.localeCompare(b.itemId)
        : a.warehouseId.localeCompare(b.warehouseId),
    );
    const balances = new Map<string, { quantityMilli: bigint; avgCost: bigint; value: bigint }>();
    for (const k of sortedLocks) {
      balances.set(
        `${k.itemId}:${k.warehouseId}`,
        await this.inventory.lockBalance(tx, tenantId, k.itemId, k.warehouseId),
      );
    }

    // Snapshot pre-movement total on-hand per item for low-stock alerts.
    const liveItemIds = [...new Set(resolved.map((m) => m.itemId))];
    const prevTotals = await acrossBranches(tx, () => this.onHand(tx, liveItemIds));

    const negPolicy = await this.policy(tx);
    const method = await costingMethod(tx);
    let totalAbsValue = 0n;

    for (const m of resolved) {
      const key = `${m.itemId}:${m.warehouseId}`;
      const cur = balances.get(key)!;
      const info = trackedMap.get(m.itemId)!;

      if (m.quantityMilli < 0n) {
        const outQty = -m.quantityMilli;
        if (opts.checkNegative && negPolicy === 'block' && cur.quantityMilli - outQty < 0n) {
          throw fail(
            'INSUFFICIENT_STOCK',
            409,
            `Not enough ${info.name} in stock: ${fmt(cur.quantityMilli)}${info.unit ? ` ${info.unit}` : ''} on hand`,
          );
        }
        if (opts.checkNegative && negPolicy === 'block')
          await this.inventory.assertThereSince(tx, m, cur.quantityMilli, outQty, info);
        const taken = await takeLayers(
          tx,
          m.itemId,
          m.warehouseId,
          outQty,
          method,
          m.undoes === undefined ? undefined : m,
        );
        let moved = issueFromLayers(cur, outQty, taken, method, m.unitCost ?? info.costPrice);
        const keepQty = cur.quantityMilli - outQty;
        // Goods still here leave at what they came in at. If some have been sold since, what is left may not hold
        // that much value: they then leave at what they are held at, and the caller posts the difference.
        if (m.undoes !== undefined && keepQty > 0n && cur.value >= m.undoes) {
          const value = cur.value - m.undoes;
          moved = {
            unitCost: divHalfUp(m.undoes * 1000n, outQty),
            valueDelta: -m.undoes,
            next: {
              quantityMilli: keepQty,
              avgCost: divHalfUp(value * 1000n, keepQty),
              value,
            },
          };
        }
        balances.set(key, moved.next);
        totalAbsValue += -moved.valueDelta;

        await tx.query(
          `INSERT INTO stock_movements
             (id, tenant_id, item_id, warehouse_id, movement_date, quantity_milli, kind,
              unit_cost, value, balance_qty_milli, source_type, source_id, note, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
          [
            randomUUID(),
            tenantId,
            m.itemId,
            m.warehouseId,
            m.date,
            m.quantityMilli.toString(),
            m.kind,
            moved.unitCost.toString(),
            moved.valueDelta.toString(),
            moved.next.quantityMilli.toString(),
            m.sourceType,
            m.sourceId,
            m.note ?? null,
            userId,
          ],
        );
      } else {
        const unitCost = m.unitCost ?? (cur.avgCost > 0n ? cur.avgCost : info.costPrice);
        const moved = applyReceipt(cur, m.quantityMilli, unitCost);
        if (m.undoes !== undefined) {
          // back in at exactly the value that left, not at a unit cost that was rounded
          const n = moved.next;
          n.value += m.undoes - moved.valueDelta;
          if (n.quantityMilli > 0n && n.value > 0n)
            n.avgCost = divHalfUp(n.value * 1000n, n.quantityMilli);
          moved.valueDelta = m.undoes;
        }
        balances.set(key, moved.next);
        totalAbsValue += moved.valueDelta;
        // stock that only fills a shortfall below zero is already gone; only what is left over is a layer
        const layerQty =
          cur.quantityMilli < 0n
            ? moved.next.quantityMilli > 0n
              ? moved.next.quantityMilli
              : 0n
            : m.quantityMilli;
        await addLayer(tx, {
          tenantId,
          itemId: m.itemId,
          warehouseId: m.warehouseId,
          date: m.date,
          qtyMilli: layerQty,
          unitCost: moved.unitCost,
          expiryDate: m.expiryDate ?? null,
          sourceType: m.sourceType,
          sourceId: m.sourceId,
        });

        await tx.query(
          `INSERT INTO stock_movements
             (id, tenant_id, item_id, warehouse_id, movement_date, quantity_milli, kind,
              unit_cost, value, balance_qty_milli, source_type, source_id, note, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
          [
            randomUUID(),
            tenantId,
            m.itemId,
            m.warehouseId,
            m.date,
            m.quantityMilli.toString(),
            m.kind,
            moved.unitCost.toString(),
            moved.valueDelta.toString(),
            moved.next.quantityMilli.toString(),
            m.sourceType,
            m.sourceId,
            m.note ?? null,
            userId,
          ],
        );
      }
    }

    // Persist updated warehouse balances.
    for (const k of sortedLocks) {
      const next = balances.get(`${k.itemId}:${k.warehouseId}`)!;
      await tx.query(
        `UPDATE stock_balances
            SET quantity_milli=$3, avg_cost=$4, value=$5, updated_at=now()
          WHERE item_id=$1 AND warehouse_id=$2`,
        [
          k.itemId,
          k.warehouseId,
          next.quantityMilli.toString(),
          next.avgCost.toString(),
          next.value.toString(),
        ],
      );
    }

    // Emit low-stock alerts & sync Vendor Network stock for any tracked item.
    // Both are about the whole company, whichever branch this person works in.
    await acrossBranches(tx, async () => {
      const nextTotals = await this.onHand(tx, liveItemIds);
      for (const itemId of liveItemIds) {
        await this.inventory.checkLowStockAlert(
          tx,
          tenantId,
          itemId,
          prevTotals.get(itemId) ?? 0n,
          nextTotals.get(itemId) ?? 0n,
        );
        await syncInventoryItemToVendor(tx, tenantId, itemId);
      }
    });

    return totalAbsValue;
  }

  /** The open batches these goods came in as, with the stock record they sit in, both locked. */
  private async batches(tx: Tx, tenantId: string, g: LandedGoods) {
    const cur = await this.inventory.lockBalance(tx, tenantId, g.itemId, g.warehouseId);
    const layers = (
      await tx.query(
        `SELECT id, unit_cost, qty_remaining_milli FROM stock_layers
          WHERE item_id=$1 AND warehouse_id=$2 AND source_type=$3 AND source_id=$4 ORDER BY created_at, id FOR UPDATE`,
        [g.itemId, g.warehouseId, g.sourceType, g.sourceId],
      )
    ).rows;
    const left = layers.reduce((t, l) => t + BigInt(l.qty_remaining_milli), 0n);
    return { cur, layers, left };
  }

  private async reprice(
    tx: Tx,
    a: { tenantId: string; userId: string },
    g: LandedGoods,
    by: bigint,
    b: Awaited<ReturnType<StockService['batches']>>,
  ) {
    const value = b.cur.value + by;
    await tx.query(
      `UPDATE stock_balances SET value=$3, avg_cost=$4, updated_at=now() WHERE item_id=$1 AND warehouse_id=$2`,
      [
        g.itemId,
        g.warehouseId,
        value.toString(),
        (b.cur.quantityMilli > 0n
          ? divHalfUp(value * 1000n, b.cur.quantityMilli)
          : b.cur.avgCost
        ).toString(),
      ],
    );
    if (b.left > 0n) {
      const each = divHalfUp((by < 0n ? -by : by) * 1000n, b.left);
      for (const l of b.layers) {
        const cost = BigInt(l.unit_cost) + (by < 0n ? -each : each);
        if (BigInt(l.qty_remaining_milli) > 0n)
          await tx.query(`UPDATE stock_layers SET unit_cost=$2 WHERE id=$1`, [
            l.id,
            (cost < 0n ? 0n : cost).toString(),
          ]);
      }
    }
    await tx.query(
      `INSERT INTO stock_movements
         (id, tenant_id, item_id, warehouse_id, movement_date, quantity_milli, kind, unit_cost, value, balance_qty_milli, source_type, source_id, note, created_by, created_at)
       VALUES ($1,$2,$3,$4,$5,0,'landed_cost',0,$6,$7,$11,$8,$9,$10,clock_timestamp())`,
      [
        randomUUID(),
        a.tenantId,
        g.itemId,
        g.warehouseId,
        g.date,
        by.toString(),
        b.cur.quantityMilli.toString(),
        g.id,
        g.number,
        a.userId,
        g.recordedAs ?? 'landed_cost',
      ],
    );
  }

  /** The part of a charge or credit that belongs to goods still in the store. */
  private partLeft(
    g: LandedGoods & { share: bigint },
    b: Awaited<ReturnType<StockService['batches']>>,
  ): bigint {
    const onHand = b.cur.quantityMilli > 0n ? b.cur.quantityMilli : 0n;
    // goods from before batches were kept: as many of them as the store could still hold
    let left = b.layers.length ? b.left : onHand;
    if (left > onHand) left = onHand;
    if (left > g.quantityMilli) left = g.quantityMilli;
    return (g.share * left) / g.quantityMilli;
  }

  /** Makes goods bought earlier cheaper, never below nothing. Returns what came off the stock. */
  private async lowerCost(
    tx: Tx,
    a: { tenantId: string; userId: string },
    g: LandedGoods & { share: bigint },
  ): Promise<bigint> {
    const b = await this.batches(tx, a.tenantId, g);
    const part = this.partLeft(g, b);
    const off = part > b.cur.value ? b.cur.value : part;
    if (off <= 0n) return 0n;
    await this.reprice(tx, a, g, -off, b);
    return off;
  }

  /** Adds a charge to goods that came in earlier. Returns the part that belongs to goods still in the store. */
  async addCost(
    tx: Tx,
    a: { tenantId: string; userId: string },
    g: LandedGoods & { share: bigint },
  ): Promise<bigint> {
    const b = await this.batches(tx, a.tenantId, g);
    const toStock = this.partLeft(g, b);
    if (toStock > 0n) await this.reprice(tx, a, g, toStock, b);
    return toStock;
  }

  /** Takes such a charge off again, while the goods have not moved since. */
  async removeCost(
    tx: Tx,
    a: { tenantId: string; userId: string },
    g: LandedGoods & { toStock: bigint },
  ): Promise<void> {
    const moved = await tx.query(
      `SELECT 1 FROM stock_movements m WHERE m.item_id=$1 AND m.warehouse_id=$2 AND m.source_id <> $3
          AND m.created_at > (SELECT MIN(created_at) FROM stock_movements WHERE source_type='landed_cost' AND source_id=$3)`,
      [g.itemId, g.warehouseId, g.id],
    );
    if (moved.rowCount)
      throw fail(
        'GOODS_HAVE_MOVED',
        409,
        'Some of these goods have moved since, so the cost cannot be taken off again. Correct it with a stock adjustment',
      );
    await this.reprice(tx, a, g, -g.toStock, await this.batches(tx, a.tenantId, g));
  }

  /** The goods go back to the warehouse they moved through, even one of a branch this person does not see. */
  async reverseDocument(
    tx: Tx,
    tenantId: string,
    userId: string,
    sourceType: string,
    sourceId: string,
    date: string,
  ) {
    await acrossBranches(tx, () =>
      this.reverseIn(tx, tenantId, userId, sourceType, sourceId, date),
    );
  }

  private async reverseIn(
    tx: Tx,
    tenantId: string,
    userId: string,
    sourceType: string,
    sourceId: string,
    date: string,
  ) {
    const r = await tx.query(
      `SELECT item_id, warehouse_id, SUM(quantity_milli) AS q, MAX(unit_cost) AS uc, SUM(value) AS v
         FROM stock_movements
        WHERE source_type=$1 AND source_id=$2
        GROUP BY item_id, warehouse_id
       HAVING SUM(quantity_milli) <> 0`,
      [sourceType, sourceId],
    );
    const back = r.rows.map((x) => {
      const worth = BigInt(x.v ?? 0);
      const unitCost = BigInt(x.uc ?? 0);
      return {
        itemId: x.item_id as string,
        warehouseId: (x.warehouse_id as string | null) ?? undefined,
        quantityMilli: -BigInt(x.q),
        unitCost,
        // a movement from before values were kept has none: it is worked out from the unit cost as before
        undoes: worth === 0n && unitCost > 0n ? undefined : worth < 0n ? -worth : worth,
        kind: 'cancellation' as const,
        sourceType,
        sourceId,
        date,
      };
    });
    const loose = { checkNegative: false };
    await this.record(
      tx,
      tenantId,
      userId,
      back.filter((m) => m.quantityMilli > 0n),
      loose,
    );
    const out = back.filter((m) => m.quantityMilli < 0n);
    const left = await this.record(tx, tenantId, userId, out, loose);
    if (out.some((m) => m.undoes === undefined)) return;

    // The ledger gave back what the goods were bought for. Where the stock could not, the difference is a cost of the
    // goods already sold, so the stock account and the stock itself still agree.
    const tracked = new Set(
      (
        await tx.query(`SELECT id FROM items WHERE track_stock AND id = ANY($1::uuid[])`, [
          out.map((m) => m.itemId),
        ])
      ).rows.map((x) => x.id as string),
    );
    const bought = out.reduce((t, m) => (tracked.has(m.itemId) ? t + m.undoes! : t), 0n);
    const gap = bought - left;
    if (gap === 0n) return;
    await ensureMapped(tx, tenantId, ['PURCHASE_VARIANCE']);
    const size = gap < 0n ? -gap : gap;
    await this.posting.post(tx, tenantId, {
      entryDate: date,
      sourceType: 'stock_cancellation',
      sourceId,
      branchId: out[0]!.warehouseId
        ? ((await this.warehouseBranch(tx, out[0]!.warehouseId)) ?? undefined)
        : undefined,
      currency: 'NGN',
      memo: 'Cost difference on cancelled goods that were partly used',
      postedBy: userId,
      lines:
        gap > 0n
          ? [
              { accountKey: 'INVENTORY', debit: size },
              { accountKey: 'PURCHASE_VARIANCE', credit: size },
            ]
          : [
              { accountKey: 'PURCHASE_VARIANCE', debit: size },
              { accountKey: 'INVENTORY', credit: size },
            ],
    });
  }

  private async movesStock(
    tx: Tx,
    table: 'sales_invoice_lines' | 'bill_lines',
    key: 'invoice_id' | 'bill_id',
    id: string,
  ): Promise<boolean> {
    return Boolean(
      (
        await tx.query(
          `SELECT 1 FROM ${table} l JOIN items i ON i.id = l.item_id WHERE l.${key}=$1 AND i.track_stock LIMIT 1`,
          [id],
        )
      ).rowCount,
    );
  }

  async forInvoice(
    tx: Tx,
    tenantId: string,
    userId: string,
    invoiceId: string,
    date: string,
    from: { branchId: string | null; warehouseId: string | null },
  ): Promise<bigint> {
    if (!(await this.movesStock(tx, 'sales_invoice_lines', 'invoice_id', invoiceId))) return 0n;
    const warehouseId = await this.warehouseFor(tx, tenantId, from.branchId, from.warehouseId);
    if (warehouseId !== from.warehouseId)
      await tx.query(`UPDATE sales_invoices SET warehouse_id=$2 WHERE id=$1`, [
        invoiceId,
        warehouseId,
      ]);
    const r = await tx.query(
      `SELECT item_id, SUM(quantity_milli) AS q, MAX(unit_cost) AS uc
         FROM sales_invoice_lines
        WHERE invoice_id=$1 AND item_id IS NOT NULL
        GROUP BY item_id`,
      [invoiceId],
    );
    return this.record(
      tx,
      tenantId,
      userId,
      r.rows.map((x) => ({
        itemId: x.item_id as string,
        warehouseId,
        quantityMilli: -BigInt(x.q),
        unitCost: x.uc !== null && x.uc !== undefined ? BigInt(x.uc) : undefined,
        kind: 'sale' as const,
        sourceType: 'sales_invoice',
        sourceId: invoiceId,
        date,
      })),
    );
  }

  async forBill(
    tx: Tx,
    tenantId: string,
    userId: string,
    billId: string,
    date: string,
    into: { branchId: string | null; warehouseId: string | null },
    /** goods already in stock from a goods receipt, which the bill does not bring in again */
    already: Map<string, { quantityMilli: bigint; billed: bigint }> = new Map(),
  ) {
    if (!(await this.movesStock(tx, 'bill_lines', 'bill_id', billId))) return;
    const warehouseId = await this.warehouseFor(tx, tenantId, into.branchId, into.warehouseId);
    if (warehouseId !== into.warehouseId)
      await tx.query(`UPDATE bills SET warehouse_id=$2 WHERE id=$1`, [billId, warehouseId]);
    const r = await tx.query(
      `SELECT item_id, SUM(quantity_milli) AS q, SUM(net) AS net_total
         FROM bill_lines
        WHERE bill_id=$1 AND item_id IS NOT NULL
        GROUP BY item_id`,
      [billId],
    );
    await this.record(
      tx,
      tenantId,
      userId,
      r.rows.map((x) => {
        const got = already.get(x.item_id as string);
        const qty = BigInt(x.q) - (got?.quantityMilli ?? 0n);
        const net = BigInt(x.net_total ?? 0) - (got?.billed ?? 0n);
        const unitCost = qty > 0n ? divHalfUp(net * 1000n, qty) : 0n;
        return {
          itemId: x.item_id as string,
          warehouseId,
          quantityMilli: qty,
          unitCost,
          kind: 'purchase' as const,
          sourceType: 'bill',
          sourceId: billId,
          date,
        };
      }),
    );
  }

  /**
   * Goods a customer sent back. They return at what they cost when this invoice sold them, not at today's average, so
   * the cost of the sale is undone exactly. Returns the value put back, for the ledger to post.
   */
  async forSalesReturn(
    tx: Tx,
    tenantId: string,
    userId: string,
    creditNoteId: string,
    invoiceId: string,
    lines: Array<{ itemId?: string; returned?: boolean; quantityMilli: string }>,
    date: string,
  ): Promise<bigint> {
    return acrossBranches(tx, () =>
      this.salesReturnIn(tx, tenantId, userId, creditNoteId, invoiceId, lines, date),
    );
  }

  private async salesReturnIn(
    tx: Tx,
    tenantId: string,
    userId: string,
    creditNoteId: string,
    invoiceId: string,
    lines: Array<{ itemId?: string; returned?: boolean; quantityMilli: string }>,
    date: string,
  ): Promise<bigint> {
    const back = lines.filter((l) => l.itemId && l.returned);
    if (!back.length) return 0n;
    const sold = await tx.query(
      `SELECT i.id, i.track_stock, m.warehouse_id, COALESCE(m.unit_cost, l.unit_cost) AS unit_cost
         FROM items i
         LEFT JOIN (SELECT item_id, MIN(warehouse_id::text)::uuid AS warehouse_id, ROUND(SUM(value) * 1000 / NULLIF(SUM(quantity_milli), 0)) AS unit_cost
                      FROM stock_movements
                     WHERE source_type = 'sales_invoice' AND source_id = $1 AND kind = 'sale'
                     GROUP BY item_id) m ON m.item_id = i.id
         LEFT JOIN (SELECT item_id, ROUND(SUM(unit_cost::numeric * quantity_milli) / NULLIF(SUM(quantity_milli), 0)) AS unit_cost
                      FROM sales_invoice_lines
                     WHERE invoice_id = $1 AND unit_cost IS NOT NULL
                     GROUP BY item_id) l ON l.item_id = i.id
        WHERE i.id = ANY($2::uuid[])`,
      [invoiceId, [...new Set(back.map((l) => l.itemId!))]],
    );
    const info = new Map(
      sold.rows.map((x) => [
        x.id as string,
        {
          tracked: x.track_stock as boolean,
          warehouseId: (x.warehouse_id as string | null) ?? undefined,
          unitCost: x.unit_cost === null ? undefined : BigInt(x.unit_cost),
        },
      ]),
    );
    // goods sold before they were counted never left a warehouse: they go where this invoice sells from
    const inv = (
      await tx.query(`SELECT branch_id, warehouse_id FROM sales_invoices WHERE id=$1`, [invoiceId])
    ).rows[0];
    const other = back.some((l) => {
      const x = info.get(l.itemId!);
      return x?.tracked && !x.warehouseId;
    })
      ? ((inv?.warehouse_id as string | null) ??
        (await this.warehouseFor(tx, tenantId, inv?.branch_id ?? null)))
      : undefined;
    const tracked = await this.record(
      tx,
      tenantId,
      userId,
      back.map((l) => ({
        itemId: l.itemId!,
        warehouseId: info.get(l.itemId!)?.warehouseId ?? other,
        quantityMilli: BigInt(l.quantityMilli),
        unitCost: info.get(l.itemId!)?.unitCost,
        kind: 'sale_return' as const,
        sourceType: 'credit_note',
        sourceId: creditNoteId,
        date,
      })),
      { checkNegative: false },
    );
    // An item that is not counted still had its set cost posted when it was sold, so that comes back too.
    const uncounted = back.reduce((t, l) => {
      const x = info.get(l.itemId!);
      return x && !x.tracked && x.unitCost
        ? t + divHalfUp(x.unitCost * BigInt(l.quantityMilli), 1000n)
        : t;
    }, 0n);
    return tracked + uncounted;
  }

  /** The goods these bills brought in: with the bill itself, or earlier on a goods receipt the bill covered. */
  async broughtBy(tx: Tx, billIds: string[]): Promise<BoughtGoods[]> {
    const read = () =>
      tx.query(
        `SELECT m.item_id, i.name, m.warehouse_id, m.quantity_milli AS q, m.value, m.source_type, m.source_id
         FROM stock_movements m JOIN items i ON i.id = m.item_id
        WHERE m.source_type = 'bill' AND m.source_id = ANY($1::uuid[]) AND m.kind = 'purchase'
        UNION ALL
       SELECT g.item_id, i.name, m.warehouse_id, x.quantity_milli, x.value, 'goods_receipt', g.receipt_id
         FROM bill_receipt_matches x JOIN goods_receipt_stock g ON g.id = x.receipt_stock_id JOIN items i ON i.id = g.item_id
         JOIN LATERAL (SELECT warehouse_id FROM stock_movements s WHERE s.source_type = 'goods_receipt' AND s.source_id = g.receipt_id
                          AND s.item_id = g.item_id AND s.quantity_milli > 0 ORDER BY s.created_at LIMIT 1) m ON true
        WHERE x.bill_id = ANY($1::uuid[])
        ORDER BY 1, 3, 7`,
        [billIds],
      );
    const r = await acrossBranches(tx, read);
    return r.rows.map((x) => ({
      itemId: x.item_id,
      name: x.name,
      warehouseId: x.warehouse_id,
      quantityMilli: BigInt(x.q),
      value: BigInt(x.value),
      sourceType: x.source_type,
      sourceId: x.source_id,
    }));
  }

  /**
   * What each line of a supplier's credit takes off the value of the stock, in the lines' order. Goods sent back leave at
   * what they are held at. Goods kept become cheaper, as far as they are still in the store.
   */
  async forSupplierCredit(
    tx: Tx,
    a: { tenantId: string; userId: string },
    cn: {
      id: string;
      number: string;
      date: string;
      billId: string;
      lines: Array<{ itemId?: string; returned?: boolean; quantityMilli: string; net: string }>;
    },
  ): Promise<Array<bigint | null>> {
    return acrossBranches(tx, () => this.supplierCreditIn(tx, a, cn));
  }

  private async supplierCreditIn(
    tx: Tx,
    a: { tenantId: string; userId: string },
    cn: {
      id: string;
      number: string;
      date: string;
      billId: string;
      lines: Array<{ itemId?: string; returned?: boolean; quantityMilli: string; net: string }>;
    },
  ): Promise<Array<bigint | null>> {
    const ids = cn.lines.flatMap((l) => (l.itemId ? [l.itemId] : []));
    if (!ids.length) return cn.lines.map(() => null);
    const tracked = new Set(
      (
        await tx.query(`SELECT id FROM items WHERE track_stock AND id = ANY($1::uuid[])`, [ids])
      ).rows.map((x) => x.id as string),
    );
    const bought = await this.broughtBy(tx, [cn.billId]);
    const off: Array<bigint | null> = [];
    for (const l of cn.lines) {
      if (!l.itemId || !tracked.has(l.itemId)) {
        off.push(null);
        continue;
      }
      if (l.returned) {
        // they leave from where they came in; one bill's goods can have come into more than one warehouse
        const from = await this.returnFrom(
          tx,
          a.tenantId,
          cn,
          bought,
          l.itemId,
          BigInt(l.quantityMilli),
        );
        off.push(
          await this.record(
            tx,
            a.tenantId,
            a.userId,
            from.map((f) => ({
              itemId: l.itemId!,
              warehouseId: f.warehouseId,
              quantityMilli: -f.quantityMilli,
              kind: 'purchase_return' as const,
              sourceType: 'supplier_credit_note',
              sourceId: cn.id,
              date: cn.date,
            })),
          ),
        );
        continue;
      }
      const goods = bought.filter((g) => g.itemId === l.itemId);
      const shares = goods.length
        ? spreadByWeight(
            BigInt(l.net),
            goods.map((g) => g.quantityMilli),
          )
        : [];
      let cheaper = 0n;
      for (const [k, g] of goods.entries())
        cheaper += await this.lowerCost(tx, a, {
          ...g,
          share: shares[k]!,
          id: cn.id,
          number: cn.number,
          date: cn.date,
          recordedAs: 'supplier_credit_note',
        });
      off.push(cheaper);
    }
    return off;
  }

  private async returnFrom(
    tx: Tx,
    tenantId: string,
    cn: { billId: string },
    bought: BoughtGoods[],
    itemId: string,
    quantityMilli: bigint,
  ): Promise<Array<{ warehouseId: string; quantityMilli: bigint }>> {
    const cameTo = [
      ...new Set(bought.filter((g) => g.itemId === itemId).map((g) => g.warehouseId)),
    ];
    if (!cameTo.length) {
      const b = (
        await tx.query(`SELECT branch_id, warehouse_id FROM bills WHERE id=$1`, [cn.billId])
      ).rows[0];
      cameTo.push(
        (b?.warehouse_id as string | null) ??
          (await this.warehouseFor(tx, tenantId, b?.branch_id ?? null)),
      );
    }
    const out: Array<{ warehouseId: string; quantityMilli: bigint }> = [];
    let left = quantityMilli;
    for (const [k, warehouseId] of cameTo.entries()) {
      const there = (await this.onHand(tx, [itemId], warehouseId)).get(itemId) ?? 0n;
      // whatever the others cannot cover is asked of the last one, which then says there is not enough
      const take = k === cameTo.length - 1 || there >= left ? left : there > 0n ? there : 0n;
      if (take > 0n) out.push({ warehouseId, quantityMilli: take });
      left -= take;
      if (left <= 0n) break;
    }
    return out;
  }

  async adjust(
    a: { tenantId: string; userId: string },
    itemId: string,
    i: z.infer<typeof stockAdjustmentSchema>,
  ) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const item = (
        await tx.query(`SELECT id, name, track_stock, cost_price FROM items WHERE id=$1`, [itemId])
      ).rows[0];
      if (!item) throw fail('ITEM_NOT_FOUND', 404, 'Item not found');
      if (!item.track_stock)
        throw fail(
          'NOT_TRACKED',
          409,
          'Stock is not counted for this item. Turn on "Count this item in stock" first',
        );
      if (i.date > lagosDate(this.clock.now()))
        throw fail('FUTURE_DATE', 422, 'An adjustment cannot be dated in the future');
      const qty = toMilli(i.quantity.replace('-', '')) * (i.quantity.startsWith('-') ? -1n : 1n);
      if (qty === 0n)
        throw fail('ZERO_ADJUSTMENT', 422, 'The quantity to add or remove cannot be zero');
      const id = randomUUID();
      const warehouseId = await this.warehouseFor(tx, a.tenantId, null);
      const value = await this.record(tx, a.tenantId, a.userId, [
        {
          itemId,
          warehouseId,
          quantityMilli: qty,
          kind: 'adjustment',
          sourceType: 'stock_adjustment',
          sourceId: id,
          date: i.date,
          note: i.reason,
        },
      ]);
      if (value > 0n) {
        if (!i.accountId)
          throw fail(
            'ACCOUNT_REQUIRED',
            422,
            'Choose the account the value goes to: an expense for a loss, equity for opening stock',
          );
        const x = (
          await tx.query(`SELECT code, type, is_active FROM accounts WHERE id=$1`, [i.accountId])
        ).rows[0];
        if (!x || !x.is_active || !['expense', 'equity', 'income'].includes(x.type))
          throw fail(
            'INVALID_ACCOUNT',
            422,
            'Choose an active expense, equity or income account for the value',
          );
        await this.posting.post(tx, a.tenantId, {
          entryDate: i.date,
          sourceType: 'stock_adjustment',
          sourceId: id,
          branchId: (await this.warehouseBranch(tx, warehouseId)) ?? undefined,
          currency: 'NGN',
          memo: `Stock adjustment: ${item.name}. ${i.reason}`,
          postedBy: a.userId,
          lines:
            qty > 0n
              ? [
                  { accountKey: 'INVENTORY', debit: value },
                  { accountCode: x.code, credit: value },
                ]
              : [
                  { accountCode: x.code, debit: value },
                  { accountKey: 'INVENTORY', credit: value },
                ],
        });
      }
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'stock_adjusted',
        category: 'financial',
        entityType: 'item',
        entityId: itemId,
        summary: `Stock of ${item.name} adjusted by ${fmt(qty)}: ${i.reason}`,
        changes: { quantity: { from: null, to: fmt(qty) } },
      });
      return { onHandMilli: ((await this.onHand(tx, [itemId])).get(itemId) ?? 0n).toString() };
    });
  }

  async history(tenantId: string, itemId: string, limit = 50) {
    return this.db.forTenant(tenantId, async (tx) => {
      const item = (
        await tx.query(`SELECT id, name, unit, track_stock FROM items WHERE id=$1`, [itemId])
      ).rows[0];
      if (!item) throw fail('ITEM_NOT_FOUND', 404, 'Item not found');
      const r = await tx.query(
        `SELECT m.id, m.movement_date::text AS d, m.quantity_milli, m.kind, m.source_type, m.source_id, m.note, u.name AS by, w.name AS warehouse_name
           FROM stock_movements m
           LEFT JOIN users u ON u.id = m.created_by
           LEFT JOIN warehouses w ON w.id = m.warehouse_id
          WHERE m.item_id=$1
          ORDER BY m.movement_date DESC, m.created_at DESC
          LIMIT $2`,
        [itemId, Math.min(limit, 200)],
      );
      return {
        item: {
          id: item.id as string,
          name: item.name as string,
          unit: (item.unit as string | null) ?? null,
          trackStock: item.track_stock as boolean,
        },
        onHandMilli: ((await this.onHand(tx, [itemId])).get(itemId) ?? 0n).toString(),
        movements: r.rows.map((x) => ({
          id: x.id as string,
          date: x.d as string,
          quantityMilli: String(x.quantity_milli),
          kind: x.kind as StockKind,
          sourceType: (x.source_type as string | null) ?? null,
          sourceId: (x.source_id as string | null) ?? null,
          warehouseName: (x.warehouse_name as string | null) ?? null,
          note: (x.note as string | null) ?? null,
          by: (x.by as string | null) ?? null,
        })),
      };
    });
  }
}

export const fmt = (milli: bigint): string => {
  const neg = milli < 0n;
  const v = neg ? -milli : milli;
  const f = (v % 1000n).toString().padStart(3, '0').replace(/0+$/, '');
  return `${neg ? '-' : ''}${v / 1000n}${f ? `.${f}` : ''}`;
};
