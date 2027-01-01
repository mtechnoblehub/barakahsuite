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
  type Settlement,
  settleForeign,
} from './fx.js';
import { PaymentMethodsService } from './payment-methods.service.js';
import { WebhookQueue } from '../developer/webhook-queue.js';
import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Optional, type OnModuleInit } from '@nestjs/common';
import { FreeTierQuotaService } from '../billing/free-tier-quota.service.js';
import type { z } from 'zod';
import type {
  allocationsSchema,
  moveAllocationSchema,
  creditNoteSchema,
  debitNoteSchema,
  invoiceSchema,
  receiptSchema,
  SettlementChannel,
} from '@barakah/contracts';
import { toMilli } from '@barakah/contracts';
import { AuditService } from '../audit/audit.service.js';
import { Clock } from '../common/clock.js';
import { DomainError } from '../common/domain-error.js';
import { currentContext } from '../common/request-context.js';
import { PostingEngine } from '../core/ledger/posting.engine.js';
import { DbService, type Tx } from '../db/db.service.js';
import { WorkflowService } from '../workflow/workflow.service.js';
import { receivableBalance } from './contacts.service.js';
import { creditUsed, refundedSql, releaseHeld, setHeld } from './credits.js';
import { SETTLEMENT_KEYS } from './settlements.service.js';
import { StockService } from './stock.service.js';
import {
  bankCodeFor,
  ensureMapped,
  ensureVatWithheld,
  ensureWhtReceivable,
  lagosDate,
  likePattern,
} from './shared.js';
import {
  autoAllocate,
  creditNoteLines,
  DEFAULT_VAT_BP,
  documentTotals,
  invoiceLines,
  invoiceStatus,
  type LineAmounts,
  lineAmounts,
  type Method,
  receiptLines,
} from './sales.logic.js';

const fail = (code: string, status: number, msg: string) => new DomainError(code, status, msg);

import { retryOnKeyRace } from '../common/idempotency.js';
import { formatNaira } from '../notifications/format.js';

export { retryOnKeyRace };

export interface Actor {
  userId: string;
  tenantId: string;
}

export type MoneyActor = { tenantId: string; userId: string | null };

export { lagosDate };

export { toMilli };

type LineIn = z.infer<typeof invoiceSchema>['lines'][number];
/** The total in the document's own currency. */
function ownTotal(own: LineIn[] | null, vatWithheld: boolean): string | null {
  if (!own) return null;
  const t = documentTotals(buildLines(own));
  return (t.total - (vatWithheld ? t.vat : 0n)).toString();
}
/** An invoice as its customer sees it: in its own currency. The books, and every other screen, use naira. */
export function asCustomerSees<
  I extends {
    foreign: { total: string; outstanding: string } | null;
    vatWithheld: boolean;
    settled: string;
    outstanding: string;
    totals: {
      gross: string;
      discount: string;
      net: string;
      vat: string;
      wht: string;
      total: string;
    };
    lines: Array<{
      quantityMilli: string;
      unitPrice: string;
      foreignUnitPrice: string | null;
      discountBp: number;
      taxRateBp: number;
      whtRateBp: number;
      net: string;
      vat: string;
      wht: string;
      total: string;
    }>;
  },
>(inv: I): I {
  if (!inv.foreign) return inv;
  const own = inv.lines.map((l) => {
    const unitPrice = l.foreignUnitPrice ?? l.unitPrice;
    const a = lineAmounts({
      quantityMilli: BigInt(l.quantityMilli),
      unitPrice: BigInt(unitPrice),
      discountBp: l.discountBp,
      taxRateBp: l.taxRateBp,
      whtRateBp: l.whtRateBp,
    });
    return { l, unitPrice, a };
  });
  const t = documentTotals(own.map((x) => x.a));
  const total = BigInt(inv.foreign.total);
  return {
    ...inv,
    lines: own.map(({ l, unitPrice, a }) => ({
      ...l,
      unitPrice,
      net: a.net.toString(),
      vat: a.vat.toString(),
      wht: (a.wht ?? 0n).toString(),
      total: a.total.toString(),
    })),
    totals: {
      gross: t.gross.toString(),
      discount: t.discount.toString(),
      net: t.net.toString(),
      vat: t.vat.toString(),
      wht: (t.wht ?? 0n).toString(),
      ...(inv.vatWithheld && t.vat > 0n ? { vatWithheld: t.vat.toString() } : {}),
      total: total.toString(),
    },
    settled: (BigInt(inv.settled) > 0n ? total - BigInt(inv.foreign.outstanding) : 0n).toString(),
    outstanding: inv.foreign.outstanding,
  };
}
function buildLines(lines: LineIn[]) {
  return lines.map((l, i) => {
    const input = {
      quantityMilli: toMilli(l.quantity),
      unitPrice: BigInt(l.unitPrice),
      discountBp: l.discountBp ?? 0,
      taxRateBp: l.taxRateBp ?? DEFAULT_VAT_BP,
      whtRateBp: l.whtRateBp ?? 0,
    };
    let a: LineAmounts;
    try {
      a = lineAmounts(input);
    } catch (e) {
      throw new DomainError('INVALID_LINE', 422, `Line ${i + 1}: ${(e as Error).message}`, [
        { path: `lines.${i}`, message: (e as Error).message, code: 'INVALID_LINE' },
      ]);
    }
    return {
      lineNo: i + 1,
      description: l.description,
      itemId: l.itemId,
      revenueAccountId: l.revenueAccountId,
      ...input,
      ...a,
    };
  });
}

const OUTSTANDING = `i.total - COALESCE((SELECT SUM(a.amount) FROM allocations a WHERE a.tenant_id = i.tenant_id AND a.invoice_id = i.id), 0)`;

const STATUS_SQL = `CASE WHEN i.status = 'cancelled' THEN 'cancelled' WHEN i.status = 'draft' THEN 'draft'
  WHEN ${OUTSTANDING} <= 0 THEN 'paid' WHEN ${OUTSTANDING} < i.total THEN 'partially_paid'
  WHEN i.due_date < $TODAY::date THEN 'overdue' ELSE 'submitted' END`;

@Injectable()
export class SalesService implements OnModuleInit {
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(PostingEngine) private readonly posting: PostingEngine,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(Clock) private readonly clock: Clock,
    @Inject(WorkflowService) private readonly wf: WorkflowService,
    @Inject(StockService) private readonly stock: StockService,
    @Inject(WebhookQueue) private readonly webhooks: WebhookQueue,
    @Inject(PaymentMethodsService) private readonly methods: PaymentMethodsService,
    @Inject(EntitlementsService) private readonly entitlements: EntitlementsService,
    @Optional() @Inject(FreeTierQuotaService) private readonly freeQuota?: FreeTierQuotaService,
  ) {}

  onModuleInit() {
    this.wf.registerApprovedHook('sales_invoice', async (tx, d) => {
      await this.issueIn(tx, { tenantId: d.tenantId, userId: d.actorId ?? '' }, d.docId);
    });
  }

  private today = () => lagosDate(this.clock.now());

  // ----------------------------------------------------------------- helpers

  private async nextNumber(
    tx: Tx,
    tenantId: string,
    docType: string,
    defaultPrefix: string,

    scope = '',
  ): Promise<string> {
    await tx.query(
      `INSERT INTO document_sequences (tenant_id, doc_type, scope, prefix) VALUES ($1,$2,$4,$3) ON CONFLICT DO NOTHING`,
      [tenantId, docType, defaultPrefix, scope],
    );
    const r = await tx.query(
      `UPDATE document_sequences SET next_value = next_value + 1 WHERE tenant_id=$1 AND doc_type=$2 AND scope=$3 RETURNING prefix, next_value - 1 AS n`,
      [tenantId, docType, scope],
    );
    return `${r.rows[0].prefix}${String(r.rows[0].n).padStart(5, '0')}`;
  }

  private async lockContact(tx: Tx, contactId: string, need: 'customer' | 'any' = 'customer') {
    const c = (await tx.query(`SELECT * FROM contacts WHERE id=$1 FOR UPDATE`, [contactId]))
      .rows[0];
    if (!c) throw fail('CONTACT_NOT_FOUND', 404, 'Contact not found');
    if (need === 'customer' && !c.is_customer)
      throw fail('NOT_A_CUSTOMER', 422, 'This contact is not a customer');
    return c;
  }

  private async branch(tx: Tx, branchId?: string): Promise<string | null> {
    const ctx = currentContext();
    if (branchId) {
      const ok = (await tx.query(`SELECT 1 FROM branches WHERE id=$1 AND is_active`, [branchId]))
        .rowCount;
      if (!ok) throw fail('BRANCH_NOT_FOUND', 422, 'Branch not found');
    }
    const id =
      branchId ??
      (ctx && ctx.branchScope !== 'all' && ctx.branchScope.length > 0
        ? ctx.branchScope[0]
        : ((await tx.query(`SELECT id FROM branches WHERE is_default`)).rows[0]?.id ?? null));
    if (id && ctx && ctx.branchScope !== 'all' && !ctx.branchScope.includes(id))
      throw fail('BRANCH_FORBIDDEN', 403, 'You do not work in that branch');
    return id;
  }

  /** The branch asked for; with only a warehouse chosen, the branch that keeps it. */
  private async saleBranch(
    tx: Tx,
    i: { branchId?: string; warehouseId?: string | null },
    before?: string | null,
  ): Promise<string | null> {
    const kept =
      !i.branchId && i.warehouseId ? await this.stock.warehouseBranch(tx, i.warehouseId) : null;
    return this.branch(tx, i.branchId ?? kept ?? before ?? undefined);
  }

  private async checkSaleDetails(
    tx: Tx,
    contactId: string,
    i: { salesPersonId?: string | null; locationId?: string | null },
  ) {
    if (i.salesPersonId) {
      const ok = await tx.query(
        `SELECT 1 FROM tenant_users WHERE user_id=$1 AND status='active' AND deactivated_at IS NULL`,
        [i.salesPersonId],
      );
      if (!ok.rowCount)
        throw fail('SALES_PERSON_NOT_FOUND', 422, 'That sales person is not on your team');
    }
    if (i.locationId) {
      const ok = await tx.query(
        `SELECT 1 FROM contact_locations WHERE id=$1 AND contact_id=$2 AND is_active`,
        [i.locationId, contactId],
      );
      if (!ok.rowCount)
        throw fail('LOCATION_NOT_FOUND', 422, 'That location does not belong to this customer');
    }
  }

  private async settledOf(tx: Tx, invoiceId: string): Promise<bigint> {
    return BigInt(
      (
        await tx.query(`SELECT COALESCE(SUM(amount),0) AS s FROM allocations WHERE invoice_id=$1`, [
          invoiceId,
        ])
      ).rows[0].s,
    );
  }

  private async allocate(
    tx: Tx,
    a: MoneyActor,
    contactId: string,
    sourceType: 'receipt' | 'credit_note',
    sourceId: string,
    parts: Array<{ invoiceId: string; amount: bigint }>,
    entryId: string | null = null,
  ) {
    const settled: string[] = [];
    for (const p of [...parts].sort((x, y) => (x.invoiceId < y.invoiceId ? -1 : 1))) {
      const inv = (
        await tx.query(
          `SELECT id, total, status, contact_id, number FROM sales_invoices WHERE id=$1 FOR UPDATE`,
          [p.invoiceId],
        )
      ).rows[0];
      if (!inv || inv.contact_id !== contactId)
        throw fail('INVOICE_NOT_FOUND', 404, 'Invoice not found for this customer');
      if (inv.status !== 'issued')
        throw fail(
          'INVOICE_NOT_PAYABLE',
          409,
          `${inv.number ?? 'This invoice'} is not open for payment`,
        );
      const outstanding = BigInt(inv.total) - (await this.settledOf(tx, inv.id));
      if (p.amount <= 0n) throw fail('INVALID_AMOUNT', 422, 'Amounts must be above zero');
      if (p.amount > outstanding)
        throw fail(
          'OVER_ALLOCATION',
          409,
          `${inv.number} has only ${formatNaira(outstanding)} outstanding`,
        );
      await tx.query(
        `INSERT INTO allocations (id, tenant_id, invoice_id, contact_id, source_type, source_id, amount, created_by, entry_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          randomUUID(),
          a.tenantId,
          inv.id,
          contactId,
          sourceType,
          sourceId,
          p.amount.toString(),
          a.userId,
          entryId,
        ],
      );
      if (p.amount === outstanding) settled.push(inv.id);
    }
    // FEAT-05: tell the business's systems about each invoice this paid in full
    for (const id of settled)
      await this.webhooks.queue(tx, 'invoice.paid', { invoice: await this.getIn(tx, id) });
  }

  // ---------------------------------------------------------------- invoices

  private async dueDate(c: { payment_terms_days: number }, issue: string, due?: string) {
    const d =
      due ??
      new Date(Date.parse(issue) + c.payment_terms_days * 86_400_000).toISOString().slice(0, 10);
    if (d < issue)
      throw fail('INVALID_DUE_DATE', 422, 'The due date cannot be before the issue date');
    return d;
  }

  async createDraft(a: Actor, i: z.infer<typeof invoiceSchema>) {
    return this.db.forTenant(a.tenantId, (tx) => this.createDraftIn(tx, a, i));
  }

  async createDraftIn(
    tx: Tx,
    a: Actor,
    i: z.infer<typeof invoiceSchema>,
    opts: { skipApproval?: boolean } = {},
  ) {
    await this.freeQuota?.assertWithinDocumentLimit(tx, a.tenantId);
    const c = await this.lockContact(tx, i.contactId);
    if (!c.is_active) throw fail('CONTACT_INACTIVE', 422, 'This customer is inactive');
    const doc = await documentCurrency(tx, this.entitlements, i, i.issueDate);
    const lines = buildLines(doc.lines);
    await this.checkRevenueAccounts(tx, lines);
    const t = documentTotals(lines);
    const vatWithheld = Boolean(i.vatWithheld);
    const vatWithheldTotal = vatWithheld ? t.vat : 0n;
    const finalTotal = t.total - vatWithheldTotal;
    if (finalTotal <= 0n) throw fail('ZERO_INVOICE', 422, 'An invoice must be for more than zero');
    const due = await this.dueDate(c, i.issueDate, i.dueDate);
    const branchId = await this.saleBranch(tx, i);
    const warehouseId = i.warehouseId
      ? await this.stock.warehouseFor(tx, a.tenantId, branchId, i.warehouseId)
      : null;
    await this.checkSaleDetails(tx, i.contactId, i);
    const id = randomUUID();
    await tx.query(
      `INSERT INTO sales_invoices (id, tenant_id, contact_id, branch_id, project_id, issue_date, due_date, gross_total, discount_total, net_total, vat_total, wht_total, vat_withheld, vat_withheld_total, total, notes, created_by, sales_person_id, location_id, currency, exchange_rate, foreign_total, warehouse_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23)`,
      [
        id,
        a.tenantId,
        i.contactId,
        branchId,
        i.projectId ?? null,
        i.issueDate,
        due,
        t.gross.toString(),
        t.discount.toString(),
        t.net.toString(),
        t.vat.toString(),
        (t.wht ?? 0n).toString(),
        vatWithheld,
        vatWithheldTotal.toString(),
        finalTotal.toString(),
        i.notes ?? null,
        a.userId,
        i.salesPersonId ?? null,
        i.locationId ?? null,
        doc.currency,
        doc.rate,
        ownTotal(doc.own, vatWithheld),
        warehouseId,
      ],
    );
    await this.writeLines(tx, a.tenantId, id, lines, doc.own);
    // When the company has approval on, the invoice is tracked from the start: draft, then submitted, then approved and issued.
    if (!opts.skipApproval && (await this.wf.isEnabled(tx, 'sales_invoice'))) {
      const w = await this.wf.create(tx, a, {
        docType: 'sales_invoice',
        docId: id,
        title: `Invoice for ${c.name}`,
        amount: t.total,
        currency: 'NGN',
        branchId,
      });
      await tx.query(`UPDATE sales_invoices SET workflow_id=$2 WHERE id=$1`, [id, w.id]);
    }
    await this.audit.record(tx, {
      module: 'accounting',
      action: 'invoice_drafted',
      category: 'financial',
      entityType: 'sales_invoice',
      entityId: id,
      summary: `Draft invoice for ${c.name}`,
      changes: { total: { from: null, to: t.total.toString() } },
    });
    return this.getIn(tx, id);
  }

  /** An extra charge on top of an invoice already sent. It is billed, approved, paid and aged as an invoice is. */
  async createDebitNote(a: Actor, i: z.infer<typeof debitNoteSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const on = (
        await tx.query(
          `SELECT contact_id, status, branch_id, project_id, vat_withheld, issue_date::text AS d FROM sales_invoices WHERE id=$1`,
          [i.invoiceId],
        )
      ).rows[0];
      if (!on) throw fail('INVOICE_NOT_FOUND', 404, 'Invoice not found');
      if (on.status !== 'issued')
        throw fail('INVOICE_NOT_ISSUED', 409, 'Only an issued invoice can have a debit note');
      if (i.issueDate < on.d) throw fail('DATE_TOO_EARLY', 422, 'The date is before the invoice');
      const draft = await this.createDraftIn(tx, a, {
        contactId: on.contact_id,
        issueDate: i.issueDate,
        ...(i.dueDate ? { dueDate: i.dueDate } : {}),
        ...(on.branch_id ? { branchId: on.branch_id } : {}),
        projectId: on.project_id,
        vatWithheld: on.vat_withheld,
        lines: i.lines,
      });
      await tx.query(
        `UPDATE sales_invoices SET kind='debit_note', related_invoice_id=$2, kind_reason=$3 WHERE id=$1`,
        [draft.id, i.invoiceId, i.reason],
      );
      return this.getIn(tx, draft.id);
    });
  }

  private async checkRevenueAccounts(tx: Tx, lines: ReturnType<typeof buildLines>) {
    const ids = [...new Set(lines.map((l) => l.revenueAccountId).filter((x): x is string => !!x))];
    if (!ids.length) return;
    const ok = new Set(
      (
        await tx.query(
          `SELECT id FROM accounts WHERE id = ANY($1::uuid[]) AND type = 'income' AND is_active AND NOT COALESCE((flags->>'header')::boolean, false)`,
          [ids],
        )
      ).rows.map((r) => r.id as string),
    );
    for (const l of lines)
      if (l.revenueAccountId && !ok.has(l.revenueAccountId))
        throw fail(
          'INVALID_REVENUE_ACCOUNT',
          422,
          `Line ${l.lineNo}: choose an active income account that can be posted to`,
        );
  }

  private async revenueSplit(tx: Tx, invoiceId: string) {
    const r = await tx.query(
      `SELECT a.code, SUM(l.net) AS net FROM sales_invoice_lines l LEFT JOIN accounts a ON a.id = l.revenue_account_id AND a.tenant_id = l.tenant_id
        WHERE l.invoice_id=$1 GROUP BY a.code ORDER BY a.code NULLS FIRST`,
      [invoiceId],
    );
    return r.rows.map((x) => ({
      accountCode: (x.code as string | null) ?? undefined,
      net: BigInt(x.net),
    }));
  }

  private async writeLines(
    tx: Tx,
    tenantId: string,
    invoiceId: string,
    lines: ReturnType<typeof buildLines>,
    own: LineIn[] | null = null,
  ) {
    for (const l of lines) {
      await tx.query(
        `INSERT INTO sales_invoice_lines (id, tenant_id, invoice_id, line_no, description, quantity_milli, unit_price, discount_bp, tax_rate_bp, wht_rate_bp, gross, discount, net, vat, wht_amount, total, item_id, unit_cost, revenue_account_id, fx_unit_price)
         SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16, it.id, it.cost_price, $18::uuid, $19::bigint
           FROM (SELECT 1) x LEFT JOIN items it ON it.tenant_id = $2
            AND (($17::uuid IS NOT NULL AND it.id = $17::uuid) OR ($17::uuid IS NULL AND it.is_active AND lower(btrim(it.name)) = lower(btrim($5::text))))`,
        [
          randomUUID(),
          tenantId,
          invoiceId,
          l.lineNo,
          l.description,
          l.quantityMilli.toString(),
          l.unitPrice.toString(),
          l.discountBp,
          l.taxRateBp,
          l.whtRateBp,
          l.gross.toString(),
          l.discount.toString(),
          l.net.toString(),
          l.vat.toString(),
          (l.wht ?? 0n).toString(),
          l.total.toString(),
          l.itemId ?? null,
          l.revenueAccountId ?? null,
          own?.[l.lineNo - 1]?.unitPrice ?? null,
        ],
      );
    }
  }

  async updateDraft(a: Actor, id: string, i: z.infer<typeof invoiceSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const cur = (await tx.query(`SELECT * FROM sales_invoices WHERE id=$1 FOR UPDATE`, [id]))
        .rows[0];
      if (!cur) throw fail('INVOICE_NOT_FOUND', 404, 'Invoice not found');
      if (cur.status !== 'draft')
        throw fail(
          'NOT_A_DRAFT',
          409,
          'Only a draft can be edited. Issue a credit note to correct an issued invoice',
        );
      if (cur.workflow_id) await this.wf.assertWithAuthor(tx, cur.workflow_id, 'invoice', 'edited');
      const c = await this.lockContact(tx, i.contactId);
      const doc = await documentCurrency(tx, this.entitlements, i, i.issueDate);
      const lines = buildLines(doc.lines);
      await this.checkRevenueAccounts(tx, lines);
      const t = documentTotals(lines);
      if (t.total <= 0n) throw fail('ZERO_INVOICE', 422, 'An invoice must be for more than zero');
      const due = await this.dueDate(c, i.issueDate, i.dueDate);
      const branchId = await this.saleBranch(tx, i, cur.branch_id);
      // a warehouse kept from before must still be one this branch sells from
      const kept = branchId === cur.branch_id ? (cur.warehouse_id as string | null) : null;
      const picked = i.warehouseId !== undefined ? i.warehouseId : kept;
      const warehouseId = picked
        ? await this.stock.warehouseFor(tx, a.tenantId, branchId, picked)
        : null;
      // the customer may have changed: a location kept from before must still be theirs
      const next = {
        salesPersonId: i.salesPersonId !== undefined ? i.salesPersonId : cur.sales_person_id,
        locationId:
          i.locationId !== undefined
            ? i.locationId
            : i.contactId === cur.contact_id
              ? cur.location_id
              : null,
        projectId: i.projectId !== undefined ? i.projectId : cur.project_id,
      };
      await this.checkSaleDetails(tx, i.contactId, next);
      await tx.query(`DELETE FROM sales_invoice_lines WHERE invoice_id=$1`, [id]);
      await this.writeLines(tx, a.tenantId, id, lines, doc.own);
      const vatWithheld = Boolean(i.vatWithheld);
      const vatWithheldTotal = vatWithheld ? t.vat : 0n;
      const finalTotal = t.total - vatWithheldTotal;
      if (finalTotal <= 0n)
        throw fail('ZERO_INVOICE', 422, 'An invoice must be for more than zero');
      await tx.query(
        `UPDATE sales_invoices SET contact_id=$2, branch_id=$3, issue_date=$4, due_date=$5, gross_total=$6, discount_total=$7, net_total=$8, vat_total=$9, wht_total=$10, vat_withheld=$11, vat_withheld_total=$12, total=$13, notes=$14, version=version+1, updated_at=$15,
                sales_person_id=$16, location_id=$17, project_id=$18, currency=$19, exchange_rate=$20, foreign_total=$21, warehouse_id=$22 WHERE id=$1`,
        [
          id,
          i.contactId,
          branchId,
          i.issueDate,
          due,
          t.gross.toString(),
          t.discount.toString(),
          t.net.toString(),
          t.vat.toString(),
          (t.wht ?? 0n).toString(),
          vatWithheld,
          vatWithheldTotal.toString(),
          finalTotal.toString(),
          i.notes ?? null,
          this.clock.now().toISOString(),
          next.salesPersonId ?? null,
          next.locationId ?? null,
          next.projectId ?? null,
          doc.currency,
          doc.rate,
          ownTotal(doc.own, vatWithheld),
          warehouseId,
        ],
      );
      if (cur.workflow_id)
        await tx.query(`UPDATE workflow_instances SET title=$2, amount=$3 WHERE id=$1`, [
          cur.workflow_id,
          `Invoice for ${c.name}`,
          t.total.toString(),
        ]);
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'invoice_edited',
        category: 'financial',
        entityType: 'sales_invoice',
        entityId: id,
        summary: 'Draft invoice edited',
        changes: { total: { from: String(cur.total), to: t.total.toString() } },
      });
      return this.getIn(tx, id);
    });
  }

  async deleteDraft(a: Actor, id: string) {
    await this.db.forTenant(a.tenantId, async (tx) => {
      const cur = (
        await tx.query(`SELECT status, workflow_id FROM sales_invoices WHERE id=$1 FOR UPDATE`, [
          id,
        ])
      ).rows[0];
      if (!cur) throw fail('INVOICE_NOT_FOUND', 404, 'Invoice not found');
      if (cur.status !== 'draft')
        throw fail(
          'NOT_A_DRAFT',
          409,
          'Only a draft can be deleted. Cancel an issued invoice instead',
        );
      if (cur.workflow_id) {
        await this.wf.assertWithAuthor(tx, cur.workflow_id, 'invoice', 'deleted', [
          'draft',
          'changes_requested',
          'rejected',
          'cancelled',
        ]);
        // The request goes with it: nobody should be asked to approve a document that no longer exists.
        const open = (
          await tx.query(`SELECT state FROM workflow_instances WHERE id=$1`, [cur.workflow_id])
        ).rows[0];
        if (open && open.state !== 'cancelled')
          await this.wf.transitionSystem(
            tx,
            a.tenantId,
            cur.workflow_id,
            'cancel',
            'Draft deleted',
          );
      }
      await tx.query(`DELETE FROM sales_invoices WHERE id=$1`, [id]);
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'invoice_draft_deleted',
        category: 'financial',
        entityType: 'sales_invoice',
        entityId: id,
        summary: 'Draft invoice deleted',
      });
    });
  }

  async issue(a: Actor, id: string) {
    return this.db.forTenant(a.tenantId, (tx) => this.issueIn(tx, a, id));
  }

  async issueIn(tx: Tx, a: Actor, id: string, opts: { skipCreditLimit?: boolean } = {}) {
    const pre = (await tx.query(`SELECT contact_id FROM sales_invoices WHERE id=$1`, [id])).rows[0];
    if (!pre) throw fail('INVOICE_NOT_FOUND', 404, 'Invoice not found');
    const c = await this.lockContact(tx, pre.contact_id);
    const inv = (
      await tx.query(
        `SELECT *, issue_date::text AS issue_d FROM sales_invoices WHERE id=$1 FOR UPDATE`,
        [id],
      )
    ).rows[0];
    if (inv.status !== 'draft') throw fail('ALREADY_ISSUED', 409, 'This invoice is already issued');
    if (inv.workflow_id) {
      // An invoice that goes through approval is issued by its approval, never by hand while it is still unapproved.
      const w = (
        await tx.query(`SELECT state FROM workflow_instances WHERE id=$1 FOR UPDATE`, [
          inv.workflow_id,
        ])
      ).rows[0];
      if (w?.state !== 'approved')
        throw fail(
          'APPROVAL_REQUIRED',
          409,
          w?.state === 'pending_approval'
            ? 'This invoice is waiting for approval. It is issued as soon as it is approved'
            : 'This invoice must be submitted for approval and approved before it is issued',
        );
    }
    const t = {
      gross: BigInt(inv.gross_total),
      discount: BigInt(inv.discount_total),
      net: BigInt(inv.net_total),
      vat: BigInt(inv.vat_total),
      wht: BigInt(inv.wht_total ?? 0),
      vatWithheld: BigInt(inv.vat_withheld_total ?? 0),
      total: BigInt(inv.total),
    };
    if (t.wht > 0n) await ensureWhtReceivable(tx, a.tenantId);
    if (t.vatWithheld > 0n) await ensureVatWithheld(tx, a.tenantId);
    if (c.credit_limit !== null && !opts.skipCreditLimit) {
      const owed = await receivableBalance(tx, c.id);
      if (owed + t.total > BigInt(c.credit_limit))
        throw fail(
          'CREDIT_LIMIT_EXCEEDED',
          409,
          `${c.name} would owe more than the credit limit of ${formatNaira(c.credit_limit)}`,
        );
    }
    const trackedCogs = await this.stock.forInvoice(tx, a.tenantId, a.userId, id, inv.issue_d, {
      branchId: inv.branch_id ?? null,
      warehouseId: inv.warehouse_id ?? null,
    });
    const own = inv.branch_id
      ? ((await tx.query(`SELECT invoice_prefix FROM branches WHERE id=$1`, [inv.branch_id]))
          .rows[0]?.invoice_prefix as string | null | undefined)
      : null;
    const debitNote = inv.kind === 'debit_note';
    const number = debitNote
      ? await this.nextNumber(tx, a.tenantId, 'debit_note', 'DN-')
      : own
        ? await this.nextNumber(tx, a.tenantId, 'sales_invoice', `${own}-`, `prefix:${own}`)
        : await this.nextNumber(tx, a.tenantId, 'sales_invoice', 'INV-');
    // Any non-tracked items that still carry a static cost_price add their line cost alongside weighted-average stock COGS.
    const untrackedCost = BigInt(
      (
        await tx.query(
          `SELECT COALESCE(SUM(ROUND(l.unit_cost::numeric * l.quantity_milli / 1000)), 0) AS c
             FROM sales_invoice_lines l
             LEFT JOIN items i ON i.id = l.item_id
            WHERE l.invoice_id=$1 AND l.unit_cost IS NOT NULL AND NOT COALESCE(i.track_stock, false)`,
          [id],
        )
      ).rows[0].c,
    );
    const cost = trackedCogs + untrackedCost;
    const entry = await this.posting.post(tx, a.tenantId, {
      entryDate: inv.issue_d,
      sourceType: 'sales_invoice',
      sourceId: id,
      branchId: inv.branch_id ?? undefined,
      currency: 'NGN',
      memo: `${debitNote ? 'Debit note' : 'Invoice'} ${number} to ${c.name}`,
      postedBy: a.userId,
      lines: invoiceLines(
        t,
        c.id,
        inv.branch_id ?? undefined,
        cost,
        await this.revenueSplit(tx, id),
      ).map((l) =>
        l.accountKey === 'AR_CONTROL' && inv.foreign_total !== null
          ? {
              ...l,
              fx: {
                currency: inv.currency as string,
                amount: BigInt(inv.foreign_total),
                rate: String(inv.exchange_rate),
              },
            }
          : l,
      ),
    });
    await tx.query(
      `UPDATE sales_invoices SET status='issued', number=$2, entry_id=$3, issued_at=$4, issued_by=$5, version=version+1, updated_at=$4 WHERE id=$1`,
      [id, number, entry.id, this.clock.now().toISOString(), a.userId],
    );
    if (inv.workflow_id) await this.wf.transitionSystem(tx, a.tenantId, inv.workflow_id, 'issue');
    await this.audit.record(tx, {
      module: 'accounting',
      action: 'invoice_issued',
      category: 'financial',
      entityType: 'sales_invoice',
      entityId: id,
      summary: `${debitNote ? 'Debit note' : 'Invoice'} ${number} issued to ${c.name}`,
      changes: {
        total: { from: null, to: t.total.toString() },
        number: { from: null, to: number },
      },
    });
    const issued = await this.getIn(tx, id);
    await this.webhooks.queue(tx, 'invoice.issued', { invoice: issued });
    return issued;
  }

  async cancel(a: Actor, id: string, reason: string) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const pre = (await tx.query(`SELECT contact_id FROM sales_invoices WHERE id=$1`, [id]))
        .rows[0];
      if (!pre) throw fail('INVOICE_NOT_FOUND', 404, 'Invoice not found');
      await this.lockContact(tx, pre.contact_id, 'any');
      const inv = (await tx.query(`SELECT * FROM sales_invoices WHERE id=$1 FOR UPDATE`, [id]))
        .rows[0];
      if (inv.status === 'cancelled')
        throw fail('ALREADY_CANCELLED', 409, 'This invoice is already cancelled');
      if (inv.status !== 'issued')
        throw fail('NOT_ISSUED', 409, 'A draft is deleted, not cancelled');
      if ((await this.settledOf(tx, id)) > 0n)
        throw fail(
          'HAS_PAYMENTS',
          409,
          'A payment or credit has been applied to this invoice. Issue a credit note instead',
        );
      if (
        (await tx.query(`SELECT 1 FROM credit_notes WHERE invoice_id=$1 AND status='issued'`, [id]))
          .rowCount
      )
        throw fail('HAS_CREDIT_NOTES', 409, 'A credit note has been issued against this invoice');
      await this.posting.reverse(tx, a.tenantId, inv.entry_id, {
        entryDate: this.today(),
        memo: `Cancellation of ${inv.number}: ${reason}`,
        postedBy: a.userId,
      });
      await tx.query(
        `UPDATE sales_invoices SET status='cancelled', cancelled_at=$2, cancel_reason=$3, version=version+1, updated_at=$2 WHERE id=$1`,
        [id, this.clock.now().toISOString(), reason],
      );
      await this.stock.reverseDocument(tx, a.tenantId, a.userId, 'sales_invoice', id, this.today());
      if (inv.workflow_id)
        await this.wf.transitionSystem(tx, a.tenantId, inv.workflow_id, 'void', reason);
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'invoice_cancelled',
        category: 'financial',
        entityType: 'sales_invoice',
        entityId: id,
        summary: `Invoice ${inv.number} cancelled: ${reason}`,
      });
      return this.getIn(tx, id);
    });
  }

  private async getIn(tx: Tx, id: string) {
    const i = (
      await tx.query(
        `SELECT i.*, i.issue_date::text AS issue_d, i.due_date::text AS due_d, c.name AS contact_name,
                c.phone AS contact_phone, c.email AS contact_email,
                w.state AS wf_state, w.approvals AS wf_approvals, w.required_approvals AS wf_required,
                sp.name AS sales_person_name, loc.label AS location_label, loc.address AS location_address,
                loc.phone AS location_phone, loc.contact_person AS location_person,
                b.code AS branch_code, b.name AS branch_name, wh.name AS warehouse_name, rel.number AS related_number, p.code AS project_code, p.name AS project_name
           FROM sales_invoices i JOIN contacts c ON c.id = i.contact_id AND c.tenant_id = i.tenant_id
           LEFT JOIN workflow_instances w ON w.id = i.workflow_id AND w.tenant_id = i.tenant_id
           LEFT JOIN users sp ON sp.id = i.sales_person_id
           LEFT JOIN contact_locations loc ON loc.id = i.location_id
           LEFT JOIN branches b ON b.id = i.branch_id
           LEFT JOIN warehouses wh ON wh.id = i.warehouse_id
           LEFT JOIN sales_invoices rel ON rel.id = i.related_invoice_id
           LEFT JOIN projects p ON p.id = i.project_id
          WHERE i.id=$1`,
        [id],
      )
    ).rows[0];
    if (!i) throw fail('INVOICE_NOT_FOUND', 404, 'Invoice not found');
    const lines = (
      await tx.query(`SELECT * FROM sales_invoice_lines WHERE invoice_id=$1 ORDER BY line_no`, [id])
    ).rows;
    const allocs = (
      await tx.query(
        `SELECT source_type, source_id, amount, created_at FROM allocations WHERE invoice_id=$1 ORDER BY created_at, id`,
        [id],
      )
    ).rows;
    const ar = (
      await tx.query(
        `SELECT a.code, a.name FROM account_mappings m JOIN accounts a ON a.id = m.account_id AND a.tenant_id = m.tenant_id WHERE m.key = 'AR_CONTROL'`,
      )
    ).rows[0];
    const settled = allocs.reduce((s, x) => s + BigInt(x.amount), 0n);
    const total = BigInt(i.total);
    return {
      id: i.id,
      number: i.number,
      status: invoiceStatus({
        issued: i.status === 'issued',
        cancelled: i.status === 'cancelled',
        total,
        settled,
        dueDate: i.due_d,
        today: this.today(),
      }),
      contact: {
        id: i.contact_id,
        name: i.contact_name,
        phone: (i.contact_phone as string | null) ?? null,
        email: (i.contact_email as string | null) ?? null,
      },

      receivableAccount: ar ? { code: ar.code as string, name: ar.name as string } : null,

      workflowId: (i.workflow_id as string | null) ?? null,
      approval: (i.wf_state as string | null) ?? null,
      approvalsGiven: i.wf_approvals ? (i.wf_approvals as unknown[]).length : 0,
      approvalsRequired: (i.wf_required as number | null) ?? 0,
      branchId: i.branch_id,
      branch: i.branch_id
        ? {
            id: i.branch_id as string,
            code: i.branch_code as string,
            name: i.branch_name as string,
          }
        : null,
      warehouse: i.warehouse_name
        ? { id: i.warehouse_id as string, name: i.warehouse_name as string }
        : null,
      salesPerson: i.sales_person_id
        ? { id: i.sales_person_id as string, name: i.sales_person_name as string }
        : null,
      location: i.location_id
        ? {
            id: i.location_id as string,
            label: i.location_label as string,
            address: (i.location_address as string | null) ?? null,
            phone: (i.location_phone as string | null) ?? null,
            contactPerson: (i.location_person as string | null) ?? null,
          }
        : null,
      project: i.project_id
        ? {
            id: i.project_id as string,
            code: i.project_code as string,
            name: i.project_name as string,
          }
        : null,
      issueDate: i.issue_d,
      dueDate: i.due_d,
      currency: i.currency,
      /** the amounts in the customer's own currency; every other amount here is naira */
      foreign: foreignView(i, settled, i.status === 'issued'),
      vatWithheld: Boolean(i.vat_withheld),
      totals: {
        gross: String(i.gross_total),
        discount: String(i.discount_total),
        net: String(i.net_total),
        vat: String(i.vat_total),
        wht: String(i.wht_total ?? 0),
        ...(BigInt(i.vat_withheld_total ?? 0) > 0n
          ? { vatWithheld: String(i.vat_withheld_total) }
          : {}),
        total: String(i.total),
      },
      settled: settled.toString(),
      outstanding: (i.status === 'issued' ? total - settled : 0n).toString(),
      notes: i.notes,
      cancelReason: i.cancel_reason,
      kind: i.kind as 'invoice' | 'debit_note',
      kindReason: (i.kind_reason as string | null) ?? null,
      relatedInvoice: i.related_invoice_id
        ? { id: i.related_invoice_id as string, number: i.related_number as string }
        : null,
      entryId: i.entry_id,
      lines: lines.map((l) => ({
        lineNo: l.line_no,
        description: l.description,
        revenueAccountId: l.revenue_account_id ?? null,
        itemId: l.item_id ?? null,
        quantityMilli: String(l.quantity_milli),
        unitPrice: String(l.unit_price),
        foreignUnitPrice: l.fx_unit_price === null ? null : String(l.fx_unit_price),
        discountBp: l.discount_bp,
        taxRateBp: l.tax_rate_bp,
        whtRateBp: l.wht_rate_bp ?? 0,
        net: String(l.net),
        vat: String(l.vat),
        wht: String(l.wht_amount ?? 0),
        total: String(l.total),
      })),
      payments: allocs.map((x) => ({
        type: x.source_type,
        id: x.source_id,
        amount: String(x.amount),
        at: x.created_at,
      })),
      version: i.version,
    };
  }
  get(tenantId: string, id: string) {
    return this.db.forTenant(tenantId, (tx) => this.getIn(tx, id));
  }

  async list(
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
        `SELECT COUNT(*) OVER()::int AS _total, i.id, i.number, i.contact_id, c.name AS contact_name, i.issue_date::text AS issue_d, i.due_date::text AS due_d, i.total, i.status AS stored, i.currency, i.exchange_rate, i.foreign_total,
                ${OUTSTANDING} AS outstanding, ${status} AS status, w.state AS approval
           FROM sales_invoices i JOIN contacts c ON c.id = i.contact_id AND c.tenant_id = i.tenant_id
           LEFT JOIN workflow_instances w ON w.id = i.workflow_id AND w.tenant_id = i.tenant_id
          WHERE ($1::text IS NULL OR ${status} = $1) AND ($2::uuid IS NULL OR i.contact_id = $2)
            AND ($3::date IS NULL OR i.issue_date >= $3) AND ($4::date IS NULL OR i.issue_date <= $4)
            AND ($8::text IS NULL OR i.number ILIKE $8 OR c.name ILIKE $8)
          ORDER BY i.issue_date DESC, i.created_at DESC, i.id LIMIT $5 OFFSET $6`,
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
        invoices: r.rows.map((x) => ({
          id: x.id,
          number: x.number,
          status: x.status,
          approval: x.approval ?? null,
          contact: { id: x.contact_id, name: x.contact_name },
          issueDate: x.issue_d,
          dueDate: x.due_d,
          total: String(x.total),
          outstanding: x.stored === 'issued' ? String(x.outstanding) : '0',
          foreign: foreignView(x, BigInt(x.total) - BigInt(x.outstanding), x.stored === 'issued'),
        })),
      };
    });
  }

  // ---------------------------------------------------------------- receipts

  async receipt(a: Actor, i: z.infer<typeof receiptSchema>, idempotencyKey?: string) {
    return retryOnKeyRace(idempotencyKey, () =>
      this.db.forTenant(a.tenantId, (tx) => this.receiptWithin(tx, a, i, idempotencyKey)),
    );
  }

  async receiptWithin(
    tx: Tx,
    a: MoneyActor,
    i: z.infer<typeof receiptSchema>,
    idempotencyKey?: string,
    opts: { channel?: SettlementChannel | 'virtual_account' | 'marketplace' } = {},
  ) {
    if (idempotencyKey) {
      const again = (
        await tx.query(`SELECT id FROM receipts WHERE idempotency_key=$1`, [idempotencyKey])
      ).rows[0];
      if (again) return this.receiptIn(tx, again.id);
    }
    // the business's own method decides how the payment is posted
    const pm = await this.methods.resolve(tx, i.paymentMethodId, i.method);
    i = { ...i, method: pm.kind };
    const c = await this.lockContact(tx, i.contactId, 'any');
    const entered = BigInt(i.amount);
    if (entered <= 0n) throw fail('INVALID_AMOUNT', 422, 'The amount must be above zero');
    if (i.currency) await assertForeign(tx, this.entitlements, i.currency);
    const money = i.currency
      ? {
          currency: i.currency,
          amount: entered,
          rate: await rateOn(tx, i.currency, i.receivedDate, i.exchangeRate),
        }
      : null;
    const branchId = await this.branch(tx, i.branchId);
    if (
      i.salesPersonId &&
      !(
        await tx.query(
          `SELECT 1 FROM tenant_users WHERE user_id=$1 AND tenant_id=$2 AND status='active'`,
          [i.salesPersonId, a.tenantId],
        )
      ).rowCount
    )
      throw fail('SALES_PERSON_NOT_FOUND', 422, 'That sales person is not on your team');
    let parts: Array<{ invoiceId: string; amount: bigint }>;
    let foreign: Settlement | null = null;
    if (i.allocations) {
      parts = i.allocations.map((p) => ({ invoiceId: p.invoiceId, amount: BigInt(p.amount) }));
      if (new Set(parts.map((p) => p.invoiceId)).size !== parts.length)
        throw fail('DUPLICATE_ALLOCATION', 422, 'An invoice appears twice');
      if (parts.reduce((s, p) => s + p.amount, 0n) > entered)
        throw fail('OVER_ALLOCATION', 422, 'More is allocated than was received');
      if (!money)
        await assertNairaDocuments(
          tx,
          'sales_invoices',
          parts.map((p) => p.invoiceId),
        );
    } else if (money) parts = [];
    else {
      const owing = (
        await tx.query(
          `SELECT i.id, i.due_date::text AS due, ${OUTSTANDING} AS outstanding FROM sales_invoices i WHERE i.contact_id=$1 AND i.status='issued' AND i.foreign_total IS NULL ORDER BY i.id FOR UPDATE`,
          [c.id],
        )
      ).rows;
      parts = autoAllocate(
        entered,
        owing.map((o) => ({ id: o.id, due: o.due, outstanding: BigInt(o.outstanding) })),
      ).allocations.map((x) => ({ invoiceId: x.id, amount: x.amount }));
    }
    if (money) {
      foreign = await settleForeign(
        tx,
        'customer',
        c.id,
        money,
        i.allocations ? parts.map((p) => ({ id: p.invoiceId, amount: p.amount })) : null,
      );
      parts = foreign.parts.map((p) => ({ invoiceId: p.id, amount: p.amount }));
      if (foreign.total <= 0n || foreign.worth <= 0n)
        throw fail('INVALID_AMOUNT', 422, 'The amount is less than one kobo at that rate');
      await ensureMapped(tx, a.tenantId, ['FX_GAIN', 'FX_LOSS']);
    }
    // the naira this takes off what the customer owes, or leaves waiting for them
    const amount = foreign?.total ?? entered;
    const made = foreign ? foreign.worth - foreign.total : 0n;
    const held = amount - parts.reduce((sum, p) => sum + p.amount, 0n);
    if (held > 0n) await ensureMapped(tx, a.tenantId, ['CUSTOMER_ADVANCES']);
    // card, POS and online money waits to be paid out, where the business tracks that
    const channel =
      opts.channel ?? (i.method === 'card' || i.method === 'pos' ? ('pos' as const) : null);
    const into =
      channel === 'virtual_account'
        ? ('UNIDENTIFIED_RECEIPTS' as const)
        : channel === 'marketplace'
          ? ('MARKETPLACE_SETTLEMENT' as const)
          : channel && (await this.tracksSettlement(tx))
            ? SETTLEMENT_KEYS[channel]
            : undefined;
    if (into && money)
      throw fail(
        'CURRENCY_MISMATCH',
        422,
        'Card and online payouts are followed in naira. Record this as a bank transfer into the account that took it',
      );
    const bank = await bankFx(tx, i.method === 'cash' ? null : i.bankAccountId, money);
    if (into) await ensureMapped(tx, a.tenantId, [into]);
    const id = randomUUID();
    const number = await this.nextNumber(tx, a.tenantId, 'receipt', 'RCT-');
    await this.freeQuota?.assertWithinDocumentLimit(tx, a.tenantId);
    const entry = await this.posting.post(tx, a.tenantId, {
      entryDate: i.receivedDate,
      sourceType: 'receipt',
      sourceId: id,
      branchId: branchId ?? undefined,
      currency: 'NGN',
      memo: `Receipt ${number} from ${c.name}`,
      postedBy: a.userId ?? undefined,
      lines: [
        ...receiptLines(
          amount,
          i.method as Method,
          c.id,
          branchId ?? undefined,
          await bankCodeFor(tx, i.method, i.bankAccountId),
          { held, into },
        ).map((l) => (l.debit === undefined ? l : { ...l, debit: amount + made, fx: bank })),
        ...exchangeLines(made, branchId ?? undefined),
      ],
    });
    await tx.query(
      `INSERT INTO receipts (id, tenant_id, number, contact_id, branch_id, received_date, method, amount, reference, notes, entry_id, idempotency_key, created_by, bank_account_id, sales_person_id, payment_method_id, method_name, advance_held, settlement_channel, currency, fx_amount, fx_rate, fx_difference) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23)`,
      [
        id,
        a.tenantId,
        number,
        c.id,
        branchId,
        i.receivedDate,
        i.method,
        amount.toString(),
        i.reference ?? null,
        i.notes ?? null,
        entry.id,
        idempotencyKey ?? null,
        a.userId,
        i.method === 'cash' ? null : (i.bankAccountId ?? null),
        i.salesPersonId ?? null,
        pm.id,
        pm.name,
        held.toString(),
        into ? channel : null,
        money?.currency ?? 'NGN',
        money?.amount.toString() ?? null,
        money?.rate ?? null,
        made.toString(),
      ],
    );
    await this.allocate(tx, a, c.id, 'receipt', id, parts);
    await this.audit.record(tx, {
      module: 'accounting',
      action: 'receipt_recorded',
      category: 'financial',
      entityType: 'receipt',
      entityId: id,
      summary: `Receipt ${number} from ${c.name}`,
      changes: {
        amount: { from: null, to: amount.toString() },
        method: { from: null, to: i.method },
      },
    });
    const received = await this.receiptIn(tx, id);
    await this.webhooks.queue(tx, 'payment.received', { payment: received });
    return received;
  }

  private async tracksSettlement(tx: Tx): Promise<boolean> {
    return Boolean(
      (await tx.query(`SELECT settlement_tracking FROM tenant_settings`)).rows[0]
        ?.settlement_tracking,
    );
  }

  private async receiptIn(tx: Tx, id: string) {
    const r = (
      await tx.query(
        `SELECT r.*, r.received_date::text AS d, c.name AS contact_name, c.phone AS contact_phone, c.email AS contact_email, ba.id AS bank_id, ba.name AS bank_name, su.name AS sales_person_name, ru.name AS reversed_by_name, ps.number AS settlement_number, ps.settled_date::text AS settled_d FROM receipts r LEFT JOIN payment_settlements ps ON ps.id = r.settlement_id AND ps.tenant_id = r.tenant_id LEFT JOIN users su ON su.id = r.sales_person_id LEFT JOIN users ru ON ru.id = r.reversed_by JOIN contacts c ON c.id=r.contact_id AND c.tenant_id=r.tenant_id LEFT JOIN bank_accounts ba ON ba.tenant_id=r.tenant_id AND r.method <> 'cash' AND r.settlement_channel IS NULL AND ((r.bank_account_id IS NOT NULL AND ba.id = r.bank_account_id) OR (r.bank_account_id IS NULL AND ba.is_default)) WHERE r.id=$1`,
        [id],
      )
    ).rows[0];
    if (!r) throw fail('RECEIPT_NOT_FOUND', 404, 'Receipt not found');
    const al = (
      await tx.query(
        `SELECT a.invoice_id, SUM(a.amount) AS amount, i.number FROM allocations a JOIN sales_invoices i ON i.id=a.invoice_id WHERE a.source_type='receipt' AND a.source_id=$1
          GROUP BY a.invoice_id, i.number HAVING SUM(a.amount) <> 0 ORDER BY MIN(a.created_at), i.number`,
        [id],
      )
    ).rows;
    const applied = al.reduce((s, x) => s + BigInt(x.amount), 0n);
    const reversed = r.status === 'reversed';
    const { refunded } = await creditUsed(tx, 'receipt', id);
    return {
      id: r.id,
      number: r.number,
      status: (r.status as 'posted' | 'reversed') ?? 'posted',
      reversedAt: r.reversed_at ? new Date(r.reversed_at).toISOString() : null,
      reversedBy: (r.reversed_by_name as string | null) ?? null,
      reversalReason: (r.reversal_reason as string | null) ?? null,
      reversalEntryId: (r.reversal_entry_id as string | null) ?? null,
      contact: {
        id: r.contact_id,
        name: r.contact_name,
        phone: (r.contact_phone as string | null) ?? null,
        email: (r.contact_email as string | null) ?? null,
      },
      branchId: (r.branch_id as string | null) ?? null,
      date: r.d,
      method: r.method,
      // the business's own name for the method, when one was chosen
      methodName: (r.method_name as string | null) ?? null,

      bank: r.bank_id ? { id: r.bank_id as string, name: r.bank_name as string } : null,

      salesPerson: r.sales_person_id
        ? { id: r.sales_person_id as string, name: r.sales_person_name as string }
        : null,
      amount: String(r.amount),
      /** what was really received, when it was not naira */
      foreign: paymentFxView(r),
      reference: r.reference,
      allocations: al.map((x) => ({
        invoiceId: x.invoice_id,
        invoice: x.number,
        amount: String(x.amount),
      })),
      refunded: refunded.toString(),
      unallocated: reversed ? '0' : (BigInt(r.amount) - applied - refunded).toString(),
      /** card and online money: whether the bank has paid it out yet */
      settlement: r.settlement_channel
        ? {
            channel: r.settlement_channel as SettlementChannel | 'virtual_account' | 'marketplace',
            number: (r.settlement_number as string | null) ?? null,
            date: (r.settled_d as string | null) ?? null,
          }
        : null,
      entryId: r.entry_id,
    };
  }
  getReceipt(tenantId: string, id: string) {
    return this.db.forTenant(tenantId, (tx) => this.receiptIn(tx, id));
  }
  async reverseReceipt(a: Actor, id: string, reason: string) {
    return this.db.forTenant(a.tenantId, (tx) => this.reverseReceiptIn(tx, a, id, reason));
  }
  async reverseReceiptIn(tx: Tx, a: MoneyActor, id: string, reason: string) {
    {
      const pre = (await tx.query(`SELECT contact_id FROM receipts WHERE id=$1`, [id])).rows[0];
      if (!pre) throw fail('RECEIPT_NOT_FOUND', 404, 'Receipt not found');
      await this.lockContact(tx, pre.contact_id, 'any');
      const r = (await tx.query(`SELECT * FROM receipts WHERE id=$1 FOR UPDATE`, [id])).rows[0];
      if (r.status === 'reversed')
        throw fail('ALREADY_REVERSED', 409, 'This receipt has already been reversed');
      if (r.settlement_channel === 'marketplace')
        throw fail(
          'MARKETPLACE_RECEIPT',
          409,
          'This came from a marketplace order. Record a return on the order instead',
        );
      if (r.settlement_id)
        throw fail(
          'RECEIPT_SETTLED',
          409,
          'The bank has paid this receipt out. Reverse the payout first',
        );
      if ((await creditUsed(tx, 'receipt', id)).refunded > 0n)
        throw fail(
          'RECEIPT_REFUNDED',
          409,
          'Part of this receipt was refunded. Reverse the refund first',
        );
      if (
        (
          await tx.query(
            `SELECT 1 FROM document_adjustments WHERE receipt_id=$1 AND status IN ('posted','requested')`,
            [id],
          )
        ).rowCount
      )
        throw fail(
          'RECEIPT_DISPUTED',
          409,
          'This payment has a dispute. Reverse the dispute first',
        );
      const undo = (entryId: string) =>
        this.posting.reverse(tx, a.tenantId, entryId, {
          entryDate: this.today(),
          memo: `Reversal of ${r.number}: ${reason}`,
          postedBy: a.userId ?? undefined,
        });
      const rev = await undo(r.entry_id);
      // credit from this receipt used later was moved by entries of its own
      const moved = await tx.query(
        `SELECT DISTINCT entry_id FROM allocations WHERE source_type='receipt' AND source_id=$1 AND entry_id IS NOT NULL ORDER BY entry_id`,
        [id],
      );
      for (const m of moved.rows) await undo(m.entry_id);
      // money from the virtual account goes back to waiting for its sender to be named
      await tx.query(`UPDATE virtual_account_payments SET receipt_id=NULL WHERE receipt_id=$1`, [
        id,
      ]);
      await tx.query(`DELETE FROM allocations WHERE source_type='receipt' AND source_id=$1`, [id]);
      await tx.query(
        `UPDATE receipts
            SET status='reversed', advance_held=0, reversed_at=$2, reversed_by=$3, reversal_reason=$4, reversal_entry_id=$5
          WHERE id=$1`,
        [id, this.clock.now().toISOString(), a.userId, reason, rev.id],
      );
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'receipt_reversed',
        category: 'financial',
        entityType: 'receipt',
        entityId: id,
        summary: `Receipt ${r.number} reversed: ${reason}`,
      });
      return this.receiptIn(tx, id);
    }
  }
  async listReceipts(
    tenantId: string,
    q: { contactId?: string; search?: string; limit?: number; offset?: number },
  ) {
    return this.db.forTenant(tenantId, async (tx) => {
      const r = await tx.query(
        `SELECT COUNT(*) OVER()::int AS _total, r.id, r.number, r.status, r.received_date::text AS d, r.method, r.method_name, r.amount, r.contact_id, c.name AS contact_name, ba.name AS bank_name,
                r.amount - COALESCE((SELECT SUM(a.amount) FROM allocations a WHERE a.source_type='receipt' AND a.source_id=r.id),0) - ${refundedSql('receipt', 'r.id')} AS unallocated
           FROM receipts r JOIN contacts c ON c.id=r.contact_id AND c.tenant_id=r.tenant_id LEFT JOIN bank_accounts ba ON ba.tenant_id=r.tenant_id AND r.method <> 'cash' AND r.settlement_channel IS NULL AND ((r.bank_account_id IS NOT NULL AND ba.id = r.bank_account_id) OR (r.bank_account_id IS NULL AND ba.is_default)) WHERE ($1::uuid IS NULL OR r.contact_id=$1) AND ($4::text IS NULL OR r.number ILIKE $4 OR c.name ILIKE $4) ORDER BY r.received_date DESC, r.created_at DESC LIMIT $2 OFFSET $3`,
        [q.contactId ?? null, Math.min(q.limit ?? 50, 200), q.offset ?? 0, likePattern(q.search)],
      );
      return {
        total: Number(r.rows[0]?._total ?? 0),
        receipts: r.rows.map((x) => ({
          id: x.id,
          number: x.number,
          status: (x.status as 'posted' | 'reversed') ?? 'posted',
          date: x.d,
          method: x.method,
          methodName: (x.method_name as string | null) ?? null,
          bank: (x.bank_name as string | null) ?? null,
          amount: String(x.amount),
          unallocated: x.status === 'reversed' ? '0' : String(x.unallocated),
          contact: { id: x.contact_id, name: x.contact_name },
        })),
      };
    });
  }

  /** Takes part of a receipt off an invoice: onto another of the customer's invoices, or back to their credit. */
  async moveAllocation(a: Actor, id: string, i: z.infer<typeof moveAllocationSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const pre = (await tx.query(`SELECT contact_id FROM receipts WHERE id=$1`, [id])).rows[0];
      if (!pre) throw fail('RECEIPT_NOT_FOUND', 404, 'Receipt not found');
      await this.lockContact(tx, pre.contact_id, 'any');
      const r = (
        await tx.query(`SELECT *, received_date::text AS d FROM receipts WHERE id=$1 FOR UPDATE`, [
          id,
        ])
      ).rows[0];
      if (r.status === 'reversed')
        throw fail('RECEIPT_REVERSED', 409, 'This receipt has been reversed');
      if (r.settlement_channel === 'marketplace')
        throw fail(
          'MARKETPLACE_RECEIPT',
          409,
          'This came from a marketplace order, and stays with its own invoice',
        );
      const disputed = await tx.query(
        `SELECT 1 FROM document_adjustments WHERE receipt_id=$1 AND status IN ('posted','requested')`,
        [id],
      );
      if (disputed.rowCount)
        throw fail('RECEIPT_DISPUTED', 409, 'This payment has a dispute. Settle the dispute first');
      const from = (
        await tx.query(
          `SELECT number, currency, status FROM sales_invoices WHERE id=$1 AND contact_id=$2 FOR UPDATE`,
          [i.fromInvoiceId, r.contact_id],
        )
      ).rows[0];
      if (!from) throw fail('INVOICE_NOT_FOUND', 404, 'Invoice not found for this customer');
      const to = i.toInvoiceId
        ? (
            await tx.query(`SELECT number, currency FROM sales_invoices WHERE id=$1`, [
              i.toInvoiceId,
            ])
          ).rows[0]
        : null;
      if ([r, from, to].some((x) => x && x.currency !== 'NGN'))
        throw fail(
          'FOREIGN_CURRENCY',
          409,
          'A payment in another currency has its own exchange difference. Reverse the receipt and record it again',
        );
      const amount = BigInt(i.amount);
      const on = BigInt(
        (
          await tx.query(
            `SELECT COALESCE(SUM(amount),0) AS s FROM allocations WHERE source_type='receipt' AND source_id=$1 AND invoice_id=$2`,
            [id, i.fromInvoiceId],
          )
        ).rows[0].s,
      );
      if (amount > on)
        throw fail(
          'MORE_THAN_APPLIED',
          409,
          `Only ${formatNaira(on)} of this receipt is on ${from.number}`,
        );
      let entryId: string | null = null;
      if (!i.toInvoiceId) {
        await ensureMapped(tx, a.tenantId, ['CUSTOMER_ADVANCES']);
        const own = { contactId: r.contact_id as string, branchId: r.branch_id ?? undefined };
        entryId = (
          await this.posting.post(tx, a.tenantId, {
            entryDate: r.d > this.today() ? r.d : this.today(),
            sourceType: 'receipt_unapplied',
            sourceId: randomUUID(),
            branchId: r.branch_id ?? undefined,
            currency: 'NGN',
            memo: `${r.number} taken off ${from.number}: ${i.reason}`,
            postedBy: a.userId,
            journalType: 'J21',
            lines: [
              { accountKey: 'AR_CONTROL', debit: amount, ...own },
              { accountKey: 'CUSTOMER_ADVANCES', credit: amount, ...own },
            ],
          })
        ).id;
        await tx.query(`UPDATE receipts SET advance_held = advance_held + $2 WHERE id=$1`, [
          id,
          amount.toString(),
        ]);
      }
      // the first allocation stays as history; this one takes it away
      await tx.query(
        `INSERT INTO allocations (id, tenant_id, invoice_id, contact_id, source_type, source_id, amount, created_by, entry_id) VALUES ($1,$2,$3,$4,'receipt',$5,$6,$7,$8)`,
        [
          randomUUID(),
          a.tenantId,
          i.fromInvoiceId,
          r.contact_id,
          id,
          (-amount).toString(),
          a.userId,
          entryId,
        ],
      );
      if (i.toInvoiceId)
        await this.allocate(tx, a, r.contact_id, 'receipt', id, [
          { invoiceId: i.toInvoiceId, amount },
        ]);
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'receipt_moved',
        category: 'financial',
        entityType: 'receipt',
        entityId: id,
        summary: `${formatNaira(amount)} of ${r.number} moved from ${from.number} to ${to ? to.number : 'credit'}: ${i.reason}`,
        changes: { amount: { from: null, to: amount.toString() } },
      });
      return this.receiptIn(tx, id);
    });
  }

  async applyCredit(
    a: Actor,
    sourceType: 'receipt' | 'credit_note',
    sourceId: string,
    allocations: z.infer<typeof allocationsSchema>,
  ) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const src = (
        await tx.query(
          sourceType === 'receipt'
            ? `SELECT contact_id, amount, status, number, branch_id, received_date::text AS d FROM receipts WHERE id=$1`
            : `SELECT n.contact_id, n.total AS amount, n.status, n.number, i.branch_id, n.issue_date::text AS d FROM credit_notes n JOIN sales_invoices i ON i.id = n.invoice_id WHERE n.id=$1 AND n.status='issued'`,
          [sourceId],
        )
      ).rows[0];
      if (!src) throw fail('SOURCE_NOT_FOUND', 404, 'Nothing to apply was found');
      if (sourceType === 'receipt' && src.status === 'reversed')
        throw fail('RECEIPT_REVERSED', 409, 'A reversed receipt cannot be applied to an invoice');
      await this.lockContact(tx, src.contact_id, 'any');
      const { used } = await creditUsed(tx, sourceType, sourceId);
      const parts = allocations.map((p) => ({ invoiceId: p.invoiceId, amount: BigInt(p.amount) }));
      if (new Set(parts.map((p) => p.invoiceId)).size !== parts.length)
        throw fail('DUPLICATE_ALLOCATION', 422, 'An invoice appears twice');
      const want = parts.reduce((s, p) => s + p.amount, 0n);
      if (want > BigInt(src.amount) - used)
        throw fail(
          'INSUFFICIENT_CREDIT',
          409,
          `Only ${formatNaira(BigInt(src.amount) - used)} is left to apply`,
        );
      const entryId = await releaseHeld(tx, this.posting, a, {
        type: sourceType,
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
        action: 'credit_applied',
        category: 'financial',
        entityType: sourceType,
        entityId: sourceId,
        summary: 'Customer credit applied to invoices',
        changes: { amount: { from: null, to: want.toString() } },
      });
      return sourceType === 'receipt'
        ? this.receiptIn(tx, sourceId)
        : this.creditNoteIn(tx, sourceId);
    });
  }

  // ------------------------------------------------------------ credit notes

  createCreditNote(a: Actor, i: z.infer<typeof creditNoteSchema>) {
    return this.db.forTenant(a.tenantId, (tx) => this.createCreditNoteIn(tx, a, i));
  }
  async createCreditNoteIn(tx: Tx, a: Actor, i: z.infer<typeof creditNoteSchema>) {
    const inv = (
      await tx.query(
        `SELECT id, contact_id, status, total, number, wht_total, vat_withheld, vat_withheld_total FROM sales_invoices WHERE id=$1`,
        [i.invoiceId],
      )
    ).rows[0];
    if (!inv) throw fail('INVOICE_NOT_FOUND', 404, 'Invoice not found');
    if (inv.status !== 'issued')
      throw fail('INVOICE_NOT_ISSUED', 409, 'Only an issued invoice can be credited');
    const rateFor = await this.withholdingRates(tx, inv.id);
    const lines = buildLines(i.lines.map((l) => ({ ...l, whtRateBp: l.whtRateBp ?? rateFor(l) })));
    // Tax the customer withheld is given back with the sale, but never more of it than the invoice still holds.
    const done = await this.withheldCredited(tx, inv.id);
    let whtLeft = BigInt(inv.wht_total) - done.wht;
    for (const l of lines) {
      const asked = l.wht ?? 0n;
      const wht = asked < whtLeft ? asked : whtLeft > 0n ? whtLeft : 0n;
      whtLeft -= wht;
      l.wht = wht;
      l.total += asked - wht;
    }
    const sums = documentTotals(lines);
    const vatLeft = BigInt(inv.vat_withheld_total) - done.vat;
    const vatWithheld =
      !inv.vat_withheld || vatLeft <= 0n ? 0n : sums.vat < vatLeft ? sums.vat : vatLeft;
    const t = { ...sums, total: sums.total - vatWithheld };
    if (t.total <= 0n) throw fail('ZERO_CREDIT', 422, 'A credit note must be for more than zero');
    await this.assertCreditable(tx, inv, t.total);
    await this.freeQuota?.assertWithinDocumentLimit(tx, a.tenantId);
    const id = randomUUID();
    const stored = lines.map((l, k) => ({
      lineNo: l.lineNo,
      description: l.description,
      itemId: l.itemId,
      returned: i.lines[k]!.returned === true,
      quantityMilli: l.quantityMilli.toString(),
      unitPrice: l.unitPrice.toString(),
      discountBp: l.discountBp,
      taxRateBp: l.taxRateBp,
      whtRateBp: l.whtRateBp,
      net: l.net.toString(),
      vat: l.vat.toString(),
      wht: (l.wht ?? 0n).toString(),
      total: l.total.toString(),
    }));
    await tx.query(
      `INSERT INTO credit_notes (id, tenant_id, invoice_id, contact_id, issue_date, reason, lines, net_total, vat_total, wht_total, vat_withheld_total, total, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [
        id,
        a.tenantId,
        inv.id,
        inv.contact_id,
        i.issueDate,
        i.reason,
        JSON.stringify(stored),
        t.net.toString(),
        t.vat.toString(),
        (t.wht ?? 0n).toString(),
        vatWithheld.toString(),
        t.total.toString(),
        a.userId,
      ],
    );
    await this.audit.record(tx, {
      module: 'accounting',
      action: 'credit_note_drafted',
      category: 'financial',
      entityType: 'credit_note',
      entityId: id,
      summary: `Draft credit note against ${inv.number}`,
      changes: { total: { from: null, to: t.total.toString() } },
    });
    return this.creditNoteIn(tx, id);
  }

  /** The withholding tax rate of the invoice line a credit is for, for a credit that does not say. */
  private async withholdingRates(tx: Tx, invoiceId: string) {
    const rows = (
      await tx.query(
        `SELECT item_id, description, wht_rate_bp FROM sales_invoice_lines WHERE invoice_id=$1 ORDER BY line_no`,
        [invoiceId],
      )
    ).rows as Array<{ item_id: string | null; description: string; wht_rate_bp: number }>;
    const only = new Set(rows.map((r) => r.wht_rate_bp)).size === 1 ? rows[0]!.wht_rate_bp : 0;
    return (l: { itemId?: string; description: string }): number =>
      (
        rows.find((r) => r.description === l.description && r.item_id === (l.itemId ?? null)) ??
        rows.find((r) => l.itemId !== undefined && r.item_id === l.itemId) ??
        rows.find((r) => r.description === l.description)
      )?.wht_rate_bp ?? only;
  }

  /** Withheld tax already given back by issued credit notes against an invoice. */
  private async withheldCredited(tx: Tx, invoiceId: string) {
    const r = (
      await tx.query(
        `SELECT COALESCE(SUM(wht_total),0) AS wht, COALESCE(SUM(vat_withheld_total),0) AS vat FROM credit_notes WHERE invoice_id=$1 AND status='issued'`,
        [invoiceId],
      )
    ).rows[0];
    return { wht: BigInt(r.wht), vat: BigInt(r.vat) };
  }

  private async assertCreditable(
    tx: Tx,
    inv: { id: string; total: string | bigint; number: string },
    amount: bigint,
  ) {
    const done = BigInt(
      (
        await tx.query(
          `SELECT COALESCE(SUM(total),0) AS s FROM credit_notes WHERE invoice_id=$1 AND status='issued'`,
          [inv.id],
        )
      ).rows[0].s,
    );
    if (done + amount > BigInt(inv.total))
      throw fail(
        'CREDIT_EXCEEDS_INVOICE',
        409,
        `Credit notes against ${inv.number} cannot add up to more than the invoice (${formatNaira(inv.total)}, ${formatNaira(done)} already credited)`,
      );
  }

  issueCreditNote(a: Actor, id: string) {
    return this.db.forTenant(a.tenantId, (tx) => this.issueCreditNoteIn(tx, a, id));
  }
  async issueCreditNoteIn(tx: Tx, a: Actor, id: string) {
    const pre = (await tx.query(`SELECT contact_id FROM credit_notes WHERE id=$1`, [id])).rows[0];
    if (!pre) throw fail('CREDIT_NOTE_NOT_FOUND', 404, 'Credit note not found');
    const c = await this.lockContact(tx, pre.contact_id, 'any');
    const cn = (
      await tx.query(`SELECT *, issue_date::text AS d FROM credit_notes WHERE id=$1 FOR UPDATE`, [
        id,
      ])
    ).rows[0];
    if (cn.status !== 'draft')
      throw fail('ALREADY_ISSUED', 409, 'This credit note is already issued');
    const inv = (
      await tx.query(
        `SELECT id, total, number, status, branch_id, wht_total, vat_withheld_total, currency, fx_rate FROM sales_invoices WHERE id=$1 FOR UPDATE`,
        [cn.invoice_id],
      )
    ).rows[0];
    if (inv.status !== 'issued')
      throw fail('INVOICE_NOT_ISSUED', 409, 'The invoice is no longer open');
    const t = {
      gross: 0n,
      discount: 0n,
      net: BigInt(cn.net_total),
      vat: BigInt(cn.vat_total),
      wht: BigInt(cn.wht_total),
      vatWithheld: BigInt(cn.vat_withheld_total),
      total: BigInt(cn.total),
    };
    await this.assertCreditable(tx, inv, t.total);
    // Another credit note may have been issued since this draft was made.
    const done = await this.withheldCredited(tx, inv.id);
    if (
      done.wht + t.wht > BigInt(inv.wht_total) ||
      done.vat + t.vatWithheld > BigInt(inv.vat_withheld_total)
    )
      throw fail(
        'WITHHELD_TAX_ALREADY_CREDITED',
        409,
        `The tax withheld on ${inv.number} has since been credited by another credit note. Delete this draft and make it again`,
      );
    const number = await this.nextNumber(tx, a.tenantId, 'credit_note', 'CN-');
    // Stock moves first: what the returned goods cost is what the entry takes off the cost of sales.
    const cost = await this.stock.forSalesReturn(
      tx,
      a.tenantId,
      a.userId,
      id,
      inv.id,
      cn.lines as Array<{ itemId?: string; returned?: boolean; quantityMilli: string }>,
      cn.d,
    );
    // The credit first reduces what this invoice still owes. Whatever the invoice no longer needs is owed back to the customer.
    const outstanding = BigInt(inv.total) - (await this.settledOf(tx, inv.id));
    const apply = t.total < outstanding ? t.total : outstanding;
    const held = t.total - apply;
    if (held > 0n) await ensureMapped(tx, a.tenantId, ['CUSTOMER_REFUNDS']);
    const entry = await this.posting.post(tx, a.tenantId, {
      entryDate: cn.d,
      sourceType: 'credit_note',
      sourceId: id,
      branchId: inv.branch_id ?? undefined,
      currency: (inv.currency as string | null) ?? 'NGN',
      memo: `Credit note ${number} to ${c.name}`,
      postedBy: a.userId,
      lines: creditNoteLines(
        t,
        c.id,
        inv.branch_id ?? undefined,
        await this.revenueSplit(tx, inv.id),
        cost,
        held,
      ),
    });
    await tx.query(
      `UPDATE credit_notes SET status='issued', number=$2, entry_id=$3, issued_by=$4, issued_at=$5 WHERE id=$1`,
      [id, number, entry.id, a.userId, this.clock.now().toISOString()],
    );
    await setHeld(tx, 'credit_note', id, held);
    if (apply > 0n)
      await this.allocate(tx, a, c.id, 'credit_note', id, [{ invoiceId: inv.id, amount: apply }]);
    await this.audit.record(tx, {
      module: 'accounting',
      action: 'credit_note_issued',
      category: 'financial',
      entityType: 'credit_note',
      entityId: id,
      summary: `Credit note ${number} issued against ${inv.number}`,
      changes: {
        total: { from: null, to: t.total.toString() },
        number: { from: null, to: number },
      },
    });
    return this.creditNoteIn(tx, id);
  }

  async deleteCreditNote(a: Actor, id: string) {
    await this.db.forTenant(a.tenantId, async (tx) => {
      const cn = (await tx.query(`SELECT status FROM credit_notes WHERE id=$1 FOR UPDATE`, [id]))
        .rows[0];
      if (!cn) throw fail('CREDIT_NOTE_NOT_FOUND', 404, 'Credit note not found');
      if (cn.status !== 'draft')
        throw fail('NOT_A_DRAFT', 409, 'An issued credit note cannot be deleted');
      await tx.query(`DELETE FROM credit_notes WHERE id=$1`, [id]);
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'credit_note_draft_deleted',
        category: 'financial',
        entityType: 'credit_note',
        entityId: id,
        summary: 'Draft credit note deleted',
      });
    });
  }

  private async creditNoteIn(tx: Tx, id: string) {
    const c = (
      await tx.query(
        `SELECT cn.*, cn.issue_date::text AS d, i.number AS invoice_number, ct.name AS contact_name FROM credit_notes cn JOIN sales_invoices i ON i.id=cn.invoice_id JOIN contacts ct ON ct.id=cn.contact_id AND ct.tenant_id=cn.tenant_id WHERE cn.id=$1`,
        [id],
      )
    ).rows[0];
    if (!c) throw fail('CREDIT_NOTE_NOT_FOUND', 404, 'Credit note not found');
    const { applied, refunded, used } = await creditUsed(tx, 'credit_note', id);
    return {
      id: c.id,
      number: c.number,
      status: c.status,
      invoice: { id: c.invoice_id, number: c.invoice_number },
      contact: { id: c.contact_id, name: c.contact_name },
      date: c.d,
      reason: c.reason,
      lines: c.lines,
      totals: {
        net: String(c.net_total),
        vat: String(c.vat_total),
        ...(BigInt(c.wht_total) > 0n ? { wht: String(c.wht_total) } : {}),
        ...(BigInt(c.vat_withheld_total) > 0n ? { vatWithheld: String(c.vat_withheld_total) } : {}),
        total: String(c.total),
      },
      applied: applied.toString(),
      refunded: refunded.toString(),
      unapplied: c.status === 'issued' ? (BigInt(c.total) - used).toString() : '0',
    };
  }
  getCreditNote(tenantId: string, id: string) {
    return this.db.forTenant(tenantId, (tx) => this.creditNoteIn(tx, id));
  }

  // ----------------------------------------------------------------- ageing

  /** Says what an ageing report was narrowed to, for the exported copy. */
  async ageingFilters(tenantId: string, o: AgeingOptions) {
    const branch = o.branchId
      ? await this.db.forTenant(
          tenantId,
          async (tx) =>
            (await tx.query(`SELECT name FROM branches WHERE id=$1`, [o.branchId])).rows[0]
              ?.name as string | undefined,
        )
      : undefined;
    return [branch && `Branch: ${branch}`, o.currency && `Recorded in ${o.currency}`]
      .filter(Boolean)
      .join('. ');
  }

  async ageing(tenantId: string, asOf?: string, o: AgeingOptions = {}) {
    return this.db.forTenant(tenantId, async (tx) => {
      const date = asOf ?? this.today();
      const only = [date, o.branchId ?? null, o.currency ?? null];
      const inv = (
        await tx.query(
          `SELECT i.id, i.number, i.issue_date::text AS issued, i.contact_id, c.name AS contact_name, i.due_date::text AS due,
                  i.total - COALESCE((SELECT SUM(a.amount) FROM allocations a WHERE a.invoice_id=i.id AND a.created_at::date <= $1::date),0) AS outstanding
             FROM sales_invoices i JOIN contacts c ON c.id=i.contact_id AND c.tenant_id=i.tenant_id
            WHERE i.issued_at::date <= $1::date AND (i.status = 'issued' OR (i.status = 'cancelled' AND i.cancelled_at::date > $1::date))
              AND ($2::uuid IS NULL OR i.branch_id = $2) AND ($3::text IS NULL OR i.currency = $3)`,
          only,
        )
      ).rows;
      // Customer credit: money received or credited that has not been applied to an invoice.
      const RECEIPT = `($2::uuid IS NULL OR r.branch_id = $2) AND ($3::text IS NULL OR r.currency = $3)`;
      const NOTE = `($2::uuid IS NULL OR COALESCE(n.branch_id, i.branch_id) = $2) AND ($3::text IS NULL OR i.currency = $3)`;
      const credit = (
        await tx.query(
          `SELECT s.contact_id, c.name, SUM(s.amount - s.applied) AS credit FROM (
              SELECT r.contact_id, r.amount, COALESCE((SELECT SUM(a.amount) FROM allocations a WHERE a.source_type='receipt' AND a.source_id=r.id AND a.created_at::date <= $1::date),0) AS applied FROM receipts r WHERE r.status = 'posted' AND r.received_date <= $1::date AND ${RECEIPT}
              UNION ALL
              SELECT n.contact_id, n.total, COALESCE((SELECT SUM(a.amount) FROM allocations a WHERE a.source_type='credit_note' AND a.source_id=n.id AND a.created_at::date <= $1::date),0) FROM credit_notes n JOIN sales_invoices i ON i.id = n.invoice_id WHERE n.status='issued' AND n.issued_at::date <= $1::date AND ${NOTE}
              UNION ALL
              SELECT f.contact_id, 0, f.amount FROM refunds f WHERE f.side='customer' AND f.status='posted' AND f.refund_date <= $1::date
                 AND (($2::uuid IS NULL AND $3::text IS NULL)
                   OR EXISTS (SELECT 1 FROM receipts r WHERE f.source_type='receipt' AND r.id = f.source_id AND ${RECEIPT})
                   OR EXISTS (SELECT 1 FROM credit_notes n JOIN sales_invoices i ON i.id = n.invoice_id WHERE f.source_type='credit_note' AND n.id = f.source_id AND ${NOTE}))
           ) s JOIN contacts c ON c.id = s.contact_id GROUP BY s.contact_id, c.name HAVING SUM(s.amount - s.applied) <> 0`,
          only,
        )
      ).rows;
      return ageingReport(
        date,
        inv.map((x) => ({
          id: x.id,
          number: x.number,
          issued: x.issued,
          due: x.due,
          contactId: x.contact_id,
          name: x.contact_name,
          outstanding: BigInt(x.outstanding),
        })),
        credit.map((x) => ({ contactId: x.contact_id, name: x.name, credit: BigInt(x.credit) })),
        o,
      );
    });
  }

  // ------------------------------------------------------------------ Invoice Disputes (§5)

  setInvoiceDispute(a: Actor, id: string, input: { disputed: boolean; reason?: string }) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const inv = (
        await tx.query(`SELECT id, number, status FROM sales_invoices WHERE id = $1 FOR UPDATE`, [
          id,
        ])
      ).rows[0];
      if (!inv) throw fail('INVOICE_NOT_FOUND', 404, 'Invoice not found');
      if (inv.status === 'cancelled')
        throw fail('INVOICE_CANCELLED', 409, 'Cancelled invoices cannot be disputed');
      await tx.query(
        `UPDATE sales_invoices
            SET disputed = $2,
                dispute_reason = CASE WHEN $2 THEN $3 ELSE NULL END,
                disputed_at = CASE WHEN $2 THEN now() ELSE NULL END
          WHERE id = $1`,
        [id, input.disputed, input.reason ?? null],
      );
      await this.audit.record(tx, {
        module: 'accounting',
        action: input.disputed ? 'invoice_disputed' : 'invoice_dispute_resolved',
        category: 'financial',
        entityType: 'sales_invoice',
        entityId: id,
        summary: `${inv.number} ${input.disputed ? 'marked disputed' : 'dispute cleared'}`,
      });
      return {
        id,
        disputed: input.disputed,
        reason: input.disputed ? (input.reason ?? null) : null,
      };
    });
  }

  // ------------------------------------------------------------------ Non-Posting Sales Quotes & Proforma Invoices (§20 / TX206)

  listQuotes(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const rows = (
        await tx.query(
          `SELECT q.*, q.issue_date::text AS idate, q.valid_until::text AS vdate, c.name AS contact_name
             FROM sales_quotes q
             JOIN contacts c ON c.id = q.contact_id AND c.tenant_id = q.tenant_id
            ORDER BY q.issue_date DESC, q.created_at DESC
            LIMIT 200`,
        )
      ).rows;
      return {
        quotes: rows.map((q) => ({
          id: q.id as string,
          number: q.number as string,
          kind: q.kind as 'quote' | 'proforma',
          contactId: q.contact_id as string,
          contactName: q.contact_name as string,
          issueDate: q.idate as string,
          validUntil: q.vdate as string,
          currency: q.currency as string,
          lines: q.lines,
          subtotalKobo: String(q.subtotal_kobo),
          taxKobo: String(q.tax_kobo),
          totalKobo: String(q.total_kobo),
          notes: (q.notes as string | null) ?? null,
          status: q.status as string,
          convertedInvoiceId: (q.converted_invoice_id as string | null) ?? null,
        })),
      };
    });
  }

  createQuote(
    a: Actor,
    input: {
      kind: 'quote' | 'proforma';
      contactId: string;
      issueDate: string;
      validUntil: string;
      currency: string;
      notes?: string;
      lines: Array<{
        itemId?: string;
        description: string;
        quantity: string;
        unitPrice: string;
        taxRateBp: number;
      }>;
    },
  ) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const c = (
        await tx.query(`SELECT id, name FROM contacts WHERE id = $1 AND is_customer`, [
          input.contactId,
        ])
      ).rows[0];
      if (!c) throw fail('CUSTOMER_NOT_FOUND', 404, 'Customer not found');

      let subtotal = 0n;
      let tax = 0n;
      for (const l of input.lines) {
        const qtyMilli = BigInt(Math.round(Number(l.quantity) * 1000));
        const net = (BigInt(l.unitPrice) * qtyMilli + 500n) / 1000n;
        const vat = (net * BigInt(l.taxRateBp) + 5000n) / 10_000n;
        subtotal += net;
        tax += vat;
      }
      const total = subtotal + tax;
      const id = randomUUID();
      const prefix = input.kind === 'proforma' ? 'PRF-' : 'QTE-';
      const number = await this.nextNumber(tx, a.tenantId, `sales_${input.kind}`, prefix);

      // TX206: Non-posting operational record — ZERO journal entries created!
      await tx.query(
        `INSERT INTO sales_quotes
           (id, tenant_id, number, kind, contact_id, issue_date, valid_until, currency, lines,
            subtotal_kobo, tax_kobo, total_kobo, notes, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12,$13,$14)`,
        [
          id,
          a.tenantId,
          number,
          input.kind,
          input.contactId,
          input.issueDate,
          input.validUntil,
          input.currency,
          JSON.stringify(input.lines),
          subtotal.toString(),
          tax.toString(),
          total.toString(),
          input.notes ?? null,
          a.userId,
        ],
      );

      return {
        id,
        number,
        kind: input.kind,
        totalKobo: total.toString(),
        status: 'draft' as const,
      };
    });
  }

  updateQuoteStatus(a: Actor, id: string, status: 'sent' | 'accepted' | 'cancelled') {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const q = (
        await tx.query(`SELECT id, status FROM sales_quotes WHERE id = $1 FOR UPDATE`, [id])
      ).rows[0];
      if (!q) throw fail('QUOTE_NOT_FOUND', 404, 'Quote not found');
      if (q.status === 'converted')
        throw fail('ALREADY_CONVERTED', 409, 'Converted quotes cannot be changed');
      await tx.query(`UPDATE sales_quotes SET status = $2, updated_at = now() WHERE id = $1`, [
        id,
        status,
      ]);
      return { id, status };
    });
  }

  async convertQuoteToInvoice(a: Actor, id: string) {
    const q = await this.db.forTenant(a.tenantId, async (tx) => {
      const row = (await tx.query(`SELECT * FROM sales_quotes WHERE id = $1`, [id])).rows[0];
      if (!row) throw fail('QUOTE_NOT_FOUND', 404, 'Quote not found');
      if (row.status === 'converted')
        throw fail('ALREADY_CONVERTED', 409, 'This quote has already been converted to an invoice');
      if (row.status === 'cancelled')
        throw fail('QUOTE_CANCELLED', 409, 'Cancelled quotes cannot be converted');
      return row;
    });

    const lines = (
      q.lines as Array<{
        itemId?: string;
        description: string;
        quantity: string;
        unitPrice: string;
        taxRateBp: number;
      }>
    ).map((l) => ({
      itemId: l.itemId,
      description: l.description,
      quantity: l.quantity,
      unitPrice: l.unitPrice,
      discountBp: 0,
      taxRateBp: l.taxRateBp,
    }));

    const inv = await this.createDraft(a, {
      contactId: q.contact_id as string,
      issueDate: lagosDate(this.clock.now()),
      dueDate: lagosDate(this.clock.now()),
      notes: q.notes ? `${q.number}: ${q.notes}` : `Converted from ${q.number}`,
      lines: lines.map((l) => ({
        ...l,
        whtRateBp: 0,
      })),
    });

    await this.db.forTenant(a.tenantId, async (tx) => {
      await tx.query(
        `UPDATE sales_quotes SET status = 'converted', converted_invoice_id = $2, updated_at = now() WHERE id = $1`,
        [id, inv.id],
      );
    });

    return { quoteId: id, invoiceId: inv.id, status: 'converted' as const };
  }
}
