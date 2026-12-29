import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type {
  marketplaceOrderSchema,
  marketplacePayoutSchema,
  marketplaceReturnSchema,
  marketplaceSchema,
  ownerPaymentSchema,
} from '@barakah/contracts';
import type { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { Clock } from '../common/clock.js';
import type { PostingLine } from '../core/ledger/domain/posting.js';
import { PostingEngine } from '../core/ledger/posting.engine.js';
import { DbService, type Tx } from '../db/db.service.js';
import { RefundsService } from './refunds.service.js';
import { holding } from './sales.logic.js';
import { SalesService } from './sales.service.js';
import { bankCodeFor, ensureMapped, fail, lagosDate, lockContact, nextNumber } from './shared.js';

interface Actor {
  tenantId: string;
  userId: string;
}
type Order = z.infer<typeof marketplaceOrderSchema>;
const NAIRA = (v: unknown) =>
  `₦${(BigInt(String(v)) / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',')}.${(BigInt(String(v)) % 100n).toString().padStart(2, '0')}`;

/**
 * Sales made through a marketplace. The marketplace holds the money until it pays out, less what it keeps. Our own goods
 * are our sale in full; for someone else's goods only the commission is ours, and the rest is owed to them.
 */
@Injectable()
export class MarketplacesService {
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(PostingEngine) private readonly posting: PostingEngine,
    @Inject(SalesService) private readonly sales: SalesService,
    @Inject(RefundsService) private readonly refunds: RefundsService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(Clock) private readonly clock: Clock,
  ) {}

  // ------------------------------------------------------------------ reading

  private async owners(tx: Tx) {
    const r = await tx.query(
      `SELECT x.owner_id, c.name, SUM(x.v)::text AS due FROM (
         SELECT o.owner_id, m.owner_amount AS v FROM marketplace_movements m JOIN marketplace_orders o ON o.id = m.order_id WHERE o.owner_id IS NOT NULL
         UNION ALL SELECT owner_id, -amount FROM marketplace_owner_payments WHERE status = 'posted') x
         JOIN contacts c ON c.id = x.owner_id GROUP BY 1, 2 ORDER BY 2`,
    );
    return r.rows.map((x) => ({
      id: x.owner_id as string,
      name: x.name as string,
      due: x.due as string,
    }));
  }

  private async orders(tx: Tx, id?: string) {
    const r = await tx.query(
      `SELECT o.*, o.order_date::text AS d, k.name AS marketplace, c.name AS owner, i.number AS invoice FROM marketplace_orders o
         JOIN marketplaces k ON k.id = o.marketplace_id LEFT JOIN contacts c ON c.id = o.owner_id LEFT JOIN sales_invoices i ON i.id = o.invoice_id
        WHERE $1::uuid IS NULL OR o.id = $1 ORDER BY o.order_date DESC, o.created_at DESC LIMIT 200`,
      [id ?? null],
    );
    return r.rows.map((x) => ({
      id: x.id as string,
      marketplaceId: x.marketplace_id as string,
      marketplace: x.marketplace as string,
      orderRef: x.order_ref as string,
      date: x.d as string,
      role: x.role as 'principal' | 'agent',
      gross: String(x.gross),
      returned: String(x.returned),
      commission: String(x.commission),
      owner: x.owner as string | null,
      description: x.description as string | null,
      invoice: x.invoice_id ? { id: x.invoice_id as string, number: x.invoice as string } : null,
    }));
  }

  private async payouts(tx: Tx, id?: string) {
    const r = await tx.query(
      `SELECT p.*, p.paid_date::text AS d, k.name AS marketplace FROM marketplace_payouts p JOIN marketplaces k ON k.id = p.marketplace_id
        WHERE $1::uuid IS NULL OR p.id = $1 ORDER BY p.paid_date DESC, p.created_at DESC LIMIT 100`,
      [id ?? null],
    );
    return r.rows.map((x) => ({
      id: x.id as string,
      number: x.number as string,
      marketplace: x.marketplace as string,
      date: x.d as string,
      gross: String(x.gross),
      commission: String(x.commission),
      delivery: String(x.delivery),
      net: String(x.net),
      reference: x.reference as string | null,
      status: x.status as 'posted' | 'reversed',
      reversalReason: x.reversal_reason as string | null,
    }));
  }

  private async ownerPayments(tx: Tx, id?: string) {
    const r = await tx.query(
      `SELECT p.*, p.paid_date::text AS d, c.name FROM marketplace_owner_payments p JOIN contacts c ON c.id = p.owner_id
        WHERE $1::uuid IS NULL OR p.id = $1 ORDER BY p.paid_date DESC, p.created_at DESC LIMIT 100`,
      [id ?? null],
    );
    return r.rows.map((x) => ({
      id: x.id as string,
      number: x.number as string,
      owner: x.name as string,
      date: x.d as string,
      amount: String(x.amount),
      method: x.method as string,
      status: x.status as 'posted' | 'reversed',
      reversalReason: x.reversal_reason as string | null,
    }));
  }

  overview(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const places = await tx.query(
        `SELECT k.id, k.name, k.is_active, COALESCE(SUM(m.amount) FILTER (WHERE m.payout_id IS NULL), 0)::text AS held
           FROM marketplaces k LEFT JOIN marketplace_orders o ON o.marketplace_id = k.id LEFT JOIN marketplace_movements m ON m.order_id = o.id
          GROUP BY k.id ORDER BY lower(k.name)`,
      );
      const waiting = await tx.query(
        `SELECT m.id, m.kind, m.amount, m.moved_on::text AS d, o.order_ref, o.marketplace_id FROM marketplace_movements m
           JOIN marketplace_orders o ON o.id = m.order_id WHERE m.payout_id IS NULL ORDER BY m.moved_on, m.created_at LIMIT 1000`,
      );
      return {
        marketplaces: places.rows.map((x) => ({
          id: x.id as string,
          name: x.name as string,
          isActive: x.is_active as boolean,
          held: x.held as string,
        })),
        waiting: waiting.rows.map((x) => ({
          id: x.id as string,
          marketplaceId: x.marketplace_id as string,
          orderRef: x.order_ref as string,
          kind: x.kind as 'sale' | 'return',
          date: x.d as string,
          amount: String(x.amount),
        })),
        orders: await this.orders(tx),
        payouts: await this.payouts(tx),
        owners: await this.owners(tx),
        ownerPayments: await this.ownerPayments(tx),
      };
    });
  }

  // ------------------------------------------------------------------ marketplaces

  async save(a: Actor, i: z.infer<typeof marketplaceSchema>, id?: string) {
    await this.db.forTenant(a.tenantId, async (tx) => {
      const clash = await tx.query(
        `SELECT 1 FROM marketplaces WHERE lower(name)=lower($1) AND id IS DISTINCT FROM $2::uuid`,
        [i.name, id ?? null],
      );
      if (clash.rowCount) throw fail('NAME_TAKEN', 409, `${i.name} is already on the list`);
      if (id) {
        const u = await tx.query(
          `UPDATE marketplaces SET name=$2, is_active=COALESCE($3, is_active) WHERE id=$1`,
          [id, i.name, i.isActive ?? null],
        );
        if (!u.rowCount) throw fail('MARKETPLACE_NOT_FOUND', 404, 'Marketplace not found');
      } else {
        const contactId = randomUUID();
        await tx.query(
          `INSERT INTO contacts (id, tenant_id, name, is_customer, is_supplier, payment_terms_days) VALUES ($1,$2,$3,true,false,0)`,
          [contactId, a.tenantId, `${i.name} customers`],
        );
        await tx.query(
          `INSERT INTO marketplaces (id, tenant_id, name, contact_id, created_by) VALUES ($1,$2,$3,$4,$5)`,
          [randomUUID(), a.tenantId, i.name, contactId, a.userId],
        );
      }
      await this.audit.record(tx, {
        module: 'accounting',
        action: id ? 'marketplace_changed' : 'marketplace_added',
        category: 'financial',
        entityType: 'marketplace',
        entityId: id ?? a.tenantId,
        summary: `Marketplace ${i.name} ${id ? 'changed' : 'added'}`,
      });
    });
    return this.overview(a.tenantId);
  }

  // ------------------------------------------------------------------ orders

  private async place(tx: Tx, id: string) {
    const k = (await tx.query(`SELECT * FROM marketplaces WHERE id=$1 FOR UPDATE`, [id])).rows[0];
    if (!k) throw fail('MARKETPLACE_NOT_FOUND', 404, 'Marketplace not found');
    return k as { id: string; name: string; contact_id: string; is_active: boolean };
  }

  private async move(
    tx: Tx,
    a: Actor,
    m: {
      orderId: string;
      kind: 'sale' | 'return';
      date: string;
      amount: bigint;
      ownerAmount?: bigint;
      entryId: string;
      creditNoteId?: string;
      reason?: string;
    },
  ) {
    await tx.query(
      `INSERT INTO marketplace_movements (id, tenant_id, order_id, kind, moved_on, amount, owner_amount, credit_note_id, reason, entry_id, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [
        randomUUID(),
        a.tenantId,
        m.orderId,
        m.kind,
        m.date,
        m.amount.toString(),
        (m.ownerAmount ?? 0n).toString(),
        m.creditNoteId ?? null,
        m.reason ?? null,
        m.entryId,
        a.userId,
      ],
    );
  }

  async addOrder(a: Actor, i: Order) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const k = await this.place(tx, i.marketplaceId);
      if (!k.is_active)
        throw fail('MARKETPLACE_OFF', 409, `${k.name} is switched off. Switch it on first`);
      const seen = await tx.query(
        `SELECT order_date::text AS d FROM marketplace_orders WHERE marketplace_id=$1 AND lower(order_ref)=lower($2) AND returned < gross`,
        [k.id, i.orderRef],
      );
      if (seen.rowCount)
        throw fail(
          'ORDER_RECORDED',
          409,
          `Order ${i.orderRef} from ${k.name} is already recorded, on ${seen.rows[0].d}`,
        );
      const id = randomUUID();
      return i.role === 'principal'
        ? this.ownGoods(tx, a, id, k, i)
        : this.othersGoods(tx, a, id, k, i);
    });
  }

  /** The same sale rung up at the till, or invoiced, as well: it would be counted twice. */
  private async checkDuplicate(tx: Tx, i: Order, total: bigint, self?: string) {
    if (i.notDuplicate) return;
    const twin = await tx.query(
      `SELECT number, source FROM sales_invoices WHERE status='issued' AND source <> 'marketplace' AND issue_date=$1::date AND total=$2 AND id IS DISTINCT FROM $3::uuid LIMIT 1`,
      [i.date, total.toString(), self ?? null],
    );
    if (twin.rowCount)
      throw fail(
        'POSSIBLE_DUPLICATE',
        409,
        `${twin.rows[0].number} is ${twin.rows[0].source === 'quick_sale' ? 'a till sale' : 'an invoice'} for the same amount on the same day. If this is a different sale, confirm it and save again`,
      );
  }

  private async ownGoods(
    tx: Tx,
    a: Actor,
    id: string,
    k: { id: string; name: string; contact_id: string },
    i: Extract<Order, { role: 'principal' }>,
  ) {
    await lockContact(tx, k.contact_id, 'any');
    const draft = await this.sales.createDraftIn(
      tx,
      a,
      {
        contactId: k.contact_id,
        issueDate: i.date,
        dueDate: i.date,
        branchId: i.branchId,
        notes: `${k.name} order ${i.orderRef}`,
        lines: i.lines,
      },
      { skipApproval: true }, // already sold and paid for on the marketplace
    );
    const total = BigInt(draft.totals.total);
    await this.checkDuplicate(tx, i, total, draft.id);
    await tx.query(`UPDATE sales_invoices SET source='marketplace' WHERE id=$1`, [draft.id]);
    const invoice = await this.sales.issueIn(tx, a, draft.id, { skipCreditLimit: true });
    const receipt = await this.sales.receiptWithin(
      tx,
      a,
      {
        contactId: k.contact_id,
        receivedDate: i.date,
        method: 'bank_transfer',
        amount: total.toString(),
        reference: `${k.name} ${i.orderRef}`,
        branchId: i.branchId,
        allocations: [{ invoiceId: invoice.id, amount: total.toString() }],
      },
      undefined,
      { channel: 'marketplace' },
    );
    await tx.query(
      `INSERT INTO marketplace_orders (id, tenant_id, marketplace_id, order_ref, order_date, role, gross, invoice_id, receipt_id, created_by)
       VALUES ($1,$2,$3,$4,$5,'principal',$6,$7,$8,$9)`,
      [
        id,
        a.tenantId,
        k.id,
        i.orderRef,
        i.date,
        total.toString(),
        invoice.id,
        receipt.id,
        a.userId,
      ],
    );
    await this.move(tx, a, {
      orderId: id,
      kind: 'sale',
      date: i.date,
      amount: total,
      entryId: receipt.entryId,
    });
    return this.recorded(tx, id, k.name, i.orderRef, total);
  }

  private async othersGoods(
    tx: Tx,
    a: Actor,
    id: string,
    k: { id: string; name: string },
    i: Extract<Order, { role: 'agent' }>,
  ) {
    const gross = BigInt(i.gross);
    const commission = BigInt(i.commission);
    const vat = BigInt(i.commissionVat ?? '0');
    if (gross <= 0n) throw fail('INVALID_AMOUNT', 422, 'The amount must be above zero');
    if (commission + vat > gross)
      throw fail('COMMISSION_TOO_LARGE', 422, 'The commission is more than the order');
    await this.checkDuplicate(tx, i, gross);
    const owner = await lockContact(tx, i.ownerId, 'any');
    const owed = gross - commission - vat;
    await ensureMapped(tx, a.tenantId, [
      'MARKETPLACE_SETTLEMENT',
      'AGENT_SALES_OWED',
      'COMMISSION_INCOME',
    ]);
    const lines: PostingLine[] = [
      { accountKey: 'MARKETPLACE_SETTLEMENT', debit: gross },
      { accountKey: 'AGENT_SALES_OWED', credit: owed, contactId: owner.id },
      { accountKey: 'COMMISSION_INCOME', credit: commission },
      { accountKey: 'VAT_OUTPUT', credit: vat },
    ];
    const entry = await this.posting.post(tx, a.tenantId, {
      entryDate: i.date,
      sourceType: 'marketplace_order',
      sourceId: id,
      currency: 'NGN',
      memo: `${k.name} order ${i.orderRef}, sold for ${owner.name}`,
      postedBy: a.userId,
      journalType: 'J39',
      lines: lines.filter((l) => (l.debit ?? l.credit ?? 0n) > 0n),
    });
    await tx.query(
      `INSERT INTO marketplace_orders (id, tenant_id, marketplace_id, order_ref, order_date, role, gross, owner_id, commission, commission_vat, description, entry_id, created_by)
       VALUES ($1,$2,$3,$4,$5,'agent',$6,$7,$8,$9,$10,$11,$12)`,
      [
        id,
        a.tenantId,
        k.id,
        i.orderRef,
        i.date,
        gross.toString(),
        owner.id,
        commission.toString(),
        vat.toString(),
        i.description,
        entry.id,
        a.userId,
      ],
    );
    await this.move(tx, a, {
      orderId: id,
      kind: 'sale',
      date: i.date,
      amount: gross,
      ownerAmount: owed,
      entryId: entry.id,
    });
    return this.recorded(tx, id, k.name, i.orderRef, gross);
  }

  private async recorded(tx: Tx, id: string, place: string, ref: string, total: bigint) {
    await this.audit.record(tx, {
      module: 'accounting',
      action: 'marketplace_order_recorded',
      category: 'financial',
      entityType: 'marketplace_order',
      entityId: id,
      summary: `${place} order ${ref}`,
      changes: { total: { from: null, to: total.toString() } },
    });
    return (await this.orders(tx, id))[0]!;
  }

  /** The buyer sent everything back, so the marketplace pays them and takes it off what it holds for us. */
  async returnOrder(a: Actor, id: string, i: z.infer<typeof marketplaceReturnSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const o = (
        await tx.query(
          `SELECT *, order_date::text AS d FROM marketplace_orders WHERE id=$1 FOR UPDATE`,
          [id],
        )
      ).rows[0];
      if (!o) throw fail('ORDER_NOT_FOUND', 404, 'Order not found');
      if (BigInt(o.returned) > 0n)
        throw fail('ALREADY_RETURNED', 409, 'This order has already been returned');
      if (i.date < o.d) throw fail('DATE_TOO_EARLY', 422, 'The date is before the order');
      const gross = BigInt(o.gross);
      if (o.role === 'principal') {
        const lines = (
          await tx.query(`SELECT * FROM sales_invoice_lines WHERE invoice_id=$1 ORDER BY line_no`, [
            o.invoice_id,
          ])
        ).rows;
        const milli = (q: bigint) =>
          `${q / 1000n}${q % 1000n ? `.${(q % 1000n).toString().padStart(3, '0')}` : ''}`;
        const draft = await this.sales.createCreditNoteIn(tx, a, {
          invoiceId: o.invoice_id,
          issueDate: i.date,
          reason: i.reason,
          lines: lines.map((l) => ({
            description: l.description,
            quantity: milli(BigInt(l.quantity_milli)),
            unitPrice: String(l.unit_price),
            discountBp: l.discount_bp,
            taxRateBp: l.tax_rate_bp,
            ...(l.item_id ? { itemId: l.item_id, returned: i.restock } : {}),
          })),
        });
        const cn = await this.sales.issueCreditNoteIn(tx, a, draft.id);
        if (cn.unapplied !== gross.toString())
          throw fail(
            'RETURN_DIFFERS',
            409,
            `The credit comes to ${NAIRA(cn.unapplied)}, not the ${NAIRA(gross)} the order was for`,
          );
        const refund = await this.refunds.createIn(
          tx,
          a,
          {
            sourceType: 'credit_note',
            sourceId: cn.id,
            date: i.date,
            amount: gross.toString(),
            method: 'marketplace',
            reference: o.order_ref,
          },
          'MARKETPLACE_SETTLEMENT',
        );
        await this.move(tx, a, {
          orderId: id,
          kind: 'return',
          date: i.date,
          amount: -gross,
          creditNoteId: cn.id,
          reason: i.reason,
          entryId: refund.entryId,
        });
      } else {
        const commission = BigInt(o.commission);
        const vat = BigInt(o.commission_vat);
        const owed = gross - commission - vat;
        const lines: PostingLine[] = [
          { accountKey: 'AGENT_SALES_OWED', debit: owed, contactId: o.owner_id },
          { accountKey: 'COMMISSION_INCOME', debit: commission },
          { accountKey: 'VAT_OUTPUT', debit: vat },
          { accountKey: 'MARKETPLACE_SETTLEMENT', credit: gross },
        ];
        const entry = await this.posting.post(tx, a.tenantId, {
          entryDate: i.date,
          sourceType: 'marketplace_return',
          sourceId: id,
          currency: 'NGN',
          memo: `Return of order ${o.order_ref}: ${i.reason}`,
          postedBy: a.userId,
          journalType: 'J39',
          lines: lines.filter((l) => (l.debit ?? l.credit ?? 0n) > 0n),
        });
        await this.move(tx, a, {
          orderId: id,
          kind: 'return',
          date: i.date,
          amount: -gross,
          ownerAmount: -owed,
          reason: i.reason,
          entryId: entry.id,
        });
      }
      await tx.query(`UPDATE marketplace_orders SET returned = gross WHERE id=$1`, [id]);
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'marketplace_order_returned',
        category: 'financial',
        entityType: 'marketplace_order',
        entityId: id,
        summary: `Order ${o.order_ref} returned: ${i.reason}`,
      });
      return (await this.orders(tx, id))[0]!;
    });
  }

  // ------------------------------------------------------------------ payouts

  async payout(a: Actor, i: z.infer<typeof marketplacePayoutSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const k = await this.place(tx, i.marketplaceId);
      const ids = [...new Set(i.movementIds)];
      const rows = (
        await tx.query(
          `SELECT m.id, m.amount, m.payout_id, m.moved_on::text AS d, o.order_ref FROM marketplace_movements m
             JOIN marketplace_orders o ON o.id = m.order_id WHERE m.id = ANY($1::uuid[]) AND o.marketplace_id=$2 ORDER BY m.id FOR UPDATE OF m`,
          [ids, k.id],
        )
      ).rows;
      if (rows.length !== ids.length)
        throw fail('ORDER_NOT_FOUND', 404, `One of the orders is not from ${k.name}`);
      for (const r of rows) {
        if (r.payout_id)
          throw fail('ALREADY_PAID_OUT', 409, `Order ${r.order_ref} has already been paid out`);
        if (r.d > i.date)
          throw fail('PAID_BEFORE_SOLD', 422, `Order ${r.order_ref} is after the payout date`);
      }
      const gross = rows.reduce((s, r) => s + BigInt(r.amount), 0n);
      const net = BigInt(i.received);
      const delivery = BigInt(i.delivery ?? '0');
      const kept = gross - net;
      if (gross <= 0n)
        throw fail(
          'NOTHING_TO_PAY_OUT',
          422,
          'The returns come to as much as the sales. Leave them for the next payout',
        );
      if (kept < 0n)
        throw fail(
          'PAYOUT_TOO_LARGE',
          422,
          `The chosen orders come to ${NAIRA(gross)}, less than what was received`,
        );
      if (delivery > kept)
        throw fail(
          'DELIVERY_TOO_LARGE',
          422,
          `${k.name} kept ${NAIRA(kept)} in all, less than that delivery charge`,
        );
      const commission = kept - delivery;
      await ensureMapped(tx, a.tenantId, [
        'MARKETPLACE_SETTLEMENT',
        'MARKETPLACE_FEES',
        'MARKETPLACE_DELIVERY',
      ]);
      const id = randomUUID();
      const number = await nextNumber(tx, a.tenantId, 'marketplace_payout', 'MKP-');
      const lines: PostingLine[] = [
        {
          ...holding('bank_transfer', await bankCodeFor(tx, 'bank_transfer', i.bankAccountId)),
          debit: net,
        },
        { accountKey: 'MARKETPLACE_FEES', debit: commission },
        { accountKey: 'MARKETPLACE_DELIVERY', debit: delivery },
        { accountKey: 'MARKETPLACE_SETTLEMENT', credit: gross },
      ];
      const entry = await this.posting.post(tx, a.tenantId, {
        entryDate: i.date,
        sourceType: 'marketplace_payout',
        sourceId: id,
        currency: 'NGN',
        memo: `Payout ${number} from ${k.name}${i.reference ? ` (${i.reference})` : ''}`,
        postedBy: a.userId,
        journalType: 'J38',
        lines: lines.filter((l) => (l.debit ?? l.credit ?? 0n) > 0n),
      });
      await tx.query(
        `INSERT INTO marketplace_payouts (id, tenant_id, number, marketplace_id, paid_date, gross, commission, delivery, net, bank_account_id, reference, entry_id, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [
          id,
          a.tenantId,
          number,
          k.id,
          i.date,
          gross.toString(),
          commission.toString(),
          delivery.toString(),
          net.toString(),
          i.bankAccountId ?? null,
          i.reference ?? null,
          entry.id,
          a.userId,
        ],
      );
      await tx.query(`UPDATE marketplace_movements SET payout_id=$1 WHERE id = ANY($2::uuid[])`, [
        id,
        ids,
      ]);
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'marketplace_payout_recorded',
        category: 'financial',
        entityType: 'marketplace_payout',
        entityId: id,
        summary: `Payout ${number} from ${k.name}`,
        changes: {
          net: { from: null, to: net.toString() },
          commission: { from: null, to: commission.toString() },
        },
      });
      return (await this.payouts(tx, id))[0]!;
    });
  }

  async reversePayout(a: Actor, id: string, reason: string) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const p = await this.undo(tx, a, 'marketplace_payouts', id, reason);
      await tx.query(`UPDATE marketplace_movements SET payout_id=NULL WHERE payout_id=$1`, [id]);
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'marketplace_payout_reversed',
        category: 'financial',
        entityType: 'marketplace_payout',
        entityId: id,
        summary: `Payout ${p.number} reversed: ${reason}`,
      });
      return (await this.payouts(tx, id))[0]!;
    });
  }

  private async undo(
    tx: Tx,
    a: Actor,
    table: 'marketplace_payouts' | 'marketplace_owner_payments',
    id: string,
    reason: string,
  ) {
    const p = (await tx.query(`SELECT * FROM ${table} WHERE id=$1 FOR UPDATE`, [id])).rows[0];
    if (!p) throw fail('PAYMENT_NOT_FOUND', 404, 'That payment was not found');
    if (p.status === 'reversed')
      throw fail('ALREADY_REVERSED', 409, `${p.number} has already been reversed`);
    const rev = await this.posting.reverse(tx, a.tenantId, p.entry_id, {
      entryDate: lagosDate(this.clock.now()),
      memo: `Reversal of ${p.number}: ${reason}`,
      postedBy: a.userId,
    });
    await tx.query(
      `UPDATE ${table} SET status='reversed', reversal_entry_id=$2, reversal_reason=$3 WHERE id=$1`,
      [id, rev.id, reason],
    );
    return p as { number: string };
  }

  // ------------------------------------------------------------------ owners of goods

  async payOwner(a: Actor, i: z.infer<typeof ownerPaymentSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const owner = await lockContact(tx, i.ownerId, 'any');
      const amount = BigInt(i.amount);
      if (amount <= 0n) throw fail('INVALID_AMOUNT', 422, 'The amount must be above zero');
      const due = BigInt((await this.owners(tx)).find((o) => o.id === owner.id)?.due ?? '0');
      if (amount > due)
        throw fail(
          'MORE_THAN_OWED',
          409,
          `Only ${NAIRA(due > 0n ? due : 0n)} is owed to ${owner.name}`,
        );
      await ensureMapped(tx, a.tenantId, ['AGENT_SALES_OWED']);
      const id = randomUUID();
      const number = await nextNumber(tx, a.tenantId, 'marketplace_owner_payment', 'MOP-');
      const entry = await this.posting.post(tx, a.tenantId, {
        entryDate: i.date,
        sourceType: 'marketplace_owner_payment',
        sourceId: id,
        currency: 'NGN',
        memo: `${number} to ${owner.name} for goods sold for them`,
        postedBy: a.userId,
        journalType: i.method === 'cash' ? 'J08' : 'J10',
        lines: [
          { accountKey: 'AGENT_SALES_OWED', debit: amount, contactId: owner.id },
          {
            ...holding(i.method, await bankCodeFor(tx, i.method, i.bankAccountId)),
            credit: amount,
          },
        ],
      });
      await tx.query(
        `INSERT INTO marketplace_owner_payments (id, tenant_id, number, owner_id, paid_date, amount, method, bank_account_id, reference, entry_id, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [
          id,
          a.tenantId,
          number,
          owner.id,
          i.date,
          amount.toString(),
          i.method,
          i.bankAccountId ?? null,
          i.reference ?? null,
          entry.id,
          a.userId,
        ],
      );
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'goods_owner_paid',
        category: 'financial',
        entityType: 'marketplace_owner_payment',
        entityId: id,
        summary: `${number} paid to ${owner.name}`,
        changes: { amount: { from: null, to: amount.toString() } },
      });
      return (await this.ownerPayments(tx, id))[0]!;
    });
  }

  async reverseOwnerPayment(a: Actor, id: string, reason: string) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const p = await this.undo(tx, a, 'marketplace_owner_payments', id, reason);
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'goods_owner_payment_reversed',
        category: 'financial',
        entityType: 'marketplace_owner_payment',
        entityId: id,
        summary: `${p.number} reversed: ${reason}`,
      });
      return (await this.ownerPayments(tx, id))[0]!;
    });
  }
}
