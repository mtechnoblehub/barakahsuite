import PDFDocument from 'pdfkit';
import { type AgeingOptions, ageingReport } from './ageing.js';
import { EntitlementsService } from '../access/entitlements.service.js';
import {
  assertForeign,
  assertNairaDocuments,
  bankFx,
  documentCurrency,
  exchangeLines,
  foreignView,
  paymentFxView,
  rateOn,
  settleForeign,
} from './fx.js';
import { toNaira } from './fx.logic.js';
import { PaymentMethodsService } from './payment-methods.service.js';
import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Optional, type OnModuleInit } from '@nestjs/common';
import { FreeTierQuotaService } from '../billing/free-tier-quota.service.js';
import type { z } from 'zod';
import { ACCOUNT_CLASS_KEYS, ACCOUNT_CLASSES } from '@barakah/contracts';
import type {
  applySupplierCreditSchema,
  billSchema,
  payableAllocationsSchema,
  supplierCreditNoteSchema,
  supplierPaymentSchema,
} from '@barakah/contracts';
import { AuditService } from '../audit/audit.service.js';
import { Clock } from '../common/clock.js';
import { DomainError } from '../common/domain-error.js';
import { PostingEngine } from '../core/ledger/posting.engine.js';
import { DbService, type Tx } from '../db/db.service.js';
import { WorkflowService } from '../workflow/workflow.service.js';
import { payableBalance } from './contacts.service.js';
import { creditUsed, releaseHeld, setHeld } from './credits.js';
import { matchGoodsReceived, unmatchGoodsReceived } from './goods-received.js';
import { StockService } from './stock.service.js';
import {
  bankCodeFor,
  costAccount,
  ensureMapped,
  fail,
  lagosDate,
  lockContact,
  nextNumber,
  resolveBranch,
  resolveDepartment,
  likePattern,
} from './shared.js';
import {
  autoAllocate,
  billPostingLines,
  DEFAULT_VAT_BP,
  documentTotals,
  invoiceStatus,
  type LineAmounts,
  lineAmounts,
  type Method,
  supplierCreditPostingLines,
  supplierPaymentLines,
  requisitionLines,
} from './sales.logic.js';
import { toMilli, type Actor } from './sales.service.js';
import { formatNaira } from '../notifications/format.js';

type BillLineIn = z.infer<typeof billSchema>['lines'][number];

async function buildLines(tx: Tx, lines: BillLineIn[]) {
  const out = [];
  for (const [i, l] of lines.entries()) {
    const acct = await costAccount(tx, l.accountId);
    if (l.itemId) {
      const it = (await tx.query(`SELECT track_stock FROM items WHERE id=$1`, [l.itemId])).rows[0];
      if (!it)
        throw new DomainError(
          'ITEM_NOT_FOUND',
          422,
          `Line ${i + 1}: that item is not on your list`,
        );
      if (it.track_stock) {
        const type = (await tx.query(`SELECT type FROM accounts WHERE id=$1`, [acct.id])).rows[0]
          ?.type;
        if (type !== 'asset')
          throw new DomainError(
            'STOCK_NEEDS_INVENTORY_ACCOUNT',
            422,
            `Line ${i + 1}: stock you count is bought into an inventory (asset) account, not an expense`,
          );
      }
    }
    const input = {
      quantityMilli: toMilli(l.quantity),
      unitPrice: BigInt(l.unitPrice),
      discountBp: l.discountBp ?? 0,
      taxRateBp: l.taxRateBp ?? DEFAULT_VAT_BP,
    };
    let a: LineAmounts;
    try {
      a = lineAmounts(input);
    } catch (e) {
      throw new DomainError('INVALID_LINE', 422, `Line ${i + 1}: ${(e as Error).message}`, [
        { path: `lines.${i}`, message: (e as Error).message, code: 'INVALID_LINE' },
      ]);
    }
    out.push({
      lineNo: i + 1,
      description: l.description,
      accountId: acct.id,
      code: acct.code,
      itemId: l.itemId,
      returned: (l as { returned?: boolean }).returned === true,
      ...input,
      ...a,
    });
  }
  return out;
}
/** The total in the bill's own currency. */
function ownTotal(own: z.infer<typeof billSchema>['lines'] | null): string | null {
  if (!own) return null;
  return documentTotals(
    own.map((l) =>
      lineAmounts({
        quantityMilli: toMilli(l.quantity),
        unitPrice: BigInt(l.unitPrice),
        discountBp: l.discountBp ?? 0,
        taxRateBp: l.taxRateBp ?? DEFAULT_VAT_BP,
      }),
    ),
  ).total.toString();
}
const OUTSTANDING = `b.total - COALESCE((SELECT SUM(a.amount) FROM payables_allocations a WHERE a.tenant_id = b.tenant_id AND a.bill_id = b.id), 0)`;
const STATUS_SQL = `CASE WHEN b.status = 'cancelled' THEN 'cancelled' WHEN b.status = 'draft' THEN 'draft'
  WHEN ${OUTSTANDING} <= 0 THEN 'paid' WHEN b.due_date < $TODAY::date THEN 'overdue'
  WHEN ${OUTSTANDING} < b.total THEN 'partially_paid' ELSE 'open' END`;

@Injectable()
export class PurchasesService implements OnModuleInit {
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(PostingEngine) private readonly posting: PostingEngine,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(WorkflowService) private readonly wf: WorkflowService,
    @Inject(Clock) private readonly clock: Clock,
    @Inject(StockService) private readonly stock: StockService,
    @Inject(PaymentMethodsService) private readonly methods: PaymentMethodsService,
    @Inject(EntitlementsService) private readonly entitlements: EntitlementsService,
    @Optional() @Inject(FreeTierQuotaService) private readonly freeQuota?: FreeTierQuotaService,
  ) {}
  private today = () => lagosDate(this.clock.now());

  onModuleInit() {
    // Approval posts the bill, in the same transaction.
    this.wf.registerApprovedHook('bill', async (tx, d) => {
      await this.postBillIn(tx, { tenantId: d.tenantId, userId: d.actorId ?? '' }, d.docId);
    });
    // The supplier's invoice must be attached before the reviewer is asked to check it.
    this.wf.registerGuard('bill', 'submit', async (tx, d) => {
      const n = await tx.query(
        `SELECT 1 FROM attachments WHERE entity_type='bill' AND entity_id=$1 LIMIT 1`,
        [d.docId],
      );
      if (!n.rowCount)
        throw fail(
          'DOCUMENT_REQUIRED',
          422,
          "Attach the supplier's invoice or supporting documents before submitting this bill",
        );
    });
  }

  private async settledOf(tx: Tx, billId: string): Promise<bigint> {
    return BigInt(
      (
        await tx.query(
          `SELECT COALESCE(SUM(amount),0) AS s FROM payables_allocations WHERE bill_id=$1`,
          [billId],
        )
      ).rows[0].s,
    );
  }
  /** The branch asked for; with only a warehouse chosen, the branch that keeps it. */
  private async goodsBranch(
    tx: Tx,
    i: { branchId?: string; warehouseId?: string | null },
    before?: string | null,
  ): Promise<string | null> {
    const kept =
      !i.branchId && i.warehouseId ? await this.stock.warehouseBranch(tx, i.warehouseId) : null;
    return resolveBranch(tx, i.branchId ?? kept ?? before ?? undefined);
  }

  private async dueDate(c: { payment_terms_days: number }, date: string, due?: string) {
    const d =
      due ??
      new Date(Date.parse(date) + c.payment_terms_days * 86_400_000).toISOString().slice(0, 10);
    if (d < date)
      throw fail('INVALID_DUE_DATE', 422, 'The due date cannot be before the bill date');
    return d;
  }
  private async assertRefFree(
    tx: Tx,
    contactId: string,
    ref: string | undefined,
    exceptId?: string,
  ) {
    if (!ref) return;
    const dup = (
      await tx.query(
        `SELECT number FROM bills WHERE contact_id=$1 AND lower(supplier_ref)=lower($2) AND status <> 'cancelled' AND ($3::uuid IS NULL OR id <> $3)`,
        [contactId, ref, exceptId ?? null],
      )
    ).rows[0];
    if (dup)
      throw fail(
        'DUPLICATE_BILL',
        409,
        `This supplier invoice number is already entered${dup.number ? ` as ${dup.number}` : ' as a draft'}`,
      );
  }

  // ------------------------------------------------------------------- bills

  private async writeLines(
    tx: Tx,
    tenantId: string,
    billId: string,
    lines: Awaited<ReturnType<typeof buildLines>>,
    own: Array<{ unitPrice: string }> | null = null,
  ) {
    for (const l of lines)
      await tx.query(
        `INSERT INTO bill_lines (id, tenant_id, bill_id, line_no, account_id, description, quantity_milli, unit_price, discount_bp, tax_rate_bp, gross, discount, net, vat, total, item_id, fx_unit_price) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
        [
          randomUUID(),
          tenantId,
          billId,
          l.lineNo,
          l.accountId,
          l.description,
          l.quantityMilli.toString(),
          l.unitPrice.toString(),
          l.discountBp,
          l.taxRateBp,
          l.gross.toString(),
          l.discount.toString(),
          l.net.toString(),
          l.vat.toString(),
          l.total.toString(),
          l.itemId ?? null,
          own?.[l.lineNo - 1]?.unitPrice ?? null,
        ],
      );
  }

  async createBill(a: Actor, i: z.infer<typeof billSchema>, opts: { skipApproval?: boolean } = {}) {
    return this.db.forTenant(a.tenantId, (tx) => this.createBillIn(tx, a, i, opts));
  }

  async createBillIn(
    tx: Tx,
    a: Actor,
    i: z.infer<typeof billSchema>,
    opts: { skipApproval?: boolean } = {},
  ) {
    {
      await this.freeQuota?.assertWithinBillLimit(tx, a.tenantId);
      const c = await lockContact(tx, i.contactId, 'supplier');
      if (!c.is_active) throw fail('CONTACT_INACTIVE', 422, 'This supplier is inactive');
      await this.assertRefFree(tx, c.id, i.supplierRef);
      const doc = await documentCurrency(tx, this.entitlements, i, i.billDate);
      const lines = await buildLines(tx, doc.lines);
      const t = documentTotals(lines);
      if (t.total <= 0n) throw fail('ZERO_BILL', 422, 'A bill must be for more than zero');
      const due = await this.dueDate(c, i.billDate, i.dueDate);
      const branchId = await this.goodsBranch(tx, i);
      const warehouseId = i.warehouseId
        ? await this.stock.warehouseFor(tx, a.tenantId, branchId, i.warehouseId)
        : null;
      const id = randomUUID();
      await tx.query(
        `INSERT INTO bills (id, tenant_id, contact_id, supplier_ref, branch_id, project_id, bill_date, due_date, gross_total, discount_total, net_total, vat_total, total, notes, created_by, department_id, currency, exchange_rate, foreign_total, warehouse_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)`,
        [
          id,
          a.tenantId,
          c.id,
          i.supplierRef ?? null,
          branchId,
          i.projectId ?? null,
          i.billDate,
          due,
          t.gross.toString(),
          t.discount.toString(),
          t.net.toString(),
          t.vat.toString(),
          t.total.toString(),
          i.notes ?? null,
          a.userId,
          await resolveDepartment(tx, i.departmentId, null),
          doc.currency,
          doc.rate,
          ownTotal(doc.own),
          warehouseId,
        ],
      );
      await this.writeLines(tx, a.tenantId, id, lines, doc.own);
      if (i.aiReadingId)
        await tx.query(
          `UPDATE ai_readings SET bill_id=$2 WHERE id=$1 AND bill_id IS NULL AND status='read' AND requested_by=$3`,
          [i.aiReadingId, id, a.userId],
        );
      if (!opts.skipApproval && (await this.wf.isEnabled(tx, 'bill'))) {
        const w = await this.wf.create(tx, a, {
          docType: 'bill',
          docId: id,
          title: `Bill from ${c.name}${i.supplierRef ? ` (${i.supplierRef})` : ''}`,
          amount: t.total,
          branchId,
        });
        await tx.query(`UPDATE bills SET workflow_id=$2 WHERE id=$1`, [id, w.id]);
      }
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'bill_drafted',
        category: 'financial',
        entityType: 'bill',
        entityId: id,
        summary: `Draft bill from ${c.name}`,
        changes: { total: { from: null, to: t.total.toString() } },
      });
      return this.billIn(tx, id);
    }
  }

  async updateBill(a: Actor, id: string, i: z.infer<typeof billSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const cur = (await tx.query(`SELECT * FROM bills WHERE id=$1 FOR UPDATE`, [id])).rows[0];
      if (!cur) throw fail('BILL_NOT_FOUND', 404, 'Bill not found');
      if (cur.status !== 'draft')
        throw fail(
          'NOT_A_DRAFT',
          409,
          'Only a draft can be edited. Issue a supplier credit note to correct a posted bill',
        );
      if (cur.workflow_id) await this.wf.assertWithAuthor(tx, cur.workflow_id, 'bill', 'edited');
      const c = await lockContact(tx, i.contactId, 'supplier');
      await this.assertRefFree(tx, c.id, i.supplierRef, id);
      const doc = await documentCurrency(tx, this.entitlements, i, i.billDate);
      const lines = await buildLines(tx, doc.lines);
      const t = documentTotals(lines);
      if (t.total <= 0n) throw fail('ZERO_BILL', 422, 'A bill must be for more than zero');
      const due = await this.dueDate(c, i.billDate, i.dueDate);
      const branchId = await this.goodsBranch(tx, i, cur.branch_id);
      const kept = branchId === cur.branch_id ? (cur.warehouse_id as string | null) : null;
      const picked = i.warehouseId !== undefined ? i.warehouseId : kept;
      const warehouseId = picked
        ? await this.stock.warehouseFor(tx, a.tenantId, branchId, picked)
        : null;
      await tx.query(`DELETE FROM bill_lines WHERE bill_id=$1`, [id]);
      await this.writeLines(tx, a.tenantId, id, lines, doc.own);
      await tx.query(
        `UPDATE bills SET contact_id=$2, supplier_ref=$3, branch_id=$4, bill_date=$5, due_date=$6, gross_total=$7, discount_total=$8, net_total=$9, vat_total=$10, total=$11, notes=$12, version=version+1, updated_at=$13, department_id=$14, currency=$15, exchange_rate=$16, foreign_total=$17, warehouse_id=$18 WHERE id=$1`,
        [
          id,
          c.id,
          i.supplierRef ?? null,
          branchId,
          i.billDate,
          due,
          t.gross.toString(),
          t.discount.toString(),
          t.net.toString(),
          t.vat.toString(),
          t.total.toString(),
          i.notes ?? null,
          this.clock.now().toISOString(),
          await resolveDepartment(tx, i.departmentId, cur.department_id),
          doc.currency,
          doc.rate,
          ownTotal(doc.own),
          warehouseId,
        ],
      );
      if (cur.workflow_id)
        await tx.query(`UPDATE workflow_instances SET title=$2, amount=$3 WHERE id=$1`, [
          cur.workflow_id,
          `Bill from ${c.name}${i.supplierRef ? ` (${i.supplierRef})` : ''}`,
          t.total.toString(),
        ]);
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'bill_edited',
        category: 'financial',
        entityType: 'bill',
        entityId: id,
        summary: 'Draft bill edited',
        changes: { total: { from: String(cur.total), to: t.total.toString() } },
      });
      return this.billIn(tx, id);
    });
  }

  async deleteBill(a: Actor, id: string) {
    await this.db.forTenant(a.tenantId, async (tx) => {
      const cur = (
        await tx.query(`SELECT status, workflow_id FROM bills WHERE id=$1 FOR UPDATE`, [id])
      ).rows[0];
      if (!cur) throw fail('BILL_NOT_FOUND', 404, 'Bill not found');
      if (cur.status !== 'draft')
        throw fail('NOT_A_DRAFT', 409, 'Only a draft can be deleted. Cancel a posted bill instead');
      if (cur.workflow_id) {
        await this.wf.assertWithAuthor(tx, cur.workflow_id, 'bill', 'deleted', [
          'draft',
          'changes_requested',
          'rejected',
          'cancelled',
        ]);
        const w = (
          await tx.query(`SELECT state FROM workflow_instances WHERE id=$1`, [cur.workflow_id])
        ).rows[0];
        if (w && w.state !== 'cancelled')
          await this.wf.transitionSystem(
            tx,
            a.tenantId,
            cur.workflow_id,
            'cancel',
            'Draft deleted',
          );
      }
      await tx.query(`DELETE FROM bills WHERE id=$1`, [id]);
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'bill_draft_deleted',
        category: 'financial',
        entityType: 'bill',
        entityId: id,
        summary: 'Draft bill deleted',
      });
    });
  }

  async postBill(a: Actor, id: string) {
    return this.db.forTenant(a.tenantId, (tx) => this.postBillIn(tx, a, id));
  }

  async postBillIn(tx: Tx, a: { tenantId: string; userId: string }, id: string) {
    {
      const pre = (await tx.query(`SELECT contact_id FROM bills WHERE id=$1`, [id])).rows[0];
      if (!pre) throw fail('BILL_NOT_FOUND', 404, 'Bill not found');
      const c = await lockContact(tx, pre.contact_id, 'any');
      const b = (
        await tx.query(`SELECT *, bill_date::text AS d FROM bills WHERE id=$1 FOR UPDATE`, [id])
      ).rows[0];
      if (b.status !== 'draft') throw fail('ALREADY_POSTED', 409, 'This bill is already posted');
      if (b.workflow_id) {
        // A bill that goes through approval is posted by its approval, never by hand while it is unapproved.
        const w = (
          await tx.query(`SELECT state FROM workflow_instances WHERE id=$1 FOR UPDATE`, [
            b.workflow_id,
          ])
        ).rows[0];
        if (w?.state !== 'approved')
          throw fail(
            'APPROVAL_REQUIRED',
            409,
            w?.state === 'pending_approval' || w?.state === 'under_review'
              ? 'This bill is waiting for approval. It is posted as soon as it is approved'
              : 'This bill must be submitted for approval and approved before it is posted',
          );
      }
      const lines = (
        await tx.query(
          `SELECT bl.line_no, bl.net, a.id AS account_id, a.code FROM bill_lines bl JOIN accounts a ON a.id = bl.account_id WHERE bl.bill_id=$1 ORDER BY bl.line_no`,
          [id],
        )
      ).rows;
      for (const l of lines) await costAccount(tx, l.account_id); // the account may have been deactivated since the draft was written
      // goods already taken in from a goods receipt are in stock: the bill settles what was accrued for them
      const received = await matchGoodsReceived(tx, a.tenantId, id, c.id);
      if (received.value > 0n)
        await ensureMapped(tx, a.tenantId, ['GOODS_RECEIVED', 'PURCHASE_VARIANCE']);
      const number = await nextNumber(tx, a.tenantId, 'bill', 'BILL-');
      const entry = await this.posting.post(tx, a.tenantId, {
        entryDate: b.d,
        sourceType: 'bill',
        sourceId: id,
        branchId: b.branch_id ?? undefined,
        currency: 'NGN',
        memo: `Bill ${number} from ${c.name}${b.supplier_ref ? ` (${b.supplier_ref})` : ''}`,
        postedBy: a.userId,
        lines: billPostingLines(
          lines.map((l) => ({
            code: l.code,
            net: BigInt(l.net) - (received.billedByLine.get(l.line_no) ?? 0n),
          })),
          BigInt(b.vat_total),
          BigInt(b.total),
          c.id,
          b.branch_id ?? undefined,
          received,
        ).map((l) =>
          l.accountKey === 'AP_CONTROL' && b.foreign_total !== null
            ? {
                ...l,
                fx: {
                  currency: b.currency as string,
                  amount: BigInt(b.foreign_total),
                  rate: String(b.exchange_rate),
                },
              }
            : l,
        ),
      });
      await tx.query(
        `UPDATE bills SET status='posted', number=$2, entry_id=$3, posted_at=$4, posted_by=$5, version=version+1, updated_at=$4 WHERE id=$1`,
        [id, number, entry.id, this.clock.now().toISOString(), a.userId],
      );
      await this.stock.forBill(
        tx,
        a.tenantId,
        a.userId,
        id,
        b.d,
        { branchId: b.branch_id ?? null, warehouseId: b.warehouse_id ?? null },
        received.byItem,
      );
      if (b.workflow_id) await this.wf.transitionSystem(tx, a.tenantId, b.workflow_id, 'post');
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'bill_posted',
        category: 'financial',
        entityType: 'bill',
        entityId: id,
        summary: `Bill ${number} from ${c.name} posted`,
        changes: { total: { from: null, to: String(b.total) }, number: { from: null, to: number } },
      });
      return this.billIn(tx, id);
    }
  }

  async cancelBill(a: Actor, id: string, reason: string) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const pre = (await tx.query(`SELECT contact_id FROM bills WHERE id=$1`, [id])).rows[0];
      if (!pre) throw fail('BILL_NOT_FOUND', 404, 'Bill not found');
      await lockContact(tx, pre.contact_id);
      const b = (await tx.query(`SELECT * FROM bills WHERE id=$1 FOR UPDATE`, [id])).rows[0];
      if (b.status === 'cancelled')
        throw fail('ALREADY_CANCELLED', 409, 'This bill is already cancelled');
      if (b.status !== 'posted') throw fail('NOT_POSTED', 409, 'A draft is deleted, not cancelled');
      if ((await this.settledOf(tx, id)) > 0n)
        throw fail(
          'HAS_PAYMENTS',
          409,
          'A payment or credit has been applied to this bill. Issue a supplier credit note instead',
        );
      if (
        (
          await tx.query(
            `SELECT 1 FROM landed_costs WHERE status='posted' AND (cost_bill_id=$1 OR $1 = ANY(goods_bill_ids))`,
            [id],
          )
        ).rowCount
      )
        throw fail(
          'HAS_LANDED_COSTS',
          409,
          'A landed cost uses this bill. Reverse the landed cost first',
        );
      await this.posting.reverse(tx, a.tenantId, b.entry_id, {
        entryDate: this.today(),
        memo: `Cancellation of ${b.number}: ${reason}`,
        postedBy: a.userId,
      });
      await tx.query(
        `UPDATE bills SET status='cancelled', cancelled_at=$2, cancel_reason=$3, version=version+1, updated_at=$2 WHERE id=$1`,
        [id, this.clock.now().toISOString(), reason],
      );
      await this.stock.reverseDocument(tx, a.tenantId, a.userId, 'bill', id, this.today());
      await unmatchGoodsReceived(tx, id);
      if (b.workflow_id)
        await this.wf.transitionSystem(tx, a.tenantId, b.workflow_id, 'void', reason);
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'bill_cancelled',
        category: 'financial',
        entityType: 'bill',
        entityId: id,
        summary: `Bill ${b.number} cancelled: ${reason}`,
      });
      return this.billIn(tx, id);
    });
  }

  private async billIn(tx: Tx, id: string) {
    const b = (
      await tx.query(
        `SELECT b.*, b.bill_date::text AS bill_d, b.due_date::text AS due_d, c.name AS contact_name,
                (SELECT d.name FROM departments d WHERE d.id = b.department_id) AS department_name,
                (SELECT wh.name FROM warehouses wh WHERE wh.id = b.warehouse_id) AS warehouse_name,
                w.state AS wf_state, w.approvals AS wf_approvals, w.required_approvals AS wf_required
           FROM bills b JOIN contacts c ON c.id=b.contact_id AND c.tenant_id=b.tenant_id
           LEFT JOIN workflow_instances w ON w.id = b.workflow_id AND w.tenant_id = b.tenant_id WHERE b.id=$1`,
        [id],
      )
    ).rows[0];
    if (!b) throw fail('BILL_NOT_FOUND', 404, 'Bill not found');
    const lines = (
      await tx.query(
        `SELECT bl.*, a.code, a.name AS account_name FROM bill_lines bl JOIN accounts a ON a.id=bl.account_id WHERE bl.bill_id=$1 ORDER BY bl.line_no`,
        [id],
      )
    ).rows;
    const allocs = (
      await tx.query(
        `SELECT source_type, source_id, amount, created_at FROM payables_allocations WHERE bill_id=$1 ORDER BY created_at, id`,
        [id],
      )
    ).rows;
    const received = (
      await tx.query(
        `SELECT r.id, r.grn_no, r.received_date::text AS d, SUM(m.value)::text AS value
           FROM bill_receipt_matches m
           JOIN goods_receipt_stock g ON g.id = m.receipt_stock_id AND g.tenant_id = m.tenant_id
           JOIN procurement_goods_receipts r ON r.id = g.receipt_id AND r.tenant_id = g.tenant_id
          WHERE m.bill_id=$1 GROUP BY r.id, r.grn_no, r.received_date ORDER BY r.received_date, r.grn_no`,
        [id],
      )
    ).rows;
    const reading = (await tx.query(`SELECT file_name FROM ai_readings WHERE bill_id=$1`, [id]))
      .rows[0];
    // The default accounts payable account the supplier's balance is kept in. Every bill posts there, against this supplier.
    const ap = (
      await tx.query(
        `SELECT a.code, a.name FROM account_mappings m JOIN accounts a ON a.id = m.account_id AND a.tenant_id = m.tenant_id WHERE m.key = 'AP_CONTROL'`,
      )
    ).rows[0];
    const settled = allocs.reduce((s, x) => s + BigInt(x.amount), 0n);
    const st = invoiceStatus({
      issued: b.status === 'posted',
      cancelled: b.status === 'cancelled',
      total: BigInt(b.total),
      settled,
      dueDate: b.due_d,
      today: this.today(),
    });
    return {
      id: b.id,
      number: b.number,
      supplierRef: b.supplier_ref,
      status: st === 'submitted' ? 'open' : st,
      contact: { id: b.contact_id, name: b.contact_name },
      payableAccount: ap ? { code: ap.code as string, name: ap.name as string } : null,
      workflowId: (b.workflow_id as string | null) ?? null,
      approval: (b.wf_state as string | null) ?? null,
      approvalsGiven: b.wf_approvals ? (b.wf_approvals as unknown[]).length : 0,
      approvalsRequired: (b.wf_required as number | null) ?? 0,
      branchId: b.branch_id,
      warehouse: b.warehouse_name
        ? { id: b.warehouse_id as string, name: b.warehouse_name as string }
        : null,
      projectId: (b.project_id as string | null) ?? null,
      department: b.department_id
        ? { id: b.department_id as string, name: b.department_name as string }
        : null,
      billDate: b.bill_d,
      dueDate: b.due_d,
      /** the document AI filled this bill in from, before a person checked and saved it */
      aiDocument: (reading?.file_name as string | undefined) ?? null,
      currency: b.currency,
      /** the amounts in the supplier's own currency; every other amount here is naira */
      foreign: foreignView(b, settled, b.status === 'posted'),
      totals: {
        gross: String(b.gross_total),
        discount: String(b.discount_total),
        net: String(b.net_total),
        vat: String(b.vat_total),
        total: String(b.total),
      },
      settled: settled.toString(),
      outstanding: (b.status === 'posted' ? BigInt(b.total) - settled : 0n).toString(),
      notes: b.notes,
      cancelReason: b.cancel_reason,
      entryId: b.entry_id,
      lines: lines.map((l) => ({
        lineNo: l.line_no,
        description: l.description,
        account: { id: l.account_id, code: l.code, name: l.account_name },
        itemId: (l.item_id as string | null) ?? null,
        quantityMilli: String(l.quantity_milli),
        unitPrice: String(l.unit_price),
        foreignUnitPrice: l.fx_unit_price === null ? null : String(l.fx_unit_price),
        discountBp: l.discount_bp,
        taxRateBp: l.tax_rate_bp,
        net: String(l.net),
        vat: String(l.vat),
        total: String(l.total),
      })),
      /** goods receipts this bill covers */
      goodsReceipts: received.map((x) => ({
        id: x.id as string,
        number: x.grn_no as string,
        date: x.d as string,
        value: x.value as string,
      })),
      payments: allocs.map((x) => ({
        type: x.source_type,
        id: x.source_id,
        amount: String(x.amount),
        at: x.created_at,
      })),
    };
  }
  getBill(tenantId: string, id: string) {
    return this.db.forTenant(tenantId, (tx) => this.billIn(tx, id));
  }

  async listBills(
    tenantId: string,
    q: {
      status?: string;
      contactId?: string;
      from?: string;
      to?: string;
      search?: string;
      limit?: number;
      offset?: number;
    },
  ) {
    return this.db.forTenant(tenantId, async (tx) => {
      const status = STATUS_SQL.replace('$TODAY', '$7');
      const r = await tx.query(
        `SELECT COUNT(*) OVER()::int AS _total, b.id, b.number, b.supplier_ref, b.contact_id, c.name AS contact_name, b.bill_date::text AS bill_d, b.due_date::text AS due_d, b.total, b.status AS stored, b.currency, b.exchange_rate, b.foreign_total, ${OUTSTANDING} AS outstanding, ${status} AS status, w.state AS approval
           FROM bills b JOIN contacts c ON c.id=b.contact_id AND c.tenant_id=b.tenant_id
           LEFT JOIN workflow_instances w ON w.id = b.workflow_id AND w.tenant_id = b.tenant_id
          WHERE ($1::text IS NULL OR ${status} = $1) AND ($2::uuid IS NULL OR b.contact_id=$2) AND ($3::date IS NULL OR b.bill_date >= $3) AND ($4::date IS NULL OR b.bill_date <= $4)
            AND ($8::text IS NULL OR b.number ILIKE $8 OR b.supplier_ref ILIKE $8 OR c.name ILIKE $8)
          ORDER BY b.bill_date DESC, b.created_at DESC, b.id LIMIT $5 OFFSET $6`,
        [
          q.status ?? null,
          q.contactId ?? null,
          q.from ?? null,
          q.to ?? null,
          Math.min(q.limit ?? 50, 200),
          q.offset ?? 0,
          this.today(),
          likePattern(q.search),
        ],
      );
      return {
        total: Number(r.rows[0]?._total ?? 0),
        bills: r.rows.map((x) => ({
          id: x.id,
          number: x.number,
          supplierRef: x.supplier_ref,
          status: x.status,
          approval: x.approval ?? null,
          contact: { id: x.contact_id, name: x.contact_name },
          billDate: x.bill_d,
          dueDate: x.due_d,
          total: String(x.total),
          outstanding: x.stored === 'posted' ? String(x.outstanding) : '0',
          foreign: foreignView(x, BigInt(x.total) - BigInt(x.outstanding), x.stored === 'posted'),
        })),
      };
    });
  }

  // ---------------------------------------------------------------- applying

  private async allocate(
    tx: Tx,
    a: Actor,
    contactId: string,
    sourceType: 'payment' | 'credit_note',
    sourceId: string,
    parts: Array<{ billId: string; amount: bigint }>,
    entryId: string | null = null,
  ) {
    for (const p of [...parts].sort((x, y) => (x.billId < y.billId ? -1 : 1))) {
      const b = (
        await tx.query(
          `SELECT id, total, status, contact_id, number FROM bills WHERE id=$1 FOR UPDATE`,
          [p.billId],
        )
      ).rows[0];
      if (!b || b.contact_id !== contactId)
        throw fail('BILL_NOT_FOUND', 404, 'Bill not found for this supplier');
      if (b.status !== 'posted')
        throw fail('BILL_NOT_PAYABLE', 409, `${b.number ?? 'This bill'} is not open for payment`);
      const outstanding = BigInt(b.total) - (await this.settledOf(tx, b.id));
      if (p.amount <= 0n) throw fail('INVALID_AMOUNT', 422, 'Amounts must be above zero');
      if (p.amount > outstanding)
        throw fail(
          'OVER_ALLOCATION',
          409,
          `${b.number} has only ${formatNaira(outstanding)} outstanding`,
        );
      await tx.query(
        `INSERT INTO payables_allocations (id, tenant_id, bill_id, contact_id, source_type, source_id, amount, created_by, entry_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          randomUUID(),
          a.tenantId,
          b.id,
          contactId,
          sourceType,
          sourceId,
          p.amount.toString(),
          a.userId,
          entryId,
        ],
      );
    }
  }

  // ---------------------------------------------------------------- payments

  async createPayment(a: Actor, i: z.infer<typeof supplierPaymentSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      // the business's own method decides how the payment is posted
      const pm = await this.methods.resolve(tx, i.paymentMethodId, i.method);
      i = { ...i, method: pm.kind };
      const c = await lockContact(tx, i.contactId, 'supplier');
      const entered = BigInt(i.amount);
      if (entered <= 0n) throw fail('INVALID_AMOUNT', 422, 'The amount must be above zero');
      const parts = (i.allocations ?? []).map((p) => ({
        billId: p.billId,
        amount: BigInt(p.amount),
      }));
      if (new Set(parts.map((p) => p.billId)).size !== parts.length)
        throw fail('DUPLICATE_ALLOCATION', 422, 'A bill appears twice');
      if (parts.reduce((s, p) => s + p.amount, 0n) > entered)
        throw fail('OVER_ALLOCATION', 422, 'More is allocated than is being paid');
      const withheld = BigInt(i.whtAmount ?? '0');
      if (withheld >= entered)
        throw fail(
          'INVALID_WITHHOLDING',
          422,
          'The tax kept back must be less than the amount being settled',
        );
      const branchId = await resolveBranch(tx, i.branchId);
      await bankCodeFor(tx, i.method, i.bankAccountId); // refuse a bad bank account now, not at posting
      if (i.currency) await assertForeign(tx, this.entitlements, i.currency);
      const money = i.currency
        ? {
            currency: i.currency,
            amount: entered,
            rate: await rateOn(tx, i.currency, i.paymentDate, i.exchangeRate),
          }
        : null;
      if (!money)
        await assertNairaDocuments(
          tx,
          'bills',
          parts.map((p) => p.billId),
        );
      await bankFx(tx, i.method === 'cash' ? null : i.bankAccountId, money);
      const plan =
        money && !i.expenseAccountId
          ? await settleForeign(
              tx,
              'supplier',
              c.id,
              money,
              parts.length ? parts.map((p) => ({ id: p.billId, amount: p.amount })) : null,
            )
          : null;
      const amount = plan?.total ?? (money ? toNaira(money.amount, money.rate) : entered);
      const wht = money ? toNaira(withheld, money.rate) : withheld;
      if (amount <= wht)
        throw fail('INVALID_AMOUNT', 422, 'The amount is less than one kobo at that rate');
      if (i.expenseAccountId) {
        const x = await costAccount(tx, i.expenseAccountId);
        const type = (await tx.query(`SELECT type FROM accounts WHERE id=$1`, [x.id])).rows[0]
          ?.type;
        if (type !== 'expense')
          throw fail(
            'INVALID_EXPENSE_ACCOUNT',
            422,
            'Choose an expense account for what this payment was for',
          );
      }
      const id = randomUUID();
      const w = await this.wf.create(tx, a, {
        docType: 'expense_payment',
        docId: id,
        title: `Payment to ${c.name}`,
        amount,
        branchId,
      });
      await tx.query(
        `INSERT INTO supplier_payments (id, tenant_id, contact_id, branch_id, payment_date, method, amount, reference, notes, allocations, workflow_id, created_by, bank_account_id, expense_account_id, payment_method_id, method_name, wht_total, currency, fx_amount, fx_rate, fx_wht, fx_difference) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)`,
        [
          id,
          a.tenantId,
          c.id,
          branchId,
          i.paymentDate,
          i.method,
          amount.toString(),
          i.reference ?? null,
          i.notes ?? null,
          JSON.stringify(
            parts.map((p) => ({
              billId: p.billId,
              amount: (plan?.parts.find((x) => x.id === p.billId)?.amount ?? p.amount).toString(),
              ...(money ? { fxAmount: p.amount.toString() } : {}),
            })),
          ),
          w.id,
          a.userId,
          i.bankAccountId ?? null,
          i.expenseAccountId ?? null,
          pm.id,
          pm.name,
          wht.toString(),
          money?.currency ?? 'NGN',
          money?.amount.toString() ?? null,
          money?.rate ?? null,
          money ? withheld.toString() : '0',
          plan ? (plan.total - plan.worth).toString() : '0',
        ],
      );
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'payment_drafted',
        category: 'financial',
        entityType: 'supplier_payment',
        entityId: id,
        summary: `Draft payment to ${c.name}`,
        changes: { amount: { from: null, to: amount.toString() } },
      });
      return this.paymentIn(tx, id);
    });
  }

  async postPayment(a: Actor, id: string) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const pre = (await tx.query(`SELECT contact_id FROM supplier_payments WHERE id=$1`, [id]))
        .rows[0];
      if (!pre) throw fail('PAYMENT_NOT_FOUND', 404, 'Payment not found');
      const c = await lockContact(tx, pre.contact_id, 'any');
      const p = (
        await tx.query(
          `SELECT *, payment_date::text AS d FROM supplier_payments WHERE id=$1 FOR UPDATE`,
          [id],
        )
      ).rows[0];
      if (p.status !== 'draft') throw fail('ALREADY_POSTED', 409, 'This payment is already posted');
      const state = (
        await tx.query(`SELECT state FROM workflow_instances WHERE id=$1`, [p.workflow_id])
      ).rows[0]?.state;
      if (state !== 'approved')
        throw fail(
          'NOT_APPROVED',
          409,
          `This payment is ${String(state).replace(/_/g, ' ')}. It must be approved before it is paid`,
        );
      const drafted = p.allocations as Array<{ billId: string; amount: string; fxAmount?: string }>;
      let parts = p.expense_account_id
        ? []
        : drafted.map((x) => ({ billId: x.billId, amount: BigInt(x.amount) }));
      const money = p.fx_amount
        ? {
            currency: p.currency as string,
            amount: BigInt(p.fx_amount),
            rate: String(p.fx_rate),
          }
        : null;
      // the bills may have been part paid since the draft, so what this clears is worked out again
      const plan =
        money && !p.expense_account_id
          ? await settleForeign(
              tx,
              'supplier',
              c.id,
              money,
              drafted.length
                ? drafted.map((x) => ({ id: x.billId, amount: BigInt(x.fxAmount!) }))
                : null,
            )
          : null;
      const amount = plan?.total ?? BigInt(p.amount);
      /** above zero when the supplier was paid for less naira than the bills stood at */
      const made = plan ? plan.total - plan.worth : 0n;
      if (plan) parts = plan.parts.map((x) => ({ billId: x.id, amount: x.amount }));
      else if (!parts.length && !p.expense_account_id) {
        const owing = (
          await tx.query(
            `SELECT b.id, b.due_date::text AS due, ${OUTSTANDING} AS outstanding FROM bills b WHERE b.contact_id=$1 AND b.status='posted' AND b.foreign_total IS NULL ORDER BY b.id FOR UPDATE`,
            [c.id],
          )
        ).rows;
        parts = autoAllocate(
          amount,
          owing.map((o) => ({ id: o.id, due: o.due, outstanding: BigInt(o.outstanding) })),
        ).allocations.map((x) => ({ billId: x.id, amount: x.amount }));
      }
      const held = p.expense_account_id
        ? 0n
        : amount - parts.reduce((sum, x) => sum + x.amount, 0n);
      const wht = BigInt(p.wht_total);
      await ensureMapped(tx, a.tenantId, [
        ...(held > 0n ? (['SUPPLIER_ADVANCES'] as const) : []),
        ...(wht > 0n ? (['WHT_PAYABLE'] as const) : []),
        ...(money ? (['FX_GAIN', 'FX_LOSS'] as const) : []),
      ]);
      const bankCode = await bankCodeFor(tx, p.method, p.bank_account_id ?? undefined);
      const bank = await bankFx(
        tx,
        p.method === 'cash' ? null : p.bank_account_id,
        money && { ...money, amount: money.amount - BigInt(p.fx_wht) },
      );
      const number = await nextNumber(tx, a.tenantId, 'payment', 'PAY-');
      const entry = await this.posting.post(tx, a.tenantId, {
        entryDate: p.d,
        sourceType: 'supplier_payment',
        sourceId: id,
        branchId: p.branch_id ?? undefined,
        currency: 'NGN',
        memo: `Payment ${number} to ${c.name}`,
        postedBy: a.userId,
        // For something paid directly the expense itself is posted: expense up, bank or cash down. Otherwise the supplier's payable goes down.
        lines: [
          ...(p.expense_account_id
            ? requisitionLines(
                amount,
                (await costAccount(tx, p.expense_account_id)).code,
                p.method as Method,
                p.branch_id ?? undefined,
                bankCode,
                wht,
              )
            : supplierPaymentLines(
                amount,
                p.method as Method,
                c.id,
                p.branch_id ?? undefined,
                bankCode,
                { held, wht, investing: await this.assetPart(tx, parts) },
              )
          ).map((l) =>
            l.credit === undefined || l.accountKey === 'WHT_PAYABLE'
              ? l
              : { ...l, credit: l.credit - made, fx: bank },
          ),
          ...exchangeLines(made, p.branch_id ?? undefined),
        ],
      });
      await tx.query(
        `UPDATE supplier_payments SET status='posted', number=$2, entry_id=$3, posted_at=$4, posted_by=$5, advance_held=$6, amount=$7, fx_difference=$8 WHERE id=$1`,
        [
          id,
          number,
          entry.id,
          this.clock.now().toISOString(),
          a.userId,
          held.toString(),
          amount.toString(),
          made.toString(),
        ],
      );
      if (!p.expense_account_id) await this.allocate(tx, a, c.id, 'payment', id, parts);
      await this.wf.transitionSystem(tx, a.tenantId, p.workflow_id, 'post');
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'payment_posted',
        category: 'financial',
        entityType: 'supplier_payment',
        entityId: id,
        summary: `Payment ${number} to ${c.name} posted`,
        changes: {
          amount: { from: null, to: amount.toString() },
          method: { from: null, to: p.method },
        },
      });
      return this.paymentIn(tx, id);
    });
  }

  /** A payment that never arrived: the bank returned it, or it was recorded by mistake. The bills are owed again. */
  async reversePayment(a: Actor, id: string, reason: string) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const pre = (await tx.query(`SELECT contact_id FROM supplier_payments WHERE id=$1`, [id]))
        .rows[0];
      if (!pre) throw fail('PAYMENT_NOT_FOUND', 404, 'Payment not found');
      await lockContact(tx, pre.contact_id, 'any');
      const p = (
        await tx.query(
          `SELECT *, payment_date::text AS d FROM supplier_payments WHERE id=$1 FOR UPDATE`,
          [id],
        )
      ).rows[0];
      if (p.status === 'reversed')
        throw fail('ALREADY_REVERSED', 409, 'This payment has already been reversed');
      if (p.status !== 'posted')
        throw fail('NOT_POSTED', 409, 'Only a payment that was made can be reversed');
      if ((await creditUsed(tx, 'payment', id)).refunded > 0n)
        throw fail(
          'PAYMENT_REFUNDED',
          409,
          'The supplier refunded part of this payment. Reverse the refund first',
        );
      const undo = (entryId: string) =>
        this.posting.reverse(tx, a.tenantId, entryId, {
          // a payment dated ahead is undone on its own day, never before it
          entryDate: p.d > this.today() ? p.d : this.today(),
          memo: `Reversal of ${p.number}: ${reason}`,
          postedBy: a.userId,
        });
      const rev = await undo(p.entry_id);
      // credit from this payment used on a bill later was moved by entries of its own
      const moved = await tx.query(
        `SELECT DISTINCT entry_id FROM payables_allocations WHERE source_type='payment' AND source_id=$1 AND entry_id IS NOT NULL ORDER BY entry_id`,
        [id],
      );
      for (const m of moved.rows) await undo(m.entry_id);
      await tx.query(
        `DELETE FROM payables_allocations WHERE source_type='payment' AND source_id=$1`,
        [id],
      );
      await tx.query(
        `UPDATE supplier_payments
            SET status='reversed', advance_held=0, reversed_at=$2, reversed_by=$3, reversal_reason=$4, reversal_entry_id=$5
          WHERE id=$1`,
        [id, this.clock.now().toISOString(), a.userId, reason, rev.id],
      );
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'payment_reversed',
        category: 'financial',
        entityType: 'supplier_payment',
        entityId: id,
        summary: `Payment ${p.number} reversed: ${reason}`,
      });
      return this.paymentIn(tx, id);
    });
  }

  /** How much of what these bills are being paid is for equipment and other long-term assets. */
  private async assetPart(tx: Tx, parts: Array<{ billId: string; amount: bigint }>) {
    if (!parts.length) return 0n;
    const rows = (
      await tx.query(
        `SELECT l.bill_id, SUM(l.net) AS net, COALESCE(SUM(l.net) FILTER (WHERE a.subtype = ANY($2::text[])), 0) AS assets
           FROM bill_lines l JOIN accounts a ON a.id = l.account_id WHERE l.bill_id = ANY($1::uuid[]) GROUP BY l.bill_id`,
        [
          parts.map((p) => p.billId),
          ACCOUNT_CLASS_KEYS.filter((k) => ACCOUNT_CLASSES[k].cashFlow === 'investing'),
        ],
      )
    ).rows;
    return parts.reduce((t, p) => {
      const b = rows.find((r) => r.bill_id === p.billId);
      const net = BigInt(b?.net ?? 0);
      return net > 0n ? t + (p.amount * BigInt(b!.assets)) / net : t;
    }, 0n);
  }

  private async paymentIn(tx: Tx, id: string) {
    const p = (
      await tx.query(
        `SELECT p.*, p.payment_date::text AS d, c.name AS contact_name, w.state AS wf_state, ba.id AS bank_id, ba.name AS bank_name, xa.code AS exp_code, xa.name AS exp_name, ru.name AS reversed_by_name FROM supplier_payments p LEFT JOIN users ru ON ru.id = p.reversed_by LEFT JOIN accounts xa ON xa.id = p.expense_account_id AND xa.tenant_id = p.tenant_id JOIN contacts c ON c.id=p.contact_id AND c.tenant_id=p.tenant_id LEFT JOIN workflow_instances w ON w.id=p.workflow_id LEFT JOIN bank_accounts ba ON ba.tenant_id=p.tenant_id AND p.method <> 'cash' AND ((p.bank_account_id IS NOT NULL AND ba.id = p.bank_account_id) OR (p.bank_account_id IS NULL AND ba.is_default)) WHERE p.id=$1`,
        [id],
      )
    ).rows[0];
    if (!p) throw fail('PAYMENT_NOT_FOUND', 404, 'Payment not found');
    const al = (
      await tx.query(
        `SELECT a.bill_id, a.amount, b.number FROM payables_allocations a JOIN bills b ON b.id=a.bill_id WHERE a.source_type='payment' AND a.source_id=$1 ORDER BY a.created_at, a.id`,
        [id],
      )
    ).rows;
    const applied = al.reduce((s, x) => s + BigInt(x.amount), 0n);
    const { refunded } = await creditUsed(tx, 'payment', id);
    return {
      id: p.id,
      number: p.number,
      status: p.status,
      approval: p.wf_state,
      workflowId: p.workflow_id,
      contact: { id: p.contact_id, name: p.contact_name },
      date: p.d,
      method: p.method,
      // the business's own name for the method, when one was chosen
      methodName: (p.method_name as string | null) ?? null,

      bank: p.bank_id ? { id: p.bank_id as string, name: p.bank_name as string } : null,

      expenseAccount: p.expense_account_id
        ? {
            id: p.expense_account_id as string,
            code: p.exp_code as string,
            name: p.exp_name as string,
          }
        : null,
      amount: String(p.amount),
      /** what was really paid, when it was not naira */
      foreign: paymentFxView(p),
      /** kept back for the tax authority: the supplier was paid `amount` less this */
      wht: String(p.wht_total),
      refunded: refunded.toString(),
      reference: p.reference,
      allocations:
        p.status === 'draft'
          ? p.allocations
          : al.map((x) => ({ billId: x.bill_id, bill: x.number, amount: String(x.amount) })),
      reversedAt: p.reversed_at ? new Date(p.reversed_at).toISOString() : null,
      reversedBy: (p.reversed_by_name as string | null) ?? null,
      reversalReason: (p.reversal_reason as string | null) ?? null,
      unallocated:
        p.expense_account_id || p.status === 'reversed'
          ? '0'
          : p.status === 'posted'
            ? (BigInt(p.amount) - applied - refunded).toString()
            : String(p.amount),
      entryId: p.entry_id,
    };
  }
  getPayment(tenantId: string, id: string) {
    return this.db.forTenant(tenantId, (tx) => this.paymentIn(tx, id));
  }
  async listPayments(
    tenantId: string,
    q: { contactId?: string; status?: string; search?: string; limit?: number; offset?: number },
  ) {
    return this.db.forTenant(tenantId, async (tx) => {
      const r = await tx.query(
        `SELECT COUNT(*) OVER()::int AS _total, p.id, p.number, p.status, p.payment_date::text AS d, p.method, p.method_name, p.amount, p.contact_id, c.name AS contact_name, w.state AS wf_state, ba.name AS bank_name
           FROM supplier_payments p JOIN contacts c ON c.id=p.contact_id AND c.tenant_id=p.tenant_id LEFT JOIN workflow_instances w ON w.id=p.workflow_id
          LEFT JOIN bank_accounts ba ON ba.tenant_id=p.tenant_id AND p.method <> 'cash' AND ((p.bank_account_id IS NOT NULL AND ba.id = p.bank_account_id) OR (p.bank_account_id IS NULL AND ba.is_default))
          WHERE ($1::uuid IS NULL OR p.contact_id=$1) AND ($2::text IS NULL OR p.status=$2) AND ($5::text IS NULL OR p.number ILIKE $5 OR c.name ILIKE $5) ORDER BY p.payment_date DESC, p.created_at DESC LIMIT $3 OFFSET $4`,
        [
          q.contactId ?? null,
          q.status ?? null,
          Math.min(q.limit ?? 50, 200),
          q.offset ?? 0,
          likePattern(q.search),
        ],
      );
      return {
        total: Number(r.rows[0]?._total ?? 0),
        payments: r.rows.map((x) => ({
          id: x.id,
          number: x.number,
          status: x.status,
          approval: x.wf_state,
          date: x.d,
          method: x.method,
          methodName: (x.method_name as string | null) ?? null,
          bank: (x.bank_name as string | null) ?? null,
          amount: String(x.amount),
          contact: { id: x.contact_id, name: x.contact_name },
        })),
      };
    });
  }

  async applyCredit(
    a: Actor,
    sourceType: 'payment' | 'credit_note',
    sourceId: string,
    allocations: z.infer<typeof payableAllocationsSchema>,
  ) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const src = (
        await tx.query(
          sourceType === 'payment'
            ? `SELECT contact_id, amount, number, branch_id, payment_date::text AS d FROM supplier_payments WHERE id=$1 AND status='posted' AND expense_account_id IS NULL`
            : `SELECT n.contact_id, n.total AS amount, n.number, b.branch_id, n.issue_date::text AS d FROM supplier_credit_notes n JOIN bills b ON b.id = n.bill_id WHERE n.id=$1 AND n.status='issued'`,
          [sourceId],
        )
      ).rows[0];
      if (!src) throw fail('SOURCE_NOT_FOUND', 404, 'Nothing to apply was found');
      await lockContact(tx, src.contact_id);
      const creditType = sourceType === 'payment' ? 'payment' : 'supplier_credit_note';
      const { used } = await creditUsed(tx, creditType, sourceId);
      const parts = allocations.map((p) => ({ billId: p.billId, amount: BigInt(p.amount) }));
      if (new Set(parts.map((p) => p.billId)).size !== parts.length)
        throw fail('DUPLICATE_ALLOCATION', 422, 'A bill appears twice');
      const want = parts.reduce((s, p) => s + p.amount, 0n);
      if (want > BigInt(src.amount) - used)
        throw fail(
          'INSUFFICIENT_CREDIT',
          409,
          `Only ${formatNaira(BigInt(src.amount) - used)} is left to apply`,
        );
      const entryId = await releaseHeld(tx, this.posting, a, {
        type: creditType,
        id: sourceId,
        number: src.number,
        contactId: src.contact_id,
        branchId: src.branch_id ?? undefined,
        want,
        date: src.d > this.today() ? src.d : this.today(),
      });
      await this.allocate(tx, a, src.contact_id, sourceType, sourceId, parts, entryId);
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'supplier_credit_applied',
        category: 'financial',
        entityType: sourceType === 'payment' ? 'supplier_payment' : 'supplier_credit_note',
        entityId: sourceId,
        summary: 'Supplier credit applied to bills',
        changes: { amount: { from: null, to: want.toString() } },
      });
      return sourceType === 'payment'
        ? this.paymentIn(tx, sourceId)
        : this.creditNoteIn(tx, sourceId);
    });
  }

  // ------------------------------------------------------ supplier credit notes

  private async assertCreditable(
    tx: Tx,
    bill: { id: string; total: string | bigint; number: string },
    amount: bigint,
  ) {
    const done = BigInt(
      (
        await tx.query(
          `SELECT COALESCE(SUM(total),0) AS s FROM supplier_credit_notes WHERE bill_id=$1 AND status='issued'`,
          [bill.id],
        )
      ).rows[0].s,
    );
    if (done + amount > BigInt(bill.total))
      throw fail(
        'CREDIT_EXCEEDS_BILL',
        409,
        `Credit notes against ${bill.number} cannot add up to more than the bill (${formatNaira(bill.total)}, ${formatNaira(done)} already credited)`,
      );
  }

  async createCreditNote(a: Actor, i: z.infer<typeof supplierCreditNoteSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const b = (
        await tx.query(`SELECT id, contact_id, status, total, number FROM bills WHERE id=$1`, [
          i.billId,
        ])
      ).rows[0];
      if (!b) throw fail('BILL_NOT_FOUND', 404, 'Bill not found');
      if (b.status !== 'posted')
        throw fail('BILL_NOT_POSTED', 409, 'Only a posted bill can be credited');
      const lines = await buildLines(tx, i.lines);
      const t = documentTotals(lines);
      if (t.total <= 0n) throw fail('ZERO_CREDIT', 422, 'A credit note must be for more than zero');
      await this.assertCreditable(tx, b, t.total);
      const id = randomUUID();
      const stored = lines.map((l) => ({
        lineNo: l.lineNo,
        description: l.description,
        accountId: l.accountId,
        code: l.code,
        itemId: l.itemId,
        returned: l.returned,
        quantityMilli: l.quantityMilli.toString(),
        unitPrice: l.unitPrice.toString(),
        discountBp: l.discountBp,
        taxRateBp: l.taxRateBp,
        net: l.net.toString(),
        vat: l.vat.toString(),
        total: l.total.toString(),
      }));
      await tx.query(
        `INSERT INTO supplier_credit_notes (id, tenant_id, supplier_ref, bill_id, contact_id, issue_date, reason, lines, net_total, vat_total, total, created_by, kind) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [
          id,
          a.tenantId,
          i.supplierRef ?? null,
          b.id,
          b.contact_id,
          i.issueDate,
          i.reason,
          JSON.stringify(stored),
          t.net.toString(),
          t.vat.toString(),
          t.total.toString(),
          a.userId,
          i.kind ?? 'credit_note',
        ],
      );
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'supplier_credit_drafted',
        category: 'financial',
        entityType: 'supplier_credit_note',
        entityId: id,
        summary: `Draft supplier credit note against ${b.number}`,
        changes: { total: { from: null, to: t.total.toString() } },
      });
      return this.creditNoteIn(tx, id);
    });
  }

  async issueCreditNote(a: Actor, id: string) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const pre = (await tx.query(`SELECT contact_id FROM supplier_credit_notes WHERE id=$1`, [id]))
        .rows[0];
      if (!pre) throw fail('CREDIT_NOTE_NOT_FOUND', 404, 'Credit note not found');
      const c = await lockContact(tx, pre.contact_id);
      const cn = (
        await tx.query(
          `SELECT *, issue_date::text AS d FROM supplier_credit_notes WHERE id=$1 FOR UPDATE`,
          [id],
        )
      ).rows[0];
      if (cn.status !== 'draft')
        throw fail('ALREADY_ISSUED', 409, 'This credit note is already issued');
      const b = (
        await tx.query(
          `SELECT id, total, number, status, branch_id FROM bills WHERE id=$1 FOR UPDATE`,
          [cn.bill_id],
        )
      ).rows[0];
      if (b.status !== 'posted') throw fail('BILL_NOT_POSTED', 409, 'The bill is no longer open');
      const total = BigInt(cn.total);
      await this.assertCreditable(tx, b, total);
      const debitNote = cn.kind === 'debit_note';
      const number = debitNote
        ? await nextNumber(tx, a.tenantId, 'supplier_debit_note', 'SDN-')
        : await nextNumber(tx, a.tenantId, 'supplier_credit_note', 'SCN-');
      const lines = cn.lines as Array<{
        code: string;
        net: string;
        itemId?: string;
        returned?: boolean;
        quantityMilli: string;
      }>;
      // stock lines take off what the store takes off, so the two always agree; the rest is a price difference
      const off = await this.stock.forSupplierCredit(tx, a, {
        id,
        number,
        date: cn.d,
        billId: b.id,
        lines,
      });
      const parts = lines.map((l, k) => ({ code: l.code, net: off[k] ?? BigInt(l.net) }));
      const variance = BigInt(cn.net_total) - parts.reduce((t, p) => t + p.net, 0n);
      if (variance !== 0n) await ensureMapped(tx, a.tenantId, ['PURCHASE_VARIANCE']);
      const outstanding = BigInt(b.total) - (await this.settledOf(tx, b.id));
      const apply = total < outstanding ? total : outstanding;
      const held = total - apply;
      if (held > 0n) await ensureMapped(tx, a.tenantId, ['SUPPLIER_REFUNDS']);
      const entry = await this.posting.post(tx, a.tenantId, {
        entryDate: cn.d,
        sourceType: 'supplier_credit_note',
        sourceId: id,
        branchId: b.branch_id ?? undefined,
        currency: 'NGN',
        memo: debitNote
          ? `Debit note ${number} to ${c.name}`
          : `Supplier credit ${number} from ${c.name}`,
        postedBy: a.userId,
        lines: supplierCreditPostingLines(
          parts,
          BigInt(cn.vat_total),
          total,
          c.id,
          b.branch_id ?? undefined,
          held,
          variance,
        ),
      });
      await tx.query(
        `UPDATE supplier_credit_notes SET status='issued', number=$2, entry_id=$3, issued_by=$4, issued_at=$5 WHERE id=$1`,
        [id, number, entry.id, a.userId, this.clock.now().toISOString()],
      );
      await setHeld(tx, 'supplier_credit_note', id, held);
      if (apply > 0n)
        await this.allocate(tx, a, c.id, 'credit_note', id, [{ billId: b.id, amount: apply }]);
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'supplier_credit_issued',
        category: 'financial',
        entityType: 'supplier_credit_note',
        entityId: id,
        summary: `Supplier credit ${number} recorded against ${b.number}`,
        changes: {
          total: { from: null, to: total.toString() },
          number: { from: null, to: number },
        },
      });
      return this.creditNoteIn(tx, id);
    });
  }

  async deleteCreditNote(a: Actor, id: string) {
    await this.db.forTenant(a.tenantId, async (tx) => {
      const cn = (
        await tx.query(`SELECT status FROM supplier_credit_notes WHERE id=$1 FOR UPDATE`, [id])
      ).rows[0];
      if (!cn) throw fail('CREDIT_NOTE_NOT_FOUND', 404, 'Credit note not found');
      if (cn.status !== 'draft')
        throw fail('NOT_A_DRAFT', 409, 'An issued credit note cannot be deleted');
      await tx.query(`DELETE FROM supplier_credit_notes WHERE id=$1`, [id]);
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'supplier_credit_draft_deleted',
        category: 'financial',
        entityType: 'supplier_credit_note',
        entityId: id,
        summary: 'Draft supplier credit note deleted',
      });
    });
  }

  private async creditNoteIn(tx: Tx, id: string) {
    const c = (
      await tx.query(
        `SELECT cn.*, cn.issue_date::text AS d, b.number AS bill_number, ct.name AS contact_name FROM supplier_credit_notes cn JOIN bills b ON b.id=cn.bill_id JOIN contacts ct ON ct.id=cn.contact_id AND ct.tenant_id=cn.tenant_id WHERE cn.id=$1`,
        [id],
      )
    ).rows[0];
    if (!c) throw fail('CREDIT_NOTE_NOT_FOUND', 404, 'Credit note not found');
    const { applied, refunded, used } = await creditUsed(tx, 'supplier_credit_note', id);
    return {
      id: c.id,
      number: c.number,
      kind: c.kind as 'credit_note' | 'debit_note',
      supplierRef: c.supplier_ref,
      status: c.status,
      bill: { id: c.bill_id, number: c.bill_number },
      contact: { id: c.contact_id, name: c.contact_name },
      date: c.d,
      reason: c.reason,
      lines: c.lines,
      totals: { net: String(c.net_total), vat: String(c.vat_total), total: String(c.total) },
      applied: applied.toString(),
      refunded: refunded.toString(),
      unapplied: c.status === 'issued' ? (BigInt(c.total) - used).toString() : '0',
    };
  }
  getCreditNote(tenantId: string, id: string) {
    return this.db.forTenant(tenantId, (tx) => this.creditNoteIn(tx, id));
  }

  // ----------------------------------------------------------------- ageing

  async ageing(tenantId: string, asOf?: string, o: AgeingOptions = {}) {
    return this.db.forTenant(tenantId, async (tx) => {
      const date = asOf ?? this.today();
      const only = [date, o.branchId ?? null, o.currency ?? null];
      const bills = (
        await tx.query(
          `SELECT b.id, b.number, b.supplier_ref, b.bill_date::text AS issued, b.contact_id, c.name, b.due_date::text AS due, b.total - COALESCE((SELECT SUM(a.amount) FROM payables_allocations a WHERE a.bill_id=b.id AND a.created_at::date <= $1::date),0) AS outstanding
             FROM bills b JOIN contacts c ON c.id=b.contact_id AND c.tenant_id=b.tenant_id
            WHERE b.posted_at::date <= $1::date AND (b.status='posted' OR (b.status='cancelled' AND b.cancelled_at::date > $1::date))
              AND ($2::uuid IS NULL OR b.branch_id = $2) AND ($3::text IS NULL OR b.currency = $3)`,
          only,
        )
      ).rows;
      const PAID = `($2::uuid IS NULL OR p.branch_id = $2) AND ($3::text IS NULL OR p.currency = $3)`;
      // a credit note from a supplier need not name a bill; then it is in naira
      const NOTE = `($2::uuid IS NULL OR COALESCE(n.branch_id, (SELECT b.branch_id FROM bills b WHERE b.id = n.bill_id)) = $2)
               AND ($3::text IS NULL OR COALESCE((SELECT b.currency FROM bills b WHERE b.id = n.bill_id), 'NGN') = $3)`;
      const credit = (
        await tx.query(
          `SELECT s.contact_id, c.name, SUM(s.amount - s.applied) AS credit FROM (
          SELECT p.contact_id, p.amount, COALESCE((SELECT SUM(a.amount) FROM payables_allocations a WHERE a.source_type='payment' AND a.source_id=p.id AND a.created_at::date <= $1::date),0) AS applied FROM supplier_payments p WHERE p.status='posted' AND p.expense_account_id IS NULL AND p.payment_date <= $1::date AND ${PAID}
          UNION ALL
          SELECT n.contact_id, n.total, COALESCE((SELECT SUM(a.amount) FROM payables_allocations a WHERE a.source_type='credit_note' AND a.source_id=n.id AND a.created_at::date <= $1::date),0) FROM supplier_credit_notes n WHERE n.status='issued' AND n.issued_at::date <= $1::date AND ${NOTE}
          UNION ALL
          SELECT f.contact_id, 0, f.amount FROM refunds f WHERE f.side='supplier' AND f.status='posted' AND f.refund_date <= $1::date
             AND (($2::uuid IS NULL AND $3::text IS NULL)
               OR EXISTS (SELECT 1 FROM supplier_payments p WHERE f.source_type='payment' AND p.id = f.source_id AND ${PAID})
               OR EXISTS (SELECT 1 FROM supplier_credit_notes n WHERE f.source_type='supplier_credit_note' AND n.id = f.source_id AND ${NOTE}))
        ) s JOIN contacts c ON c.id=s.contact_id GROUP BY s.contact_id, c.name HAVING SUM(s.amount - s.applied) <> 0`,
          only,
        )
      ).rows;
      return ageingReport(
        date,
        bills.map((x) => ({
          id: x.id,
          number: x.number ?? x.supplier_ref ?? 'Bill',
          issued: x.issued,
          due: x.due,
          contactId: x.contact_id,
          name: x.name,
          outstanding: BigInt(x.outstanding),
        })),
        credit.map((x) => ({ contactId: x.contact_id, name: x.name, credit: BigInt(x.credit) })),
        o,
      );
    });
  }

  balance(tenantId: string, contactId: string) {
    return this.db.forTenant(tenantId, (tx) => payableBalance(tx, contactId));
  }

  // ------------------------------------------------------------------ Bill Disputes (§5)

  setBillDispute(a: Actor, id: string, input: { disputed: boolean; reason?: string }) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const b = (
        await tx.query(`SELECT id, number, status FROM bills WHERE id = $1 FOR UPDATE`, [id])
      ).rows[0];
      if (!b) throw fail('BILL_NOT_FOUND', 404, 'Supplier bill not found');
      if (b.status === 'cancelled')
        throw fail('BILL_CANCELLED', 409, 'Cancelled bills cannot be disputed');
      await tx.query(
        `UPDATE bills
            SET disputed = $2,
                dispute_reason = CASE WHEN $2 THEN $3 ELSE NULL END,
                disputed_at = CASE WHEN $2 THEN now() ELSE NULL END
          WHERE id = $1`,
        [id, input.disputed, input.reason ?? null],
      );
      await this.audit.record(tx, {
        module: 'accounting',
        action: input.disputed ? 'bill_disputed' : 'bill_dispute_resolved',
        category: 'financial',
        entityType: 'bill',
        entityId: id,
        summary: `${b.number ?? id} ${input.disputed ? 'marked disputed' : 'dispute cleared'}`,
      });
      return {
        id,
        disputed: input.disputed,
        reason: input.disputed ? (input.reason ?? null) : null,
      };
    });
  }

  // ------------------------------------------------------------------ AP Clear & Reallocate (§5)

  movePaymentAllocation(
    a: Actor,
    paymentId: string,
    input: { fromBillId: string; toBillId: string; amount: string },
  ) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const p = (
        await tx.query(`SELECT * FROM supplier_payments WHERE id = $1 FOR UPDATE`, [paymentId])
      ).rows[0];
      if (!p) throw fail('PAYMENT_NOT_FOUND', 404, 'Supplier payment not found');
      if (p.status !== 'posted')
        throw fail('NOT_POSTED', 409, 'Only a posted supplier payment can be reallocated');
      if (p.currency && p.currency !== 'NGN')
        throw fail(
          'FOREIGN_REALLOCATION',
          422,
          'Foreign-currency payment reallocation is not supported',
        );

      const amt = BigInt(input.amount);
      const fromAlloc = BigInt(
        (
          await tx.query<{ s: string }>(
            `SELECT COALESCE(SUM(amount), 0)::text AS s FROM payables_allocations
              WHERE source_type = 'payment' AND source_id = $1 AND bill_id = $2`,
            [paymentId, input.fromBillId],
          )
        ).rows[0]?.s ?? '0',
      );
      if (amt > fromAlloc) {
        throw fail(
          'EXCEEDS_ALLOCATED',
          409,
          `Only ${formatNaira(fromAlloc)} of this payment is allocated to the source bill`,
        );
      }

      const toBill = (
        await tx.query<{
          id: string;
          contact_id: string;
          status: string;
          disputed: boolean;
          outstanding: string;
        }>(
          `SELECT b.id, b.contact_id, b.status, b.disputed,
                  (${OUTSTANDING})::text AS outstanding
             FROM bills b WHERE b.id = $1 FOR UPDATE`,
          [input.toBillId],
        )
      ).rows[0];
      if (!toBill || toBill.contact_id !== p.contact_id)
        throw fail('BILL_NOT_FOUND', 404, 'Destination bill not found for this supplier');
      if (toBill.status === 'draft' || toBill.status === 'cancelled')
        throw fail('BILL_NOT_OPEN', 409, 'Destination bill is not open');
      if (toBill.disputed)
        throw fail('BILL_DISPUTED', 409, 'Cannot allocate payment to a disputed supplier bill');
      if (amt > BigInt(toBill.outstanding))
        throw fail(
          'EXCEEDS_OUTSTANDING',
          409,
          `Destination bill only has ${formatNaira(BigInt(toBill.outstanding))} outstanding`,
        );

      // Subledger reallocation ONLY — zero new cash/bank GL entry!
      const rem = fromAlloc - amt;
      await tx.query(
        `DELETE FROM payables_allocations WHERE source_type = 'payment' AND source_id = $1 AND bill_id = $2`,
        [paymentId, input.fromBillId],
      );
      if (rem > 0n) {
        await tx.query(
          `INSERT INTO payables_allocations (id, tenant_id, bill_id, contact_id, source_type, source_id, amount, created_by)
           VALUES ($1,$2,$3,$4,'payment',$5,$6,$7)`,
          [
            randomUUID(),
            a.tenantId,
            input.fromBillId,
            p.contact_id,
            paymentId,
            rem.toString(),
            a.userId,
          ],
        );
      }
      await tx.query(
        `INSERT INTO payables_allocations (id, tenant_id, bill_id, contact_id, source_type, source_id, amount, created_by)
         VALUES ($1,$2,$3,$4,'payment',$5,$6,$7)`,
        [
          randomUUID(),
          a.tenantId,
          input.toBillId,
          p.contact_id,
          paymentId,
          amt.toString(),
          a.userId,
        ],
      );

      await this.audit.record(tx, {
        module: 'accounting',
        action: 'supplier_payment_reallocated',
        category: 'financial',
        entityType: 'supplier_payment',
        entityId: paymentId,
        summary: `Reallocated ${formatNaira(amt)} on ${p.number} from bill ${input.fromBillId} to ${input.toBillId}`,
      });

      return {
        paymentId,
        fromBillId: input.fromBillId,
        toBillId: input.toBillId,
        amount: amt.toString(),
      };
    });
  }

  // ------------------------------------------------------------------ Supplier Remittance Advice PDF (§5)

  async remittanceAdvicePdf(
    tenantId: string,
    paymentId: string,
  ): Promise<{ filename: string; buffer: Buffer }> {
    const data = await this.db.forTenant(tenantId, async (tx) => {
      const tenant = (await tx.query(`SELECT name FROM tenants WHERE id = $1`, [tenantId])).rows[0];
      const p = (
        await tx.query(
          `SELECT p.*, p.payment_date::text AS pd, c.name AS supplier_name, c.email AS supplier_email
             FROM supplier_payments p
             JOIN contacts c ON c.id = p.contact_id AND c.tenant_id = p.tenant_id
            WHERE p.id = $1`,
          [paymentId],
        )
      ).rows[0];
      if (!p) throw fail('PAYMENT_NOT_FOUND', 404, 'Supplier payment not found');
      const allocs = (
        await tx.query(
          `SELECT b.number, b.supplier_ref, b.bill_date::text AS bd, SUM(a.amount)::text AS amount
             FROM payables_allocations a
             JOIN bills b ON b.id = a.bill_id AND b.tenant_id = a.tenant_id
            WHERE a.source_type = 'payment' AND a.source_id = $1
            GROUP BY b.id
            ORDER BY b.bill_date ASC`,
          [paymentId],
        )
      ).rows;
      return { companyName: (tenant?.name as string) ?? 'Barakah Suite', p, allocs };
    });

    const buf = await new Promise<Buffer>((resolve, reject) => {
      const doc = new PDFDocument({ size: 'A4', margin: 48 });
      const chunks: Buffer[] = [];
      doc.on('data', (c: Buffer) => chunks.push(c));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      doc.fontSize(16).text(data.companyName);
      doc.fontSize(12).text(`Supplier Remittance Advice · ${data.p.number ?? paymentId}`);
      doc.moveDown(0.5);
      doc.fontSize(10).text(`Supplier: ${data.p.supplier_name}`);
      if (data.p.supplier_email) doc.text(`Email: ${data.p.supplier_email}`);
      doc.text(`Payment Date: ${data.p.pd}   |   Method: ${data.p.method}`);
      if (data.p.reference) doc.text(`Reference: ${data.p.reference}`);
      doc.text(`Amount Paid: ${formatNaira(BigInt(data.p.amount))}`);
      if (BigInt(data.p.wht_total ?? 0) > 0n) {
        doc.text(`Withholding Tax Deducted: ${formatNaira(BigInt(data.p.wht_total))}`);
      }
      doc.moveDown(1);
      doc.fontSize(11).text('Allocated Bills:');
      doc.moveDown(0.3);
      if (data.allocs.length === 0) {
        doc.fontSize(10).text('Held as supplier advance / unallocated payment.');
      } else {
        for (const a of data.allocs) {
          doc
            .fontSize(10)
            .text(
              `• ${a.number ?? a.supplier_ref ?? 'Bill'} (${a.bd}) — ${formatNaira(BigInt(a.amount))}`,
            );
        }
      }
      doc.end();
    });

    return { filename: `remittance-${data.p.number ?? paymentId}.pdf`, buffer: buf };
  }
}
