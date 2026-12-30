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
import { PostingEngine } from '../core/ledger/posting.engine.js';
import { DbService, type Tx } from '../db/db.service.js';
import { fail, lagosDate, nextNumber } from './shared.js';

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
  ) {}

  private async accountCodeByCodeOrKey(
    tx: Tx,
    code: string,
    fallbackKey?: string,
  ): Promise<string> {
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
              status: d.status as 'draft' | 'posted' | 'reversed',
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

  accrueFiling(a: Actor, id: string, input: z.infer<typeof accrueTaxFilingSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const f = (await tx.query(`SELECT * FROM tax_filings WHERE id = $1 FOR UPDATE`, [id]))
        .rows[0];
      if (!f) throw fail('TAX_FILING_NOT_FOUND', 404, 'Tax filing not found');
      if (f.accrual_entry_id) {
        throw fail(
          'ALREADY_ACCRUED',
          409,
          'This tax filing has already been accrued to the ledger',
        );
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
        sourceId: id,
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
        summary: `Accrued ${f.number} (${amount} kobo)`,
      });

      return { id, accrualEntryId: entry.id, assessedKobo: amount.toString() };
    });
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
    return this.db.forTenant(a.tenantId, async (tx) => {
      const calc = computeDeferredTax(
        BigInt(input.carryingAmountKobo),
        BigInt(input.taxBaseKobo),
        input.rateBp,
        input.basisType,
      );

      const id = randomUUID();
      let entryId: string | null = null;
      let status: 'draft' | 'posted' = 'draft';

      if (input.postToLedger && calc.amountKobo > 0n) {
        const expCode = await this.accountCodeByCodeOrKey(tx, '8102');
        const lines =
          calc.kind === 'liability'
            ? [
                // TX119: Dr 8102 Deferred tax expense / Cr 2603 Deferred tax liabilities
                { accountCode: expCode, debit: calc.amountKobo },
                {
                  accountCode: await this.accountCodeByCodeOrKey(tx, '2603'),
                  credit: calc.amountKobo,
                },
              ]
            : [
                // TX120: Dr 1902 Deferred tax assets / Cr 8102 Deferred tax benefit
                {
                  accountCode: await this.accountCodeByCodeOrKey(tx, '1902'),
                  debit: calc.amountKobo,
                },
                { accountCode: expCode, credit: calc.amountKobo },
              ];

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

      await this.audit.record(tx, {
        module: 'accounting',
        action: 'deferred_tax_recorded',
        category: 'financial',
        entityType: 'deferred_tax_item',
        entityId: id,
        summary: `Deferred tax ${calc.kind}: ${input.title} (${calc.amountKobo} kobo)`,
      });

      return {
        id,
        kind: calc.kind,
        temporaryDiffKobo: calc.temporaryDiffKobo.toString(),
        amountKobo: calc.amountKobo.toString(),
        status,
        entryId,
      };
    });
  }

  reverseDeferredTax(a: Actor, id: string, reason: string) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const d = (await tx.query(`SELECT * FROM deferred_tax_items WHERE id = $1 FOR UPDATE`, [id]))
        .rows[0];
      if (!d) throw fail('DEFERRED_TAX_NOT_FOUND', 404, 'Deferred tax item not found');
      if (d.status !== 'posted' || !d.entry_id) {
        throw fail('NOT_POSTED', 409, 'Only a posted deferred tax item can be reversed');
      }

      const rev = await this.posting.reverse(tx, a.tenantId, d.entry_id as string, {
        entryDate: lagosDate(this.clock.now()),
        memo: `Reversal of deferred tax (${d.title}): ${reason}`,
        postedBy: a.userId,
      });

      await tx.query(
        `UPDATE deferred_tax_items
            SET status = 'reversed', reversal_entry_id = $2, reversal_reason = $3
          WHERE id = $1`,
        [id, rev.id, reason],
      );

      return { id, status: 'reversed' as const, reversalEntryId: rev.id };
    });
  }

  // ------------------------------------------------------------------ NRS structured e-invoicing (AT53)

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

      const tenant = (await tx.query(`SELECT name FROM tenants WHERE id = $1`, [a.tenantId]))
        .rows[0];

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
          name: tenant?.name ?? 'Unknown',
          tin: null,
        },
        customer: {
          name: doc.contact_name,
          tin: doc.contact_tin ?? null,
        },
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
        action: 'fiscal_invoice_submitted',
        category: 'financial',
        entityType: 'fiscal_invoice_submission',
        entityId: id,
        summary: `NRS e-invoice ${irn} submitted for ${doc.number}`,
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
}
