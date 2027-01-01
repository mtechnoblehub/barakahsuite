import { createHash, randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  DEFERRED_TAX_CATEGORIES,
  TAX_FILING_TYPES,
  type DeferredTaxCategory,
  type TaxFilingType,
  type accrueTaxFilingSchema,
  type createDeferredTaxSchema,
  type createTaxFilingSchema,
  type markTaxFiledSchema,
  type recordFiscalResponseSchema,
  type submitFiscalInvoiceSchema,
  computeDeferredTax,
  computeTaxFromRateBp,
  computeTaxableProfit,
} from '@barakah/contracts';
import type { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { Clock } from '../common/clock.js';
import { EntryUndoRegistry, freshSource, type UndoEntry } from '../core/ledger/entry-undo.js';
import { PostingEngine } from '../core/ledger/posting.engine.js';
import { DbService, type Tx } from '../db/db.service.js';
import { PostingRequestsService } from './posting-requests.service.js';
import { accountNumbered, fail, lagosDate, nextNumber, onFramework } from './shared.js';
import { formatNaira } from '../notifications/format.js';

interface Actor {
  tenantId: string;
  userId: string;
}

/** Nigeria Tax Act 2025 compliance: tax calendar & CIT/levy accruals, deferred tax schedules, and NRS e-invoicing. */
@Injectable()
export class TaxComplianceService {
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(PostingEngine) private readonly posting: PostingEngine,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(Clock) private readonly clock: Clock,
    @Inject(PostingRequestsService) private readonly requests: PostingRequestsService,
    @Inject(EntryUndoRegistry) undo: EntryUndoRegistry,
  ) {
    undo.handle('tax_filing_accrual', { undo: (tx, _a, e) => this.undoAccrual(tx, e) });
    this.requests.handle(
      'tax_accrual',
      (tx, a, p: { id: string; input: z.infer<typeof accrueTaxFilingSchema> }) =>
        this.accrueFilingIn(tx, a, p.id, p.input),
    );
    this.requests.handle('deferred_tax', (tx, a, i: z.infer<typeof createDeferredTaxSchema>) =>
      this.createDeferredTaxIn(tx, a, i),
    );
  }

  private async accountCodeByCodeOrKey(
    tx: Tx,
    code: string,
    fallbackKey?: string,
  ): Promise<string> {
    if (!(await onFramework(tx))) return (await accountNumbered(tx, code)).code;
    const byCode = await tx.query(
      `SELECT code FROM accounts WHERE code = $1 AND is_active AND NOT COALESCE((flags->>'header')::boolean, false)`,
      [code],
    );
    if (byCode.rows[0]) return byCode.rows[0].code as string;
    if (fallbackKey) {
      const mapped = await tx.query(
        `SELECT a.code FROM account_mappings m
           JOIN accounts a ON a.id = m.account_id AND a.tenant_id = m.tenant_id
          WHERE m.key = $1`,
        [fallbackKey],
      );
      if (mapped.rows[0]) return mapped.rows[0].code as string;
    }
    throw fail(
      'ACCOUNT_MISSING',
      422,
      `Required tax account ${code} is not active in the chart of accounts`,
    );
  }

  overview(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const [filings, deferred, eInvoices] = await Promise.all([
        tx.query(
          `SELECT f.*, f.period_start::text AS ps, f.period_end::text AS pe, f.due_date::text AS dd
             FROM tax_filings f
            ORDER BY f.due_date DESC, f.created_at DESC
            LIMIT 100`,
        ),
        tx.query(
          `SELECT d.*, d.as_of_date::text AS ad
             FROM deferred_tax_items d
            ORDER BY d.as_of_date DESC, d.created_at DESC
            LIMIT 100`,
        ),
        tx.query(
          `SELECT e.*
             FROM fiscal_invoice_submissions e
            ORDER BY e.submitted_at DESC, e.created_at DESC
            LIMIT 100`,
        ),
      ]);

      let totalDtaKobo = 0n;
      let totalDtlKobo = 0n;
      for (const d of deferred.rows) {
        if (d.status !== 'posted') continue;
        const amt = BigInt(d.amount_kobo);
        if (d.kind === 'asset') totalDtaKobo += amt;
        else totalDtlKobo += amt;
      }

      return {
        filings: filings.rows.map((f) => {
          const t = f.tax_type as TaxFilingType;
          return {
            id: f.id as string,
            number: f.number as string,
            taxType: t,
            taxLabel: TAX_FILING_TYPES[t],
            authority: f.authority as string,
            periodLabel: f.period_label as string,
            periodStart: f.ps as string,
            periodEnd: f.pe as string,
            dueDate: f.dd as string,
            accountingProfitKobo:
              f.accounting_profit_kobo !== null ? String(f.accounting_profit_kobo) : null,
            taxAdjustmentsKobo: String(f.tax_adjustments_kobo ?? '0'),
            taxableProfitKobo:
              f.taxable_profit_kobo !== null ? String(f.taxable_profit_kobo) : null,
            rateBp: f.rate_bp !== null ? Number(f.rate_bp) : null,
            assessedKobo: String(f.assessed_kobo),
            status: f.status as 'draft' | 'accrued' | 'filed' | 'paid' | 'amended',
            filingReference: (f.filing_reference as string | null) ?? null,
            filedAt: f.filed_at ? new Date(f.filed_at as string).toISOString() : null,
            accrualEntryId: (f.accrual_entry_id as string | null) ?? null,
            notes: (f.notes as string | null) ?? null,
          };
        }),
        deferredTax: {
          totalAssetKobo: totalDtaKobo.toString(),
          totalLiabilityKobo: totalDtlKobo.toString(),
          items: deferred.rows.map((d) => {
            const cat = d.category as DeferredTaxCategory;
            return {
              id: d.id as string,
              asOfDate: d.ad as string,
              title: d.title as string,
              category: cat,
              categoryLabel: DEFERRED_TAX_CATEGORIES[cat],
              basisType: d.basis_type as 'asset' | 'liability',
              carryingAmountKobo: String(d.carrying_amount_kobo),
              taxBaseKobo: String(d.tax_base_kobo),
              temporaryDiffKobo: String(d.temporary_diff_kobo),
              rateBp: Number(d.rate_bp),
              kind: d.kind as 'asset' | 'liability',
              amountKobo: String(d.amount_kobo),
              status: d.status as 'draft' | 'posted' | 'reversed' | 'superseded',
              entryId: (d.entry_id as string | null) ?? null,
            };
          }),
        },
        fiscalInvoices: eInvoices.rows.map((e) => ({
          id: e.id as string,
          sourceType: e.source_type as 'sales_invoice' | 'credit_note' | 'debit_note',
          sourceId: e.source_id as string,
          sourceNumber: e.source_number as string,
          irn: e.irn as string,
          accessPoint: e.access_point as string,
          status: e.status as 'pending' | 'accepted' | 'rejected' | 'cancelled',
          attemptCount: Number(e.attempt_count),
          authorityReference: (e.authority_reference as string | null) ?? null,
          rejectionReason: (e.rejection_reason as string | null) ?? null,
          submittedAt: new Date(e.submitted_at as string).toISOString(),
          acceptedAt: e.accepted_at ? new Date(e.accepted_at as string).toISOString() : null,
        })),
      };
    });
  }

  // ------------------------------------------------------------------ tax filings & CIT/levy accrual

  async createFiling(a: Actor, input: z.infer<typeof createTaxFilingSchema>) {
    const id = await this.db.forTenant(a.tenantId, async (tx) => {
      const filingId = randomUUID();
      const number = await nextNumber(tx, a.tenantId, 'tax_filing', 'FIL-');

      const accProfit =
        input.accountingProfitKobo !== undefined ? BigInt(input.accountingProfitKobo) : null;
      const adjustments = BigInt(input.taxAdjustmentsKobo ?? '0');
      const taxableProfit =
        accProfit !== null ? computeTaxableProfit(accProfit, adjustments) : null;
      const assessed =
        input.assessedKobo !== undefined
          ? BigInt(input.assessedKobo)
          : taxableProfit !== null && input.rateBp !== undefined
            ? computeTaxFromRateBp(taxableProfit, input.rateBp)
            : 0n;

      await tx.query(
        `INSERT INTO tax_filings
           (id, tenant_id, number, tax_type, authority, period_label, period_start, period_end, due_date,
            accounting_profit_kobo, tax_adjustments_kobo, taxable_profit_kobo, rate_bp, assessed_kobo, notes, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
        [
          filingId,
          a.tenantId,
          number,
          input.taxType,
          input.authority,
          input.periodLabel,
          input.periodStart,
          input.periodEnd,
          input.dueDate,
          accProfit !== null ? accProfit.toString() : null,
          adjustments.toString(),
          taxableProfit !== null ? taxableProfit.toString() : null,
          input.rateBp ?? null,
          assessed.toString(),
          input.notes ?? null,
          a.userId,
        ],
      );

      await this.audit.record(tx, {
        module: 'accounting',
        action: 'tax_filing_created',
        category: 'financial',
        entityType: 'tax_filing',
        entityId: filingId,
        summary: `${TAX_FILING_TYPES[input.taxType]} filing ${number} (${input.periodLabel})`,
        changes: { assessedKobo: { from: null, to: assessed.toString() } },
      });

      return filingId;
    });
    const ov = await this.overview(a.tenantId);
    return ov.filings.find((f) => f.id === id)!;
  }

  async accrueFiling(a: Actor, id: string, input: z.infer<typeof accrueTaxFilingSchema>) {
    const f = await this.db.forTenant(
      a.tenantId,
      async (tx) =>
        (
          await tx.query(
            `SELECT number, tax_type, period_label, assessed_kobo FROM tax_filings WHERE id = $1`,
            [id],
          )
        ).rows[0],
    );
    if (!f) throw fail('TAX_FILING_NOT_FOUND', 404, 'Tax filing not found');
    return this.requests.submit(
      a,
      'tax_accrual',
      { id, input },
      {
        title: `${TAX_FILING_TYPES[f.tax_type as TaxFilingType]} ${f.number} (${f.period_label})`,
        amount: BigInt(f.assessed_kobo),
      },
    );
  }

  private async accrueFilingIn(
    tx: Tx,
    a: Actor,
    id: string,
    input: z.infer<typeof accrueTaxFilingSchema>,
  ) {
    const f = (await tx.query(`SELECT * FROM tax_filings WHERE id = $1 FOR UPDATE`, [id])).rows[0];
    if (!f) throw fail('TAX_FILING_NOT_FOUND', 404, 'Tax filing not found');
    if (f.accrual_entry_id) {
      throw fail('ALREADY_ACCRUED', 409, 'This tax filing has already been accrued to the ledger');
    }
    const amount = BigInt(f.assessed_kobo);
    if (amount <= 0n) {
      throw fail('ZERO_TAX_ASSESSED', 422, 'Cannot accrue a zero tax assessment');
    }

    let debitCode: string;
    let creditCode: string;
    if (f.tax_type === 'cit') {
      // TX116: Dr 8101 Current income tax expense / Cr 2206 Company income tax payable
      debitCode = await this.accountCodeByCodeOrKey(tx, '8101');
      creditCode = await this.accountCodeByCodeOrKey(tx, '2206', 'INCOME_TAX_PAYABLE');
    } else if (f.tax_type === 'development_levy') {
      // TX121: Dr 8104 Applicable development levy expense / Cr 2212 Applicable development levy payable
      debitCode = await this.accountCodeByCodeOrKey(tx, '8104', 'DEV_LEVY_EXPENSE');
      creditCode = await this.accountCodeByCodeOrKey(tx, '2212', 'DEV_LEVY_PAYABLE');
    } else {
      throw fail(
        'ACCRUAL_UNSUPPORTED',
        422,
        'Direct tax accrual applies to Company Income Tax (CIT) and Development Levy filings',
      );
    }

    const entry = await this.posting.post(tx, a.tenantId, {
      entryDate: input.date,
      sourceType: 'tax_filing_accrual',
      sourceId: await freshSource(tx, 'tax_filing_accrual', id),
      currency: 'NGN',
      memo: `${TAX_FILING_TYPES[f.tax_type as TaxFilingType]} accrual ${f.number} (${f.period_label})`,
      postedBy: a.userId,
      journalType: 'J25',
      lines: [
        { accountCode: debitCode, debit: amount },
        { accountCode: creditCode, credit: amount },
      ],
    });

    await tx.query(
      `UPDATE tax_filings
            SET accrual_entry_id = $2,
                status = CASE WHEN status = 'draft' THEN 'accrued' ELSE status END,
                updated_at = now()
          WHERE id = $1`,
      [id, entry.id],
    );

    await this.audit.record(tx, {
      module: 'accounting',
      action: 'tax_filing_accrued',
      category: 'financial',
      entityType: 'tax_filing',
      entityId: id,
      summary: `Accrued ${f.number} (${formatNaira(amount)})`,
    });

    return { id, accrualEntryId: entry.id, assessedKobo: amount.toString() };
  }

  /** The filing can be accrued again afterwards. A return already filed stays filed. */
  private async undoAccrual(tx: Tx, e: UndoEntry) {
    const f = await tx.query(
      `UPDATE tax_filings
          SET accrual_entry_id = NULL, status = CASE WHEN status = 'accrued' THEN 'draft' ELSE status END, updated_at = now()
        WHERE accrual_entry_id = $1`,
      [e.id],
    );
    if (!f.rowCount) throw fail('ALREADY_REVERSED', 409, 'This entry has already been reversed');
    return {};
  }

  markFiled(a: Actor, id: string, input: z.infer<typeof markTaxFiledSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const f = (await tx.query(`SELECT * FROM tax_filings WHERE id = $1 FOR UPDATE`, [id]))
        .rows[0];
      if (!f) throw fail('TAX_FILING_NOT_FOUND', 404, 'Tax filing not found');

      await tx.query(
        `UPDATE tax_filings
            SET status = 'filed',
                filing_reference = $2,
                filed_at = COALESCE($3::timestamptz, now()),
                updated_at = now()
          WHERE id = $1`,
        [id, input.filingReference, input.filedDate ? `${input.filedDate}T12:00:00Z` : null],
      );

      await this.audit.record(tx, {
        module: 'accounting',
        action: 'tax_filing_submitted',
        category: 'financial',
        entityType: 'tax_filing',
        entityId: id,
        summary: `Tax filing ${f.number} marked filed (${input.filingReference})`,
      });

      return { id, status: 'filed' as const, filingReference: input.filingReference };
    });
  }

  // ------------------------------------------------------------------ deferred tax (AT65, TX119-TX120)

  createDeferredTax(a: Actor, input: z.infer<typeof createDeferredTaxSchema>) {
    const run = () =>
      this.requests.submit(a, 'deferred_tax', input, {
        title: input.title,
        amount: computeDeferredTax(
          BigInt(input.carryingAmountKobo),
          BigInt(input.taxBaseKobo),
          input.rateBp,
          input.basisType,
        ).amountKobo,
      });
    // a working that does not reach the books needs nobody else
    return input.postToLedger
      ? run()
      : this.db.forTenant(a.tenantId, (tx) => this.createDeferredTaxIn(tx, a, input));
  }

  private async createDeferredTaxIn(
    tx: Tx,
    a: Actor,
    input: z.infer<typeof createDeferredTaxSchema>,
  ) {
    const calc = computeDeferredTax(
      BigInt(input.carryingAmountKobo),
      BigInt(input.taxBaseKobo),
      input.rateBp,
      input.basisType,
    );

    const id = randomUUID();
    let entryId: string | null = null;
    let status: 'draft' | 'posted' = 'draft';
    let movement = 0n;

    // The position is what is owed or recoverable in all; the books take only what changed since the last one.
    let earlier: Array<{ id: string }> = [];
    if (input.postToLedger) {
      await tx.query(
        `SELECT pg_advisory_xact_lock(hashtextextended('deferred_tax:' || current_setting('app.tenant_id'), 0))`,
      );
      const before = (
        await tx.query(
          `SELECT id, kind, amount_kobo, as_of_date::text AS d FROM deferred_tax_items
              WHERE status = 'posted' AND category = $1 AND lower(btrim(title)) = lower($2)`,
          [input.category, input.title.trim()],
        )
      ).rows;
      const later = before.find((x) => x.d > input.asOfDate);
      if (later)
        throw fail(
          'LATER_POSITION_EXISTS',
          409,
          `A position for this item is already recorded as at ${later.d}`,
        );
      const was = (kind: string) =>
        before.filter((x) => x.kind === kind).reduce((t, x) => t + BigInt(x.amount_kobo), 0n);
      const liability = (calc.kind === 'liability' ? calc.amountKobo : 0n) - was('liability');
      const asset = (calc.kind === 'asset' ? calc.amountKobo : 0n) - was('asset');
      const expense = liability - asset;
      movement = expense;
      const side = (accountCode: string, net: bigint) =>
        net > 0n ? { accountCode, debit: net } : { accountCode, credit: -net };
      const lines = [
        // TX119: Dr 8102 / Cr 2603. TX120: Dr 1902 / Cr 8102. A fall in either goes the other way
        ...(expense !== 0n ? [side(await this.accountCodeByCodeOrKey(tx, '8102'), expense)] : []),
        ...(liability !== 0n
          ? [side(await this.accountCodeByCodeOrKey(tx, '2603'), -liability)]
          : []),
        ...(asset !== 0n ? [side(await this.accountCodeByCodeOrKey(tx, '1902'), asset)] : []),
      ];
      if (lines.length) {
        const entry = await this.posting.post(tx, a.tenantId, {
          entryDate: input.asOfDate,
          sourceType: 'deferred_tax',
          sourceId: id,
          currency: 'NGN',
          memo: `Deferred tax ${calc.kind}: ${input.title}`,
          postedBy: a.userId,
          journalType: 'J25',
          lines,
        });
        entryId = entry.id;
      }
      earlier = before as Array<{ id: string }>;
      status = 'posted';
    }

    await tx.query(
      `INSERT INTO deferred_tax_items
           (id, tenant_id, as_of_date, title, category, basis_type, carrying_amount_kobo, tax_base_kobo,
            temporary_diff_kobo, rate_bp, kind, amount_kobo, status, entry_id, notes, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
      [
        id,
        a.tenantId,
        input.asOfDate,
        input.title,
        input.category,
        input.basisType,
        input.carryingAmountKobo,
        input.taxBaseKobo,
        calc.temporaryDiffKobo.toString(),
        input.rateBp,
        calc.kind,
        calc.amountKobo.toString(),
        status,
        entryId,
        input.notes ?? null,
        a.userId,
      ],
    );
    if (earlier.length)
      await tx.query(
        `UPDATE deferred_tax_items SET status = 'superseded', superseded_by = $1 WHERE id = ANY($2::uuid[])`,
        [id, earlier.map((x) => x.id)],
      );

    await this.audit.record(tx, {
      module: 'accounting',
      action: 'deferred_tax_recorded',
      category: 'financial',
      entityType: 'deferred_tax_item',
      entityId: id,
      summary: `Deferred tax ${calc.kind}: ${input.title} (${formatNaira(calc.amountKobo)})`,
    });

    return {
      id,
      kind: calc.kind,
      temporaryDiffKobo: calc.temporaryDiffKobo.toString(),
      amountKobo: calc.amountKobo.toString(),
      /** what this added to the year's tax charge; below zero when it took some away */
      movementKobo: movement.toString(),
      status,
      entryId,
    };
  }

  reverseDeferredTax(a: Actor, id: string, reason: string) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const d = (await tx.query(`SELECT * FROM deferred_tax_items WHERE id = $1 FOR UPDATE`, [id]))
        .rows[0];
      if (!d) throw fail('DEFERRED_TAX_NOT_FOUND', 404, 'Deferred tax item not found');
      if (d.status === 'superseded')
        throw fail('LATER_POSITION_EXISTS', 409, 'Reverse the later position for this item first');
      if (d.status !== 'posted')
        throw fail('NOT_POSTED', 409, 'Only a posted deferred tax item can be reversed');

      // a position that changed nothing has no entry to undo
      const rev = d.entry_id
        ? await this.posting.reverse(tx, a.tenantId, d.entry_id as string, {
            entryDate: lagosDate(this.clock.now()),
            memo: `Reversal of deferred tax (${d.title}): ${reason}`,
            postedBy: a.userId,
          })
        : null;

      await tx.query(
        `UPDATE deferred_tax_items
            SET status = 'reversed', reversal_entry_id = $2, reversal_reason = $3
          WHERE id = $1`,
        [id, rev?.id ?? null, reason],
      );
      // the position before it counts again
      await tx.query(
        `UPDATE deferred_tax_items SET status = 'posted', superseded_by = NULL WHERE superseded_by = $1`,
        [id],
      );

      return { id, status: 'reversed' as const, reversalEntryId: rev?.id ?? null };
    });
  }

  // ------------------------------------------------------------------ NRS structured e-invoicing (AT53)

  /**
   * Prepares the structured invoice and keeps it. Nothing is sent: that needs an NRS access point provider, which the
   * platform does not have yet. What the authority answers is recorded by hand with recordFiscalResponse.
   */
  submitFiscalInvoice(a: Actor, input: z.infer<typeof submitFiscalInvoiceSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      // Load source document (sales_invoice or credit_note)
      let doc: {
        number: string;
        status: string;
        issue_d: string;
        subtotal: string;
        tax_total: string;
        total: string;
        contact_name: string;
        contact_tin: string | null;
      } | null = null;

      if (input.sourceType === 'sales_invoice' || input.sourceType === 'debit_note') {
        const r = await tx.query(
          `SELECT i.number, i.status, i.issue_date::text AS issue_d,
                  i.net_total AS subtotal, i.vat_total AS tax_total, i.total,
                  c.name AS contact_name, c.tax_id AS contact_tin
             FROM sales_invoices i
             JOIN contacts c ON c.id = i.contact_id AND c.tenant_id = i.tenant_id
            WHERE i.id = $1`,
          [input.sourceId],
        );
        doc = r.rows[0] ?? null;
      } else {
        const r = await tx.query(
          `SELECT n.number, n.status, n.issue_date::text AS issue_d,
                  n.net_total AS subtotal, n.vat_total AS tax_total, n.total,
                  c.name AS contact_name, c.tax_id AS contact_tin
             FROM credit_notes n
             JOIN contacts c ON c.id = n.contact_id AND c.tenant_id = n.tenant_id
            WHERE n.id = $1`,
          [input.sourceId],
        );
        doc = r.rows[0] ?? null;
      }

      if (!doc) throw fail('SOURCE_DOCUMENT_NOT_FOUND', 404, 'Source invoice or note not found');
      if (doc.status !== 'issued') {
        throw fail(
          'DOCUMENT_NOT_ISSUED',
          409,
          'Only an issued invoice or credit/debit note can be submitted to NRS e-invoicing',
        );
      }

      const tenant = (
        await tx.query(
          `SELECT t.name, s.tax_id FROM tenants t JOIN tenant_settings s ON s.tenant_id = t.id WHERE t.id = $1`,
          [a.tenantId],
        )
      ).rows[0];
      if (!tenant?.tax_id)
        throw fail(
          'COMPANY_TAX_ID_REQUIRED',
          422,
          'Add the company’s tax identification number in Company settings first. An e-invoice is not valid without it',
        );
      const lines =
        input.sourceType === 'credit_note'
          ? ((await tx.query(`SELECT lines FROM credit_notes WHERE id = $1`, [input.sourceId]))
              .rows[0]?.lines as Array<Record<string, unknown>>)
          : (
              await tx.query(
                `SELECT description, quantity_milli AS "quantityMilli", unit_price AS "unitPrice", tax_rate_bp AS "taxRateBp", net, vat, total
                   FROM sales_invoice_lines WHERE invoice_id = $1 ORDER BY line_no`,
                [input.sourceId],
              )
            ).rows;

      // Deterministic IRN tied to (tenantId, sourceType, sourceId) so retries never duplicate fiscal invoices (AT53)
      const hash = createHash('sha256')
        .update(`${a.tenantId}:${input.sourceType}:${input.sourceId}`)
        .digest('hex')
        .slice(0, 10)
        .toUpperCase();
      const irn = `${doc.number.replace(/[^A-Z0-9-]/gi, '')}-${hash}`;

      const payload = {
        schemaVersion: 'NRS-EINVOICE-2025-1.0',
        irn,
        documentType: input.sourceType,
        documentNumber: doc.number,
        issueDate: doc.issue_d,
        currency: 'NGN',
        supplier: {
          name: tenant.name as string,
          tin: tenant.tax_id as string,
        },
        customer: {
          name: doc.contact_name,
          tin: doc.contact_tin ?? null,
        },
        lines: (lines ?? []).map((l) => ({
          description: String(l.description ?? ''),
          quantityMilli: String(l.quantityMilli),
          unitPriceKobo: String(l.unitPrice),
          taxRateBp: Number(l.taxRateBp ?? 0),
          netKobo: String(l.net),
          taxKobo: String(l.vat),
          totalKobo: String(l.total),
        })),
        totalsKobo: {
          subtotal: String(doc.subtotal),
          tax: String(doc.tax_total),
          total: String(doc.total),
        },
      };

      const existing = (
        await tx.query(
          `SELECT * FROM fiscal_invoice_submissions
            WHERE source_type = $1 AND source_id = $2 FOR UPDATE`,
          [input.sourceType, input.sourceId],
        )
      ).rows[0];

      if (existing) {
        if (existing.status === 'accepted') {
          // Idempotent replay: return existing accepted submission without duplicating
          return {
            id: existing.id as string,
            irn: existing.irn as string,
            status: 'accepted' as const,
            attemptCount: Number(existing.attempt_count),
            authorityReference: existing.authority_reference as string | null,
            replayed: true,
          };
        }
        if (existing.status === 'pending') {
          return {
            id: existing.id as string,
            irn: existing.irn as string,
            status: 'pending' as const,
            attemptCount: Number(existing.attempt_count),
            authorityReference: null,
            replayed: true,
          };
        }
        // Retry a previously rejected submission in-place, preserving IRN and source ID (AT53)
        const nextAttempt = Number(existing.attempt_count) + 1;
        await tx.query(
          `UPDATE fiscal_invoice_submissions
              SET status = 'pending',
                  attempt_count = $2,
                  access_point = $3,
                  payload = $4::jsonb,
                  rejection_reason = NULL,
                  submitted_at = now(),
                  updated_at = now()
            WHERE id = $1`,
          [existing.id, nextAttempt, input.accessPoint, JSON.stringify(payload)],
        );

        await this.audit.record(tx, {
          module: 'accounting',
          action: 'fiscal_invoice_retried',
          category: 'financial',
          entityType: 'fiscal_invoice_submission',
          entityId: existing.id as string,
          summary: `NRS e-invoice ${existing.irn} retried (attempt #${nextAttempt})`,
        });

        return {
          id: existing.id as string,
          irn: existing.irn as string,
          status: 'pending' as const,
          attemptCount: nextAttempt,
          authorityReference: null,
          replayed: false,
        };
      }

      const id = randomUUID();
      await tx.query(
        `INSERT INTO fiscal_invoice_submissions
           (id, tenant_id, source_type, source_id, source_number, irn, access_point, payload, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9)`,
        [
          id,
          a.tenantId,
          input.sourceType,
          input.sourceId,
          doc.number,
          irn,
          input.accessPoint,
          JSON.stringify(payload),
          a.userId,
        ],
      );

      await this.audit.record(tx, {
        module: 'accounting',
        action: 'fiscal_invoice_prepared',
        category: 'financial',
        entityType: 'fiscal_invoice_submission',
        entityId: id,
        summary: `E-invoice ${irn} prepared for ${doc.number}`,
      });

      return {
        id,
        irn,
        status: 'pending' as const,
        attemptCount: 1,
        authorityReference: null,
        replayed: false,
      };
    });
  }

  recordFiscalResponse(a: Actor, id: string, input: z.infer<typeof recordFiscalResponseSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const cur = (
        await tx.query(`SELECT * FROM fiscal_invoice_submissions WHERE id = $1 FOR UPDATE`, [id])
      ).rows[0];
      if (!cur)
        throw fail('FISCAL_SUBMISSION_NOT_FOUND', 404, 'Fiscal invoice submission not found');
      if (cur.status === 'accepted') {
        throw fail('ALREADY_ACCEPTED', 409, 'This fiscal invoice has already been accepted');
      }

      await tx.query(
        `UPDATE fiscal_invoice_submissions
            SET status = $2,
                authority_reference = $3,
                rejection_reason = $4,
                accepted_at = CASE WHEN $2 = 'accepted' THEN now() ELSE NULL END,
                updated_at = now()
          WHERE id = $1`,
        [id, input.status, input.authorityReference ?? null, input.rejectionReason ?? null],
      );

      await this.audit.record(tx, {
        module: 'accounting',
        action: `fiscal_invoice_${input.status}`,
        category: 'financial',
        entityType: 'fiscal_invoice_submission',
        entityId: id,
        summary:
          input.status === 'accepted'
            ? `NRS e-invoice ${cur.irn} accepted (${input.authorityReference})`
            : `NRS e-invoice ${cur.irn} rejected: ${input.rejectionReason}`,
      });

      return {
        id,
        irn: cur.irn as string,
        status: input.status,
        attemptCount: Number(cur.attempt_count),
        authorityReference: input.authorityReference ?? null,
        rejectionReason: input.rejectionReason ?? null,
      };
    });
  }

  /** Detailed VAT & WHT registers (Receivable, Payable, Received, Paid) for Tax Compliance & NRS. */
  registers(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const [invoices, bills, supplierWht, taxPmts, refunds, dividendWht, ledger] =
        await Promise.all([
          tx.query(
            `SELECT i.id, i.number, i.issue_date::text AS d, c.name AS party,
                  i.total, i.vat_total, i.wht_total, i.vat_withheld, i.vat_withheld_total,
                  COALESCE((SELECT SUM(a.amount) FROM allocations a WHERE a.tenant_id = i.tenant_id AND a.invoice_id = i.id), 0) AS paid_amount
             FROM sales_invoices i
             JOIN contacts c ON c.id = i.contact_id
            WHERE i.status = 'issued'
              AND (i.vat_total > 0 OR i.wht_total > 0 OR i.vat_withheld_total > 0)
            ORDER BY i.issue_date DESC, i.created_at DESC
            LIMIT 200`,
          ),
          tx.query(
            `SELECT b.id, COALESCE(b.number, b.supplier_ref, 'BILL') AS number,
                  b.bill_date::text AS d, c.name AS party,
                  b.total, b.vat_total,
                  COALESCE((SELECT SUM(a.amount) FROM payables_allocations a WHERE a.tenant_id = b.tenant_id AND a.bill_id = b.id), 0) AS paid_amount
             FROM bills b
             JOIN contacts c ON c.id = b.contact_id
            WHERE b.status = 'posted' AND b.vat_total > 0
            ORDER BY b.bill_date DESC, b.created_at DESC
            LIMIT 200`,
          ),
          tx.query(
            `SELECT p.id, p.number, p.payment_date::text AS d, c.name AS party,
                  p.wht_total, p.reference
             FROM supplier_payments p
             JOIN contacts c ON c.id = p.contact_id
            WHERE p.status = 'posted' AND p.wht_total > 0
            ORDER BY p.payment_date DESC, p.created_at DESC
            LIMIT 200`,
          ),
          tx.query(
            `SELECT t.id, t.number, t.tax, t.paid_date::text AS d, t.period,
                  t.amount, t.settled, t.reference, t.method
             FROM tax_payments t
            WHERE t.status = 'posted' AND t.tax IN ('vat', 'wht')
            ORDER BY t.paid_date DESC, t.created_at DESC
            LIMIT 200`,
          ),
          tx.query(
            `SELECT t.id, t.number, t.source, t.received_date::text AS d, t.period, t.amount, t.reference
             FROM tax_refunds t
            WHERE t.status = 'posted'
              AND t.source IN ('VAT_INPUT', 'VAT_WITHHELD', 'VAT_OUTPUT', 'WHT_RECEIVABLE', 'WHT_PAYABLE')
            ORDER BY t.received_date DESC, t.created_at DESC
            LIMIT 200`,
          ),
          tx.query(
            `SELECT o.id, o.number, o.entry_date::text AS d, o.person, o.wht
             FROM owner_entries o
            WHERE o.status = 'posted' AND o.wht > 0
            ORDER BY o.entry_date DESC, o.created_at DESC
            LIMIT 200`,
          ),
          tx.query(
            `SELECT m.key, COALESCE(SUM(l.debit - l.credit), 0) AS net
             FROM account_mappings m
             LEFT JOIN journal_lines l ON l.account_id = m.account_id AND l.tenant_id = m.tenant_id
            WHERE m.key = ANY($1::text[])
            GROUP BY m.key`,
            [['VAT_INPUT', 'VAT_WITHHELD', 'VAT_OUTPUT', 'WHT_RECEIVABLE', 'WHT_PAYABLE']],
          ),
        ]);

      const netMap = new Map(ledger.rows.map((r) => [r.key as string, BigInt(r.net)]));
      const pos = (v: bigint) => (v > 0n ? v : 0n).toString();

      type Row = {
        id: string;
        date: string;
        number: string;
        party: string;
        sourceType:
          | 'invoice'
          | 'bill'
          | 'supplier_payment'
          | 'tax_payment'
          | 'tax_refund'
          | 'owner_entry';
        sourceId: string;
        amountKobo: string;
        status: string;
        note: string | null;
      };

      const vatReceivable: Row[] = [];
      const vatPayable: Row[] = [];
      const vatReceived: Row[] = [];
      const vatPaid: Row[] = [];
      const whtReceivable: Row[] = [];
      const whtPayable: Row[] = [];
      const whtReceived: Row[] = [];
      const whtPaid: Row[] = [];

      for (const inv of invoices.rows) {
        const total = BigInt(inv.total);
        const paid = BigInt(inv.paid_amount);
        const isPaid = total - paid <= 0n;
        const status = isPaid ? 'paid' : paid > 0n ? 'partially_paid' : 'open';
        const vat = BigInt(inv.vat_total ?? 0);
        const wht = BigInt(inv.wht_total ?? 0);
        const vatWh = BigInt(inv.vat_withheld_total ?? 0);

        if (vatWh > 0n) {
          vatReceivable.push({
            id: `inv-vwh-${inv.id}`,
            date: inv.d as string,
            number: (inv.number as string) || 'INV',
            party: inv.party as string,
            sourceType: 'invoice',
            sourceId: inv.id as string,
            amountKobo: vatWh.toString(),
            status,
            note: 'VAT withheld by customer',
          });
        }
        if (vat > 0n && !inv.vat_withheld) {
          if (isPaid) {
            vatReceived.push({
              id: `inv-vrec-${inv.id}`,
              date: inv.d as string,
              number: (inv.number as string) || 'INV',
              party: inv.party as string,
              sourceType: 'invoice',
              sourceId: inv.id as string,
              amountKobo: vat.toString(),
              status: 'paid',
              note: 'Output VAT collected on paid invoice',
            });
          } else {
            vatPayable.push({
              id: `inv-vpay-${inv.id}`,
              date: inv.d as string,
              number: (inv.number as string) || 'INV',
              party: inv.party as string,
              sourceType: 'invoice',
              sourceId: inv.id as string,
              amountKobo: vat.toString(),
              status,
              note: 'Output VAT on issued invoice',
            });
          }
        }
        if (wht > 0n) {
          if (isPaid) {
            whtReceived.push({
              id: `inv-wrec-${inv.id}`,
              date: inv.d as string,
              number: (inv.number as string) || 'INV',
              party: inv.party as string,
              sourceType: 'invoice',
              sourceId: inv.id as string,
              amountKobo: wht.toString(),
              status: 'paid',
              note: 'WHT credit on settled invoice',
            });
          } else {
            whtReceivable.push({
              id: `inv-wrecv-${inv.id}`,
              date: inv.d as string,
              number: (inv.number as string) || 'INV',
              party: inv.party as string,
              sourceType: 'invoice',
              sourceId: inv.id as string,
              amountKobo: wht.toString(),
              status,
              note: 'WHT withheld by customer',
            });
          }
        }
      }

      for (const b of bills.rows) {
        const total = BigInt(b.total);
        const paid = BigInt(b.paid_amount);
        const isPaid = total - paid <= 0n;
        const status = isPaid ? 'paid' : paid > 0n ? 'partially_paid' : 'open';
        const vat = BigInt(b.vat_total ?? 0);
        if (vat <= 0n) continue;
        if (isPaid) {
          vatPaid.push({
            id: `bill-vpaid-${b.id}`,
            date: b.d as string,
            number: b.number as string,
            party: b.party as string,
            sourceType: 'bill',
            sourceId: b.id as string,
            amountKobo: vat.toString(),
            status: 'paid',
            note: 'Input VAT paid on supplier bill',
          });
        } else {
          vatReceivable.push({
            id: `bill-vrecv-${b.id}`,
            date: b.d as string,
            number: b.number as string,
            party: b.party as string,
            sourceType: 'bill',
            sourceId: b.id as string,
            amountKobo: vat.toString(),
            status,
            note: 'Input VAT claimable on supplier bill',
          });
        }
      }

      for (const sp of supplierWht.rows) {
        const wht = BigInt(sp.wht_total ?? 0);
        if (wht <= 0n) continue;
        whtPayable.push({
          id: `sp-wpay-${sp.id}`,
          date: sp.d as string,
          number: (sp.number as string) || 'PAY',
          party: sp.party as string,
          sourceType: 'supplier_payment',
          sourceId: sp.id as string,
          amountKobo: wht.toString(),
          status: 'posted',
          note: (sp.reference as string | null) ?? 'WHT deducted from supplier payment',
        });
      }

      for (const tp of taxPmts.rows) {
        const amt = BigInt(tp.settled ?? tp.amount ?? 0);
        if (amt <= 0n) continue;
        const row: Row = {
          id: `tp-${tp.id}`,
          date: tp.d as string,
          number: tp.number as string,
          party: 'NRS / Tax Authority',
          sourceType: 'tax_payment',
          sourceId: tp.id as string,
          amountKobo: amt.toString(),
          status: 'paid',
          note:
            [
              tp.period ? `Period: ${tp.period}` : null,
              tp.reference ? `Ref: ${tp.reference}` : null,
            ]
              .filter(Boolean)
              .join(' · ') || 'Tax remittance',
        };
        if (tp.tax === 'vat') vatPaid.push(row);
        else if (tp.tax === 'wht') whtPaid.push(row);
      }

      for (const t of refunds.rows)
        ((t.source as string).startsWith('VAT') ? vatReceived : whtReceived).push({
          id: `tr-${t.id}`,
          date: t.d as string,
          number: t.number as string,
          party: 'NRS / Tax Authority',
          sourceType: 'tax_refund',
          sourceId: t.id as string,
          amountKobo: String(t.amount),
          status: 'paid',
          note: ['Refund', t.period && `Period: ${t.period}`, t.reference && `Ref: ${t.reference}`]
            .filter(Boolean)
            .join(' · '),
        });
      for (const o of dividendWht.rows)
        whtPayable.push({
          id: `own-wpay-${o.id}`,
          date: o.d as string,
          number: o.number as string,
          party: (o.person as string | null) ?? 'Shareholders',
          sourceType: 'owner_entry',
          sourceId: o.id as string,
          amountKobo: String(o.wht),
          status: 'posted',
          note: 'WHT kept back from a dividend',
        });

      const sum = (rows: Row[]) =>
        rows.reduce((acc, r) => acc + BigInt(r.amountKobo), 0n).toString();

      const vatInputNet = (netMap.get('VAT_INPUT') ?? 0n) + (netMap.get('VAT_WITHHELD') ?? 0n);
      const vatOutputNet = -(netMap.get('VAT_OUTPUT') ?? 0n);
      const whtRecvNet = netMap.get('WHT_RECEIVABLE') ?? 0n;
      const whtPayNet = -(netMap.get('WHT_PAYABLE') ?? 0n);

      return {
        vatReceivable: {
          totalKobo: sum(vatReceivable),
          ledgerBalanceKobo: pos(vatInputNet),
          items: vatReceivable,
        },
        vatPayable: {
          totalKobo: sum(vatPayable),
          ledgerBalanceKobo: pos(vatOutputNet),
          items: vatPayable,
        },
        vatReceived: {
          totalKobo: sum(vatReceived),
          items: vatReceived,
        },
        vatPaid: {
          totalKobo: sum(vatPaid),
          items: vatPaid,
        },
        whtReceivable: {
          totalKobo: sum(whtReceivable),
          ledgerBalanceKobo: pos(whtRecvNet),
          items: whtReceivable,
        },
        whtPayable: {
          totalKobo: sum(whtPayable),
          ledgerBalanceKobo: pos(whtPayNet),
          items: whtPayable,
        },
        whtReceived: {
          totalKobo: sum(whtReceived),
          items: whtReceived,
        },
        whtPaid: {
          totalKobo: sum(whtPaid),
          items: whtPaid,
        },
      };
    });
  }
}
