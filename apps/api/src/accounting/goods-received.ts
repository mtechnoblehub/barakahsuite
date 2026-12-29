import { randomUUID } from 'node:crypto';
import type { Tx } from '../db/db.service.js';
import { divHalfUp } from '../inventory/inventory.logic.js';

/** What a bill charges for goods that were already taken into stock when they arrived. */
export interface AlreadyReceived {
  /** by bill line: how much of its net is for goods already in stock */
  billedByLine: Map<number, bigint>;
  /** by item: quantity already in stock, and what the bill charges for it */
  byItem: Map<string, { quantityMilli: bigint; billed: bigint }>;
  value: bigint;
  billed: bigint;
}

/**
 * Matches a bill to this supplier's goods receipts that no bill has covered yet, oldest first, and marks them billed.
 * What is not matched is stock the bill itself brings in.
 */
export async function matchGoodsReceived(
  tx: Tx,
  tenantId: string,
  billId: string,
  contactId: string,
): Promise<AlreadyReceived> {
  const out: AlreadyReceived = {
    billedByLine: new Map(),
    byItem: new Map(),
    value: 0n,
    billed: 0n,
  };
  const lines = (
    await tx.query(
      `SELECT l.line_no, l.item_id, l.quantity_milli, l.net FROM bill_lines l
         JOIN items i ON i.id = l.item_id AND i.tenant_id = l.tenant_id AND i.track_stock
        WHERE l.bill_id=$1 ORDER BY l.line_no`,
      [billId],
    )
  ).rows;
  for (const l of lines) {
    const quantity = BigInt(l.quantity_milli);
    if (quantity <= 0n) continue;
    const open = (
      await tx.query(
        `SELECT id, quantity_milli, value, billed_milli, billed_value FROM goods_receipt_stock
          WHERE contact_id=$1 AND item_id=$2 AND billed_milli < quantity_milli
          ORDER BY received_date, created_at, id FOR UPDATE`,
        [contactId, l.item_id],
      )
    ).rows;
    let left = quantity;
    for (const g of open) {
      if (left <= 0n) break;
      const free = BigInt(g.quantity_milli) - BigInt(g.billed_milli);
      const take = left < free ? left : free;
      // the last of a receipt takes whatever value remains, so nothing is left behind by rounding
      const value =
        take === free
          ? BigInt(g.value) - BigInt(g.billed_value)
          : (BigInt(g.value) * take) / BigInt(g.quantity_milli);
      await tx.query(
        `UPDATE goods_receipt_stock SET billed_milli = billed_milli + $2, billed_value = billed_value + $3 WHERE id=$1`,
        [g.id, take.toString(), value.toString()],
      );
      await tx.query(
        `INSERT INTO bill_receipt_matches (id, tenant_id, bill_id, receipt_stock_id, quantity_milli, value) VALUES ($1,$2,$3,$4,$5,$6)`,
        [randomUUID(), tenantId, billId, g.id, take.toString(), value.toString()],
      );
      out.value += value;
      left -= take;
    }
    const matched = quantity - left;
    if (matched <= 0n) continue;
    const net = BigInt(l.net);
    const billed = left === 0n ? net : divHalfUp(net * matched, quantity);
    out.billedByLine.set(l.line_no as number, billed);
    out.billed += billed;
    const cur = out.byItem.get(l.item_id) ?? { quantityMilli: 0n, billed: 0n };
    out.byItem.set(l.item_id, {
      quantityMilli: cur.quantityMilli + matched,
      billed: cur.billed + billed,
    });
  }
  return out;
}

/** A cancelled bill leaves its goods received and waiting to be billed again. */
export async function unmatchGoodsReceived(tx: Tx, billId: string) {
  await tx.query(
    `UPDATE goods_receipt_stock g SET billed_milli = g.billed_milli - m.q, billed_value = g.billed_value - m.v
       FROM (SELECT receipt_stock_id, SUM(quantity_milli) AS q, SUM(value) AS v FROM bill_receipt_matches WHERE bill_id=$1 GROUP BY 1) m
      WHERE g.id = m.receipt_stock_id`,
    [billId],
  );
  await tx.query(`DELETE FROM bill_receipt_matches WHERE bill_id=$1`, [billId]);
}
