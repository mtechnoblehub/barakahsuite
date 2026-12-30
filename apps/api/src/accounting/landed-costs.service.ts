import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { landedCostSchema } from '@barakah/contracts';
import type { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { Clock } from '../common/clock.js';
import { PostingEngine } from '../core/ledger/posting.engine.js';
import { DbService, type Tx } from '../db/db.service.js';
import { spreadByWeight } from './sales.logic.js';
import { fail, lagosDate, nextNumber } from './shared.js';
import { type BoughtGoods, StockService } from './stock.service.js';
import { formatNaira } from '../notifications/format.js';

interface Actor {
  tenantId: string;
  userId: string;
}
/** Freight, duty and similar charges added to the cost of the goods they brought in. */
@Injectable()
export class LandedCostsService {
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(PostingEngine) private readonly posting: PostingEngine,
    @Inject(StockService) private readonly stock: StockService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(Clock) private readonly clock: Clock,
  ) {}

  private async view(tx: Tx, where: string, params: unknown[]) {
    const r = await tx.query(
      `SELECT l.*, l.cost_date::text AS d, b.number AS bill_number, c.name AS supplier, a.code, a.name AS account_name,
              (SELECT array_agg(g.number ORDER BY g.number) FROM bills g WHERE g.id = ANY(l.goods_bill_ids)) AS goods
         FROM landed_costs l JOIN bills b ON b.id = l.cost_bill_id JOIN contacts c ON c.id = b.contact_id JOIN accounts a ON a.id = l.account_id
        WHERE ${where} ORDER BY l.cost_date DESC, l.created_at DESC LIMIT 200`,
      params,
    );
    return r.rows.map((x) => ({
      id: x.id as string,
      number: x.number as string,
      date: x.d as string,
      costBill: { id: x.cost_bill_id as string, number: x.bill_number as string },
      supplier: x.supplier as string,
      account: `${x.code} ${x.account_name}`,
      basis: x.basis as 'value' | 'quantity',
      amount: String(x.amount),
      toStock: String(x.to_stock),
      toSold: String(x.to_sold),
      goodsBills: (x.goods ?? []) as string[],
      lines: (
        x.lines as Array<{ item: string; quantityMilli: string; share: string; toStock: string }>
      ).map(({ item, quantityMilli, share, toStock }) => ({ item, quantityMilli, share, toStock })),
      status: x.status as 'posted' | 'reversed',
      reversalReason: x.reversal_reason as string | null,
      entryId: x.entry_id as string,
    }));
  }

  /** What has been added so far, the charges on posted bills that can still be added, and the bills that brought goods. */
  list(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const charges = await tx.query(
        `SELECT b.id AS bill_id, b.number, b.bill_date::text AS date, c.name AS supplier, a.id AS account_id, a.code, a.name AS account_name,
                SUM(l.net) - COALESCE((SELECT SUM(x.amount) FROM landed_costs x WHERE x.cost_bill_id = b.id AND x.account_id = a.id AND x.status = 'posted'), 0) AS free
           FROM bills b JOIN bill_lines l ON l.bill_id = b.id JOIN contacts c ON c.id = b.contact_id JOIN accounts a ON a.id = l.account_id
           LEFT JOIN items i ON i.id = l.item_id
          WHERE b.status = 'posted' AND NOT a.is_control AND NOT COALESCE(i.track_stock, false)
          GROUP BY b.id, c.name, a.id ORDER BY b.bill_date DESC, b.number DESC LIMIT 300`,
      );
      const goods = await tx.query(
        `SELECT DISTINCT b.id, b.number, b.bill_date::text AS date, c.name AS supplier FROM bills b JOIN contacts c ON c.id = b.contact_id
           JOIN bill_lines l ON l.bill_id = b.id JOIN items i ON i.id = l.item_id AND i.track_stock
          WHERE b.status = 'posted' ORDER BY date DESC, b.number DESC LIMIT 300`,
      );
      return {
        landedCosts: await this.view(tx, 'true', []),
        charges: charges.rows
          .filter((x) => BigInt(x.free) > 0n)
          .map((x) => ({
            billId: x.bill_id as string,
            number: x.number as string,
            date: x.date as string,
            supplier: x.supplier as string,
            accountId: x.account_id as string,
            account: `${x.code} ${x.account_name}`,
            free: String(x.free),
          })),
        goodsBills: goods.rows as Array<{
          id: string;
          number: string;
          date: string;
          supplier: string;
        }>,
      };
    });
  }

  async create(a: Actor, i: z.infer<typeof landedCostSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const amount = BigInt(i.amount);
      if (amount <= 0n) throw fail('INVALID_AMOUNT', 422, 'The amount must be above zero');
      const billIds = [...new Set(i.goodsBillIds)];
      const bills = (
        await tx.query(
          `SELECT id, number, status, branch_id, bill_date::text AS d FROM bills WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`,
          [[...new Set([...billIds, i.costBillId])]],
        )
      ).rows;
      const cost = bills.find((b) => b.id === i.costBillId);
      if (!cost || billIds.some((id) => !bills.some((b) => b.id === id)))
        throw fail('BILL_NOT_FOUND', 404, 'Bill not found');
      for (const b of bills) {
        if (b.status !== 'posted')
          throw fail('BILL_NOT_POSTED', 409, `${b.number ?? 'A draft bill'} is not posted`);
        if (i.date < b.d) throw fail('DATE_TOO_EARLY', 422, `The date is before ${b.number}`);
      }
      const charge = (
        await tx.query(
          `SELECT a.code, a.is_control, SUM(l.net) AS net,
                  COALESCE((SELECT SUM(x.amount) FROM landed_costs x WHERE x.cost_bill_id=$1 AND x.account_id=$2 AND x.status='posted'), 0) AS done
             FROM bill_lines l JOIN accounts a ON a.id = l.account_id LEFT JOIN items i ON i.id = l.item_id
            WHERE l.bill_id=$1 AND l.account_id=$2 AND NOT COALESCE(i.track_stock, false) GROUP BY a.id`,
          [i.costBillId, i.accountId],
        )
      ).rows[0];
      if (!charge || charge.is_control)
        throw fail('CHARGE_NOT_FOUND', 422, `${cost.number} has no such charge`);
      if (amount > BigInt(charge.net) - BigInt(charge.done))
        throw fail(
          'TOO_MUCH',
          409,
          `Only ${formatNaira(BigInt(charge.net) - BigInt(charge.done))} of that charge is left to add`,
        );
      const goods = await this.stock.broughtBy(tx, billIds);
      if (!goods.length)
        throw fail('NO_GOODS', 422, 'Those bills brought no stock items into the store');
      const shares = spreadByWeight(
        amount,
        goods.map((g) => (i.basis === 'value' ? g.value : g.quantityMilli)),
      );
      const id = randomUUID();
      const number = await nextNumber(tx, a.tenantId, 'landed_cost', 'LC-');
      const parts: Array<BoughtGoods & { share: bigint; toStock: bigint }> = [];
      for (const [k, g] of goods.entries()) {
        const share = shares[k]!;
        const toStock =
          share > 0n
            ? await this.stock.addCost(tx, a, { ...g, share, id, date: i.date, number })
            : 0n;
        parts.push({ ...g, share, toStock });
      }
      const stock = parts.reduce((s, p) => s + p.toStock, 0n);
      const sold = amount - stock;
      const branchId = (cost.branch_id as string | null) ?? undefined;
      const entry = await this.posting.post(tx, a.tenantId, {
        entryDate: i.date,
        sourceType: 'landed_cost',
        sourceId: id,
        branchId,
        currency: 'NGN',
        memo: `Landed cost ${number} from ${cost.number}`,
        postedBy: a.userId,
        journalType: 'J12',
        lines: [
          ...(stock > 0n ? [{ accountKey: 'INVENTORY', debit: stock, branchId }] : []),
          // goods already sold take their share as cost of sales
          ...(sold > 0n ? [{ accountKey: 'COGS', debit: sold, branchId }] : []),
          { accountCode: charge.code as string, credit: amount, branchId },
        ],
      });
      await tx.query(
        `INSERT INTO landed_costs (id, tenant_id, number, cost_date, cost_bill_id, account_id, basis, amount, to_stock, to_sold, goods_bill_ids, lines, entry_id, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::uuid[],$12::jsonb,$13,$14)`,
        [
          id,
          a.tenantId,
          number,
          i.date,
          i.costBillId,
          i.accountId,
          i.basis,
          amount.toString(),
          stock.toString(),
          sold.toString(),
          billIds,
          JSON.stringify(
            parts.map((p) => ({
              item: p.name,
              itemId: p.itemId,
              warehouseId: p.warehouseId,
              sourceType: p.sourceType,
              sourceId: p.sourceId,
              quantityMilli: p.quantityMilli.toString(),
              share: p.share.toString(),
              toStock: p.toStock.toString(),
            })),
          ),
          entry.id,
          a.userId,
        ],
      );
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'landed_cost_added',
        category: 'financial',
        entityType: 'landed_cost',
        entityId: id,
        summary: `Landed cost ${number} added from ${cost.number}`,
        changes: { amount: { from: null, to: amount.toString() } },
      });
      return (await this.view(tx, 'l.id=$1', [id]))[0]!;
    });
  }

  async reverse(a: Actor, id: string, reason: string) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const l = (await tx.query(`SELECT * FROM landed_costs WHERE id=$1 FOR UPDATE`, [id])).rows[0];
      if (!l) throw fail('LANDED_COST_NOT_FOUND', 404, 'Landed cost not found');
      if (l.status === 'reversed')
        throw fail('ALREADY_REVERSED', 409, 'This has already been reversed');
      const date = lagosDate(this.clock.now());
      for (const p of [...l.lines].reverse())
        if (BigInt(p.toStock) > 0n)
          await this.stock.removeCost(tx, a, {
            ...p,
            quantityMilli: BigInt(p.quantityMilli),
            toStock: BigInt(p.toStock),
            id,
            number: l.number,
            date,
          });
      const rev = await this.posting.reverse(tx, a.tenantId, l.entry_id, {
        entryDate: date,
        memo: `Reversal of ${l.number}: ${reason}`,
        postedBy: a.userId,
      });
      await tx.query(
        `UPDATE landed_costs SET status='reversed', reversal_entry_id=$2, reversal_reason=$3 WHERE id=$1`,
        [id, rev.id, reason],
      );
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'landed_cost_reversed',
        category: 'financial',
        entityType: 'landed_cost',
        entityId: id,
        summary: `Landed cost ${l.number} reversed: ${reason}`,
      });
      return (await this.view(tx, 'l.id=$1', [id]))[0]!;
    });
  }
}
