import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import PDFDocument from 'pdfkit';
import {
  ACCOUNTING_FRAMEWORKS,
  JOURNAL_TYPES,
  VOUCHER_CATEGORIES,
  type AccountingFramework,
  type JournalType,
  type VoucherCategory,
  type completeProductionSchema,
  type linkAcquisitionSchema,
  type createAcquisitionSchema,
  type createIas19ScheduleSchema,
  type createIntangibleProjectSchema,
  type createInvestmentPropertySchema,
  type createProductionBatchSchema,
  type createSnapshotSchema,
  type disposeIntangibleSchema,
  type intangibleAmortiseSchema,
  type intangibleSpendSchema,
  type productionOverheadSchema,
  type restateSnapshotSchema,
  type revalueInvestmentPropertySchema,
  type transitionIntangibleSchema,
  type upsertIas29IndexSchema,
  computeGoodwill,
  toMilli,
} from '@barakah/contracts';
import type { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import {
  addRegisterEvent,
  EntryUndoRegistry,
  freshSource,
  hasRegisterEvent,
  undoRegisterEvent,
  usedSince,
  type UndoActor,
  type UndoEntry,
} from '../core/ledger/entry-undo.js';
import { PostingEngine } from '../core/ledger/posting.engine.js';
import { DbService, type Tx } from '../db/db.service.js';
import { InventoryService, type InventoryActor } from '../inventory/inventory.service.js';
import { StatementsService } from '../reports/statements.service.js';
import { PostingRequestsService } from './posting-requests.service.js';
import { accountNumbered, bankCodeFor, fail, nextNumber } from './shared.js';
import { formatNaira } from '../notifications/format.js';

interface Actor {
  tenantId: string;
  userId: string;
}

const VOUCHER_TYPES_BY_CATEGORY: Record<VoucherCategory, JournalType[]> = {
  receipt: ['J07', 'J09'],
  payment: ['J08', 'J10'],
  contra: ['J11'],
  journal: ['J01', 'J19', 'J20', 'J21', 'J44', 'J47', 'J49', 'J51', 'J52'],
  credit_debit: ['J04', 'J06'],
  petty_cash: ['J08'],
  revaluation: ['J24', 'J46'],
  write_off: ['J40'],
  period_close: ['J23'],
  opening: ['J02', 'J48'],
};

function categoryForJournalType(jt: string, sourceType?: string | null): VoucherCategory {
  if (sourceType && sourceType.startsWith('petty_cash')) return 'petty_cash';
  for (const [cat, codes] of Object.entries(VOUCHER_TYPES_BY_CATEGORY)) {
    if (cat === 'petty_cash') continue;
    if (codes.includes(jt as JournalType)) return cat as VoucherCategory;
  }
  return 'journal';
}

function formatKoboNaira(kobo: bigint): string {
  const neg = kobo < 0n;
  const abs = neg ? -kobo : kobo;
  const whole = abs / 100n;
  const dec = String(abs % 100n).padStart(2, '0');
  return `${neg ? '-' : ''}NGN ${whole.toLocaleString('en-US')}.${dec}`;
}

/**
 * Accounting Module v2.0 Completion (Phase 22):
 * Voucher Workspace + PDF vouchers, OCI Statement, Report Snapshots & Restatements (AT69),
 * Manufacturing/WIP batches (AT60), Intangible R&D schedule (AT63), and Group Goodwill (IFRS 3).
 */
@Injectable()
export class V2ExtrasService {
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(PostingEngine) private readonly posting: PostingEngine,
    @Inject(StatementsService) private readonly statements: StatementsService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(InventoryService) private readonly inventory: InventoryService,
    @Inject(PostingRequestsService) private readonly requests: PostingRequestsService,
    @Inject(EntryUndoRegistry) undo: EntryUndoRegistry,
  ) {
    undo.handle('production_overhead', {
      can: hasRegisterEvent,
      undo: (tx, _a, e) => this.undoOverhead(tx, e),
    });
    undo.handle(['stock_entry', 'production_complete'], {
      can: async (tx, e) => Boolean(await this.batchOf(tx, e)),
      undo: (tx, a, e, on) => this.undoBatchEntry(tx, a, e, on.date),
    });
    undo.handle(['intangible_spend', 'intangible_amortisation'], {
      can: hasRegisterEvent,
      undo: (tx, _a, e) => this.undoIntangible(tx, e),
    });
    this.requests.handle('acquisition', (tx, a, i: z.infer<typeof createAcquisitionSchema>) =>
      this.recordAcquisitionIn(tx, a, i),
    );
    this.requests.handle(
      'acquisition_link',
      (tx, a, p: { id: string; input: z.infer<typeof linkAcquisitionSchema> }) =>
        this.linkAcquisitionIn(tx, a, p.id, p.input),
    );
  }

  private async resolveBankCode(tx: Tx, bankAccountId?: string): Promise<string> {
    const bankCode = await bankCodeFor(tx, 'bank_transfer', bankAccountId);
    if (bankCode) return bankCode;
    const def = (
      await tx.query(
        `SELECT a.code FROM account_mappings m
           JOIN accounts a ON a.id = m.account_id AND a.tenant_id = m.tenant_id
          WHERE m.key = 'BANK_DEFAULT'`,
      )
    ).rows[0];
    if (!def) throw fail('BANK_ACCOUNT_MISSING', 422, 'No default bank account found');
    return def.code as string;
  }

  // ------------------------------------------------------------------ Voucher Workspace & PDF (§4)

  listVouchers(tenantId: string, category?: VoucherCategory) {
    return this.db.forTenant(tenantId, async (tx) => {
      const types =
        category && category !== 'petty_cash' ? VOUCHER_TYPES_BY_CATEGORY[category] : null;
      const pettyOnly = category === 'petty_cash';
      const rows = (
        await tx.query(
          `SELECT je.id, je.entry_no, je.entry_date::text AS d, je.memo, je.source_type,
                  COALESCE(je.journal_type, default_journal_type(je.source_type, je.reversal_of_id IS NOT NULL)) AS jt,
                  u.name AS posted_by_name,
                  COALESCE(SUM(jl.debit), 0) AS total_kobo
             FROM journal_entries je
             JOIN journal_lines jl ON jl.entry_id = je.id AND jl.tenant_id = je.tenant_id
             LEFT JOIN users u ON u.id = je.posted_by
            WHERE ($2::boolean = false OR je.source_type LIKE 'petty_cash%')
              AND ($1::text[] IS NULL OR COALESCE(je.journal_type, default_journal_type(je.source_type, je.reversal_of_id IS NOT NULL)) = ANY($1::text[]))
            GROUP BY je.id, u.name
            ORDER BY je.entry_date DESC, je.entry_no DESC
            LIMIT 100`,
          [types, pettyOnly],
        )
      ).rows;

      return {
        categories: VOUCHER_CATEGORIES,
        vouchers: rows.map((r) => {
          const jt = r.jt as JournalType;
          const cat = categoryForJournalType(jt, r.source_type as string | null);
          return {
            entryId: r.id as string,
            entryNo: Number(r.entry_no),
            voucherNumber: `VCH-${String(r.entry_no).padStart(6, '0')}`,
            date: r.d as string,
            journalType: jt,
            journalTypeLabel: JOURNAL_TYPES[jt] ?? jt,
            category: cat,
            categoryLabel: VOUCHER_CATEGORIES[cat],
            memo: r.memo as string,
            totalKobo: String(r.total_kobo),
            postedBy: (r.posted_by_name as string | null) ?? null,
          };
        }),
      };
    });
  }

  async voucherPdf(
    tenantId: string,
    entryId: string,
  ): Promise<{ filename: string; buffer: Buffer }> {
    const data = await this.db.forTenant(tenantId, async (tx) => {
      const tenant = (await tx.query(`SELECT name FROM tenants WHERE id = $1`, [tenantId])).rows[0];
      const je = (
        await tx.query(
          `SELECT je.id, je.entry_no, je.entry_date::text AS d, je.memo, je.source_type, je.posted_at,
                  COALESCE(je.journal_type, default_journal_type(je.source_type, je.reversal_of_id IS NOT NULL)) AS jt,
                  u.name AS posted_by_name
             FROM journal_entries je
             LEFT JOIN users u ON u.id = je.posted_by
            WHERE je.id = $1`,
          [entryId],
        )
      ).rows[0];
      if (!je) throw fail('VOUCHER_NOT_FOUND', 404, 'Posted journal voucher not found');

      const lines = (
        await tx.query(
          `SELECT a.code, a.name, jl.debit, jl.credit, jl.memo
             FROM journal_lines jl
             JOIN accounts a ON a.id = jl.account_id AND a.tenant_id = jl.tenant_id
            WHERE jl.entry_id = $1
            ORDER BY jl.debit DESC, a.code ASC`,
          [entryId],
        )
      ).rows;

      return { company: (tenant?.name as string) ?? 'Company', je, lines };
    });

    const jt = data.je.jt as JournalType;
    const cat = categoryForJournalType(jt);
    const vchNo = `VCH-${String(data.je.entry_no).padStart(6, '0')}`;

    const buffer = await new Promise<Buffer>((resolve, reject) => {
      const doc = new PDFDocument({ size: 'A4', margin: 48 });
      const chunks: Buffer[] = [];
      doc.on('data', (c: Buffer) => chunks.push(c));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      doc.fontSize(16).text(data.company, { align: 'left' });
      doc.fontSize(12).text(`${VOUCHER_CATEGORIES[cat]} (${vchNo})`, { align: 'left' });
      doc.moveDown(0.5);
      doc
        .fontSize(9)
        .text(
          `Date: ${data.je.d}   |   Journal Type: ${jt} (${JOURNAL_TYPES[jt] ?? jt})   |   Posted By: ${data.je.posted_by_name ?? 'System'}`,
        );
      doc.text(`Narration: ${data.je.memo}`);
      doc.moveDown(1);

      let totalDr = 0n;
      let totalCr = 0n;
      doc
        .fontSize(9)
        .text('Account                                       Debit                 Credit');
      doc
        .moveTo(48, doc.y + 2)
        .lineTo(545, doc.y + 2)
        .stroke();
      doc.moveDown(0.5);

      for (const l of data.lines) {
        const dr = BigInt(l.debit);
        const cr = BigInt(l.credit);
        totalDr += dr;
        totalCr += cr;
        doc.text(
          `${String(l.code).padEnd(8)} ${String(l.name).slice(0, 32).padEnd(34)} ${dr > 0n ? formatKoboNaira(dr).padStart(18) : ''.padStart(18)} ${cr > 0n ? formatKoboNaira(cr).padStart(18) : ''.padStart(18)}`,
        );
      }

      doc.moveDown(0.5);
      doc.moveTo(48, doc.y).lineTo(545, doc.y).stroke();
      doc.moveDown(0.4);
      doc.text(
        `TOTAL${' '.repeat(38)} ${formatKoboNaira(totalDr).padStart(18)} ${formatKoboNaira(totalCr).padStart(18)}`,
      );
      doc.moveDown(2);
      doc
        .fontSize(8)
        .fillColor('#555555')
        .text(
          'Voucher evidence only — the authoritative financial record is the immutable posted General Ledger.',
        );
      doc.end();
    });

    return { filename: `${vchNo}.pdf`, buffer };
  }

  // ------------------------------------------------------------------ OCI Statement (§14, IFRS 18/19)

  async ociStatement(tenantId: string, q: { from?: string; to?: string }) {
    const pl = await this.statements.profitAndLoss(tenantId, q);
    return this.db.forTenant(tenantId, async (tx) => {
      const settings = (
        await tx.query(`SELECT entity_profile, accounting_framework FROM tenant_settings LIMIT 1`)
      ).rows[0];
      const fw = (settings?.accounting_framework as AccountingFramework) ?? 'ifrs_sme_2027';

      const from = pl.json.from;
      const to = pl.json.to;
      const ociRows = (
        await tx.query(
          `SELECT a.code, a.name, COALESCE(SUM(jl.credit - jl.debit), 0) AS net_credit
             FROM journal_lines jl
             JOIN journal_entries je ON je.id = jl.entry_id AND je.tenant_id = jl.tenant_id
             JOIN accounts a ON a.id = jl.account_id AND a.tenant_id = jl.tenant_id
            WHERE (CASE WHEN EXISTS (SELECT 1 FROM tenant_settings WHERE chart_version = 'framework_v1') THEN a.code ELSE a.framework_code END)
                  IN ('3110', '3111', '3113', '3114')
              AND je.entry_date >= $1::date AND je.entry_date <= $2::date
              -- a reserve kept as profit once its asset is gone is no loss
              AND je.source_type <> 'revaluation_release'
            GROUP BY a.code, a.name
            ORDER BY a.code ASC`,
          [from, to],
        )
      ).rows;

      const netProfitRow = pl.json.rows.find((r) => r.key === 'netProfit');
      const netProfitKobo = BigInt(netProfitRow?.amounts?.[0] ?? '0');
      const ociItems = ociRows.map((r) => ({
        code: r.code as string,
        name: r.name as string,
        amountKobo: String(r.net_credit),
      }));
      const totalOciKobo = ociItems.reduce((s, x) => s + BigInt(x.amountKobo), 0n);
      const totalComprehensiveIncomeKobo = netProfitKobo + totalOciKobo;

      return {
        from,
        to,
        entityProfile: (settings?.entity_profile as string) ?? 'limited_company',
        accountingFramework: fw,
        frameworkLabel: ACCOUNTING_FRAMEWORKS[fw] ?? fw,
        netProfitKobo: netProfitKobo.toString(),
        otherComprehensiveIncome: ociItems,
        totalOciKobo: totalOciKobo.toString(),
        totalComprehensiveIncomeKobo: totalComprehensiveIncomeKobo.toString(),
      };
    });
  }

  // ------------------------------------------------------------------ Report Snapshots & Restatements (AT69)

  async createSnapshot(a: Actor, input: z.infer<typeof createSnapshotSchema>) {
    const payload =
      input.statementType === 'oci'
        ? await this.ociStatement(a.tenantId, { from: input.fromDate, to: input.asOfDate })
        : input.statementType === 'balance_sheet'
          ? (await this.statements.balanceSheet(a.tenantId, { asOf: input.asOfDate })).json
          : input.statementType === 'cash_flow'
            ? (
                await this.statements.cashFlow(a.tenantId, {
                  from: input.fromDate,
                  to: input.asOfDate,
                })
              ).json
            : input.statementType === 'trial_balance'
              ? (
                  await this.statements.trialBalance(a.tenantId, {
                    from: input.fromDate,
                    asOf: input.asOfDate,
                  })
                ).json
              : (
                  await this.statements.profitAndLoss(a.tenantId, {
                    from: input.fromDate,
                    to: input.asOfDate,
                  })
                ).json;

    return this.db.forTenant(a.tenantId, async (tx) => {
      const fw =
        ((await tx.query(`SELECT accounting_framework FROM tenant_settings LIMIT 1`)).rows[0]
          ?.accounting_framework as string) ?? 'ifrs_sme_2027';
      const id = randomUUID();
      const number = await nextNumber(tx, a.tenantId, 'report_snapshot', 'SNAP-');
      await tx.query(
        `INSERT INTO report_snapshots
           (id, tenant_id, number, statement_type, period_label, from_date, as_of_date, accounting_framework, version, payload, signed_off_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,1,$9::jsonb,$10)`,
        [
          id,
          a.tenantId,
          number,
          input.statementType,
          input.periodLabel,
          input.fromDate ?? null,
          input.asOfDate,
          fw,
          JSON.stringify(payload),
          a.userId,
        ],
      );
      return { id, number, version: 1, status: 'signed_off' as const };
    });
  }

  /** The report exactly as it was signed off, whatever has been posted since. */
  snapshot(tenantId: string, id: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const r = (
        await tx.query(
          `SELECT s.*, s.from_date::text AS fd, s.as_of_date::text AS ad, u.name AS signed_by, o.number AS restates_number
             FROM report_snapshots s LEFT JOIN users u ON u.id = s.signed_off_by
             LEFT JOIN report_snapshots o ON o.id = s.restates_id AND o.tenant_id = s.tenant_id
            WHERE s.id = $1`,
          [id],
        )
      ).rows[0];
      if (!r) throw fail('SNAPSHOT_NOT_FOUND', 404, 'Signed-off report not found');
      return {
        id: r.id as string,
        number: r.number as string,
        statementType: r.statement_type as string,
        periodLabel: r.period_label as string,
        from: (r.fd as string | null) ?? null,
        asOf: r.ad as string,
        accountingFramework: r.accounting_framework as string,
        version: Number(r.version),
        status: r.status as 'signed_off' | 'restated',
        restates: r.restates_id
          ? { id: r.restates_id as string, number: r.restates_number as string }
          : null,
        restatementReason: (r.restatement_reason as string | null) ?? null,
        signedOffBy: (r.signed_by as string | null) ?? null,
        signedOffAt: r.signed_off_at as string,
        payload: r.payload as Record<string, unknown>,
      };
    });
  }

  async restateSnapshot(
    a: Actor,
    originalId: string,
    input: z.infer<typeof restateSnapshotSchema>,
  ) {
    const orig = await this.db.forTenant(a.tenantId, async (tx) => {
      const r = (
        await tx.query(
          `SELECT *, from_date::text AS fd, as_of_date::text AS ad FROM report_snapshots WHERE id = $1`,
          [originalId],
        )
      ).rows[0];
      if (!r)
        throw fail('SNAPSHOT_NOT_FOUND', 404, 'Original signed-off report snapshot not found');
      return r;
    });

    const freshPayload =
      orig.statement_type === 'oci'
        ? await this.ociStatement(a.tenantId, { from: orig.fd ?? undefined, to: orig.ad })
        : orig.statement_type === 'balance_sheet'
          ? (await this.statements.balanceSheet(a.tenantId, { asOf: orig.ad })).json
          : orig.statement_type === 'cash_flow'
            ? (
                await this.statements.cashFlow(a.tenantId, {
                  from: orig.fd ?? undefined,
                  to: orig.ad,
                })
              ).json
            : orig.statement_type === 'trial_balance'
              ? (
                  await this.statements.trialBalance(a.tenantId, {
                    from: orig.fd ?? undefined,
                    asOf: orig.ad,
                  })
                ).json
              : (
                  await this.statements.profitAndLoss(a.tenantId, {
                    from: orig.fd ?? undefined,
                    to: orig.ad,
                  })
                ).json;

    return this.db.forTenant(a.tenantId, async (tx) => {
      const newId = randomUUID();
      const nextVersion = Number(orig.version) + 1;
      const number = await nextNumber(tx, a.tenantId, 'report_snapshot', 'SNAP-');

      // Preserve original signed report unchanged, mark its status as 'restated', and link new version!
      await tx.query(`UPDATE report_snapshots SET status = 'restated' WHERE id = $1`, [originalId]);
      await tx.query(
        `INSERT INTO report_snapshots
           (id, tenant_id, number, statement_type, period_label, from_date, as_of_date, accounting_framework,
            version, restates_id, restatement_reason, payload, signed_off_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13)`,
        [
          newId,
          a.tenantId,
          number,
          orig.statement_type,
          orig.period_label,
          orig.fd ?? null,
          orig.ad,
          orig.accounting_framework,
          nextVersion,
          originalId,
          input.reason,
          JSON.stringify(freshPayload),
          a.userId,
        ],
      );

      await this.audit.record(tx, {
        module: 'accounting',
        action: 'report_restated',
        category: 'financial',
        entityType: 'report_snapshot',
        entityId: newId,
        summary: `Restated ${orig.number} as ${number} (v${nextVersion}): ${input.reason}`,
      });

      return { id: newId, number, version: nextVersion, restatesId: originalId };
    });
  }

  // ------------------------------------------------------------------ Manufacturing / WIP (AT60, TX083-TX086)

  /** Materials leave stock at what they cost, so a batch can only use what the business has. */
  createProductionBatch(a: InventoryActor, input: z.infer<typeof createProductionBatchSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const wip = await accountNumbered(tx, '1303');
      const product = await this.producedItem(tx, input.productItemId);
      const id = randomUUID();
      const number = await nextNumber(tx, a.tenantId, 'production_batch', 'PRD-');

      // TX083 (J14): Dr 1303 WIP / Cr stock
      const issue = await this.inventory.createStockEntryIn(
        tx,
        a,
        {
          kind: 'issue',
          entryDate: input.date,
          warehouseId: input.warehouseId,
          contraAccountId: wip.id,
          reference: number,
          note: `Materials for ${number} (${product.name})`,
          lines: input.materials,
        },
        { journalType: 'J14' },
      );
      const cost = issue.lines.reduce((t, l) => t - BigInt(l.value), 0n);
      if (cost <= 0n)
        throw fail(
          'MATERIALS_WITHOUT_COST',
          422,
          'These materials have no cost in stock. Record what they cost first',
        );

      await tx.query(
        `INSERT INTO production_batches (id, tenant_id, number, product_name, product_item_id, materials_stock_entry_id, start_date, raw_materials_kobo, notes, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [
          id,
          a.tenantId,
          number,
          product.name,
          product.id,
          issue.id,
          input.date,
          cost.toString(),
          input.notes ?? null,
          a.userId,
        ],
      );

      return { id, number, rawMaterialsKobo: cost.toString(), entryId: issue.journalEntryId };
    });
  }

  private async producedItem(tx: Tx, id: string) {
    const it = (
      await tx.query(
        `SELECT id, name, track_stock, is_active, item_type FROM items WHERE id = $1`,
        [id],
      )
    ).rows[0];
    if (!it) throw fail('ITEM_NOT_FOUND', 404, 'The item this batch makes was not found');
    if (!it.is_active || !it.track_stock || it.item_type === 'service')
      throw fail('NOT_STOCK_ITEM', 409, `${it.name} is not an active stock item`);
    return it as { id: string; name: string };
  }

  allocateProductionOverhead(
    a: Actor,
    batchId: string,
    input: z.infer<typeof productionOverheadSchema>,
  ) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const b = (
        await tx.query(`SELECT * FROM production_batches WHERE id = $1 FOR UPDATE`, [batchId])
      ).rows[0];
      if (!b) throw fail('BATCH_NOT_FOUND', 404, 'Production batch not found');
      if (b.status !== 'in_progress')
        throw fail(
          'BATCH_CLOSED',
          409,
          `Production batch is already ${b.status === 'reversed' ? 'reversed' : 'completed'}`,
        );

      const wip = await accountNumbered(tx, '1303');
      const clearing = await accountNumbered(tx, '1311');
      const amt = BigInt(input.amountKobo);

      // TX084 (J14): Dr 1303 WIP / Cr 1311 Production overhead allocated clearing
      const eventId = randomUUID();
      const entry = await this.posting.post(tx, a.tenantId, {
        entryDate: input.date,
        sourceType: 'production_overhead',
        sourceId: eventId,
        currency: 'NGN',
        memo: `Overhead allocated to ${b.number}: ${input.description}`,
        postedBy: a.userId,
        journalType: 'J14',
        lines: [
          { accountCode: wip.code, debit: amt },
          { accountCode: clearing.code, credit: amt },
        ],
      });

      await addRegisterEvent(tx, a, {
        id: eventId,
        kind: 'production_overhead',
        ownerId: batchId,
        amount: amt,
        entryId: entry.id,
      });
      const nextOh = BigInt(b.overhead_kobo) + amt;
      await tx.query(
        `UPDATE production_batches SET overhead_kobo = $2, updated_at = now() WHERE id = $1`,
        [batchId, nextOh.toString()],
      );
      return { batchId, overheadKobo: nextOh.toString(), entryId: entry.id };
    });
  }

  completeProductionBatch(
    a: InventoryActor,
    batchId: string,
    input: z.infer<typeof completeProductionSchema>,
  ) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const b = (
        await tx.query(`SELECT * FROM production_batches WHERE id = $1 FOR UPDATE`, [batchId])
      ).rows[0];
      if (!b) throw fail('BATCH_NOT_FOUND', 404, 'Production batch not found');
      if (b.status !== 'in_progress')
        throw fail(
          'BATCH_CLOSED',
          409,
          `Production batch is already ${b.status === 'reversed' ? 'reversed' : 'completed'}`,
        );

      const totalWip = BigInt(b.raw_materials_kobo) + BigInt(b.overhead_kobo);
      const waste = BigInt(input.abnormalWasteKobo ?? '0');
      if (waste > totalWip) {
        throw fail('WASTE_EXCEEDS_WIP', 422, 'Abnormal waste cannot exceed total WIP cost');
      }
      const goodOutput = totalWip - waste;

      const wip = await accountNumbered(tx, '1303');
      // TX085 (J14): Dr stock / Cr 1303 WIP
      let received: { id: string; journalEntryId: string | null } | null = null;
      let quantityMilli: bigint | null = null;
      let intoStock = 0n;
      if (goodOutput > 0n) {
        const itemId = (b.product_item_id as string | null) ?? input.productItemId;
        if (!itemId) throw fail('PRODUCT_REQUIRED', 422, 'Choose the stock item this batch made');
        if (!input.finishedQuantity)
          throw fail('QUANTITY_REQUIRED', 422, 'Enter how many good units came out');
        const product = await this.producedItem(tx, itemId);
        quantityMilli = toMilli(input.finishedQuantity);
        const entry = await this.inventory.createStockEntryIn(
          tx,
          a,
          {
            kind: 'receipt',
            entryDate: input.date,
            warehouseId: input.warehouseId,
            contraAccountId: wip.id,
            reference: b.number as string,
            note: `Made in ${b.number} (${product.name})`,
            lines: [
              {
                itemId,
                quantity: input.finishedQuantity,
                // rounded down to a whole kobo each; what that leaves over is written off below
                unitCost: String((goodOutput * 1000n) / quantityMilli),
              },
            ],
          },
          { journalType: 'J14' },
        );
        received = entry;
        intoStock = entry.lines.reduce((t, l) => t + BigInt(l.value), 0n);
      }

      // TX086 (J14): Dr 5206 Abnormal waste / Cr 1303 WIP
      const writtenOff = totalWip - intoStock;
      const entry =
        writtenOff > 0n
          ? await this.posting.post(tx, a.tenantId, {
              entryDate: input.date,
              sourceType: 'production_complete',
              sourceId: await freshSource(tx, 'production_complete', batchId),
              currency: 'NGN',
              memo: `${waste > 0n ? 'Abnormal waste' : 'Rounding'} in ${b.number} (${b.product_name})`,
              postedBy: a.userId,
              journalType: 'J14',
              lines: [
                {
                  accountCode: (await accountNumbered(tx, '5206')).code,
                  debit: writtenOff,
                },
                { accountCode: wip.code, credit: writtenOff },
              ],
            })
          : null;

      await tx.query(
        `UPDATE production_batches
            SET status = 'completed', completed_date = $2, finished_goods_kobo = $3, abnormal_waste_kobo = $4,
                finished_stock_entry_id = $5, finished_quantity_milli = $6, product_item_id = COALESCE(product_item_id, $7),
                waste_entry_id = $8, updated_at = now()
          WHERE id = $1`,
        [
          batchId,
          input.date,
          intoStock.toString(),
          waste.toString(),
          received?.id ?? null,
          quantityMilli?.toString() ?? null,
          input.productItemId ?? null,
          entry?.id ?? null,
        ],
      );

      return {
        batchId,
        finishedGoodsKobo: intoStock.toString(),
        abnormalWasteKobo: waste.toString(),
        entryId: received?.journalEntryId ?? entry?.id ?? null,
      };
    });
  }

  private async undoOverhead(tx: Tx, e: UndoEntry) {
    const v = await undoRegisterEvent(tx, e);
    const b = (
      await tx.query(`SELECT number, status FROM production_batches WHERE id = $1 FOR UPDATE`, [
        v.ownerId,
      ])
    ).rows[0]!;
    if (b.status !== 'in_progress')
      throw usedSince(`${b.number} is finished. Reverse its finishing entry first`);
    await tx.query(
      `UPDATE production_batches SET overhead_kobo = overhead_kobo - $2, updated_at = now() WHERE id = $1`,
      [v.ownerId, v.amount.toString()],
    );
    return {};
  }

  /** The batch an entry started or finished. A stock entry of its own is not one of these. */
  private async batchOf(tx: Tx, e: UndoEntry, lock = false) {
    return (
      await tx.query(
        `SELECT b.*, b.materials_stock_entry_id = s.id AS starts FROM production_batches b
           LEFT JOIN stock_entries s ON s.id IN (b.materials_stock_entry_id, b.finished_stock_entry_id) AND s.journal_entry_id = $1
          WHERE s.id IS NOT NULL OR b.waste_entry_id = $1 LIMIT 1 ${lock ? 'FOR UPDATE OF b' : ''}`,
        [e.id],
      )
    ).rows[0];
  }

  /** Finishing a batch, or starting it: its stock goes back, and the other entry of the same step goes with it. */
  private async undoBatchEntry(tx: Tx, a: UndoActor, e: UndoEntry, date: string) {
    const b = await this.batchOf(tx, e, true);
    if (!b) throw fail('BATCH_NOT_FOUND', 404, 'Production batch not found');
    if (b.starts) {
      if (b.status !== 'in_progress')
        throw usedSince(`${b.number} is finished. Reverse its finishing entry first`);
      if (BigInt(b.overhead_kobo) > 0n)
        throw usedSince(`Reverse the production costs added to ${b.number} first`);
      await this.inventory.undoStockEntryIn(tx, a, b.materials_stock_entry_id, {
        date,
        note: `${b.number} was reversed`,
      });
      await tx.query(
        `UPDATE production_batches SET status = 'reversed', raw_materials_kobo = 0, updated_at = now() WHERE id = $1`,
        [b.id],
      );
      return {};
    }
    const stock = b.finished_stock_entry_id
      ? await this.inventory.undoStockEntryIn(tx, a, b.finished_stock_entry_id, {
          date,
          note: `${b.number} was opened again`,
        })
      : null;
    await tx.query(
      `UPDATE production_batches
          SET status = 'in_progress', completed_date = NULL, finished_goods_kobo = 0, abnormal_waste_kobo = 0,
              finished_stock_entry_id = NULL, finished_quantity_milli = NULL, waste_entry_id = NULL, updated_at = now()
        WHERE id = $1`,
      [b.id],
    );
    return {
      also: [stock, b.waste_entry_id as string | null].filter(
        (x): x is string => x !== null && x !== e.id,
      ),
    };
  }

  // ------------------------------------------------------------------ Intangible R&D Schedule (AT63, TX098-TX100)

  createIntangibleProject(a: Actor, input: z.infer<typeof createIntangibleProjectSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const id = randomUUID();
      const number = await nextNumber(tx, a.tenantId, 'intangible_project', 'INT-');
      await tx.query(
        `INSERT INTO intangible_projects
           (id, tenant_id, number, title, phase, criteria_met, criteria_evidence, useful_life_months, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          id,
          a.tenantId,
          number,
          input.title,
          input.phase,
          input.criteriaMet,
          input.criteriaEvidence ?? null,
          input.usefulLifeMonths ?? null,
          a.userId,
        ],
      );
      return { id, number, phase: input.phase, criteriaMet: input.criteriaMet };
    });
  }

  recordIntangibleSpend(a: Actor, projectId: string, input: z.infer<typeof intangibleSpendSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const p = (
        await tx.query(`SELECT * FROM intangible_projects WHERE id = $1 FOR UPDATE`, [projectId])
      ).rows[0];
      if (!p) throw fail('PROJECT_NOT_FOUND', 404, 'Intangible project not found');

      const bankCode = await this.resolveBankCode(tx, input.bankAccountId);
      const amt = BigInt(input.amountKobo);
      // AT63: Only capitalise to 1609 when in 'development' AND recognition criteria are attested; otherwise expense to 6408!
      const capitalise = p.phase === 'development' && p.criteria_met === true;
      const debitAcc = await accountNumbered(tx, capitalise ? '1609' : '6408');
      const eventId = randomUUID();

      const entry = await this.posting.post(tx, a.tenantId, {
        entryDate: input.date,
        sourceType: 'intangible_spend',
        sourceId: eventId,
        currency: 'NGN',
        memo: `${p.number} (${capitalise ? 'capitalised development' : 'expensed R&D'}): ${input.description}`,
        postedBy: a.userId,
        journalType: capitalise ? 'J16' : 'J10',
        lines: [
          { accountCode: debitAcc.code, debit: amt },
          { accountCode: bankCode, credit: amt },
        ],
      });

      await addRegisterEvent(tx, a, {
        id: eventId,
        kind: 'intangible_spend',
        ownerId: projectId,
        amount: amt,
        capitalised: capitalise,
        entryId: entry.id,
      });
      if (capitalise) {
        await tx.query(
          `UPDATE intangible_projects SET capitalised_kobo = capitalised_kobo + $2::bigint, updated_at = now() WHERE id = $1`,
          [projectId, amt.toString()],
        );
      } else {
        await tx.query(
          `UPDATE intangible_projects SET expensed_kobo = expensed_kobo + $2::bigint, updated_at = now() WHERE id = $1`,
          [projectId, amt.toString()],
        );
      }

      return { projectId, capitalised: capitalise, amountKobo: amt.toString(), entryId: entry.id };
    });
  }

  amortiseIntangible(a: Actor, projectId: string, input: z.infer<typeof intangibleAmortiseSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const p = (
        await tx.query(`SELECT * FROM intangible_projects WHERE id = $1 FOR UPDATE`, [projectId])
      ).rows[0];
      if (!p) throw fail('PROJECT_NOT_FOUND', 404, 'Intangible project not found');
      const remaining = BigInt(p.capitalised_kobo) - BigInt(p.amortised_kobo);
      const amt = BigInt(input.amountKobo);
      if (amt > remaining) {
        throw fail(
          'EXCEEDS_CARRYING',
          409,
          `Amortisation exceeds remaining carrying value of ${formatNaira(remaining)}`,
        );
      }

      const expAcc = await accountNumbered(tx, '6502');
      const accumAcc = await accountNumbered(tx, '1610');
      const eventId = randomUUID();

      // TX099 (J17): Dr 6502 Amortisation / Cr 1610 Accumulated development amortisation
      const entry = await this.posting.post(tx, a.tenantId, {
        entryDate: input.date,
        sourceType: 'intangible_amortisation',
        sourceId: eventId,
        currency: 'NGN',
        memo: `Development amortisation ${p.number}: ${p.title}`,
        postedBy: a.userId,
        journalType: 'J17',
        lines: [
          { accountCode: expAcc.code, debit: amt },
          { accountCode: accumAcc.code, credit: amt },
        ],
      });

      await addRegisterEvent(tx, a, {
        id: eventId,
        kind: 'intangible_amortisation',
        ownerId: projectId,
        amount: amt,
        entryId: entry.id,
      });
      await tx.query(
        `UPDATE intangible_projects SET amortised_kobo = amortised_kobo + $2::bigint, phase = 'in_use', updated_at = now() WHERE id = $1`,
        [projectId, amt.toString()],
      );
      return {
        projectId,
        amortisedKobo: (BigInt(p.amortised_kobo) + amt).toString(),
        entryId: entry.id,
      };
    });
  }

  /** IAS 38: promote a research project to capitalisable development once technical/commercial criteria are attested. */
  transitionIntangible(
    a: Actor,
    projectId: string,
    input: z.infer<typeof transitionIntangibleSchema>,
  ) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const p = (
        await tx.query(`SELECT * FROM intangible_projects WHERE id = $1 FOR UPDATE`, [projectId])
      ).rows[0];
      if (!p) throw fail('PROJECT_NOT_FOUND', 404, 'Intangible project not found');
      if (p.phase !== 'research') {
        throw fail(
          'INVALID_PHASE',
          409,
          'Only a project in the research phase can transition to development',
        );
      }
      await tx.query(
        `UPDATE intangible_projects
            SET phase = 'development',
                criteria_met = true,
                criteria_evidence = $3,
                useful_life_months = $2,
                updated_at = now()
          WHERE id = $1`,
        [projectId, input.usefulLifeMonths, input.criteriaNote],
      );
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'intangible_transitioned_to_development',
        category: 'financial',
        entityType: 'intangible_project',
        entityId: projectId,
        summary: `Promoted ${p.number} (${p.title}) from research to development (life ${input.usefulLifeMonths}m)`,
      });
      return { projectId, phase: 'development' as const, usefulLifeMonths: input.usefulLifeMonths };
    });
  }

  /** IAS 38: derecognise / dispose of a capitalised intangible asset with gain (7104) or loss (7201). */
  disposeIntangible(a: Actor, projectId: string, input: z.infer<typeof disposeIntangibleSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const p = (
        await tx.query(`SELECT * FROM intangible_projects WHERE id = $1 FOR UPDATE`, [projectId])
      ).rows[0];
      if (!p) throw fail('PROJECT_NOT_FOUND', 404, 'Intangible project not found');
      if (p.disposed_at)
        throw fail('ALREADY_DISPOSED', 409, 'This intangible asset is already disposed');

      const cost = BigInt(p.capitalised_kobo);
      const accum = BigInt(p.amortised_kobo);
      const nbv = cost - accum;
      const proceeds = BigInt(input.proceedsKobo);
      const diff = proceeds - nbv; // >0 gain, <0 loss

      let entryId: string | null = null;
      if (cost > 0n || proceeds > 0n) {
        const assetAcc = await accountNumbered(tx, '1609');
        const accumAcc = await accountNumbered(tx, '1610');
        const lines: Array<{ accountCode: string; debit?: bigint; credit?: bigint }> = [];
        if (proceeds > 0n) {
          lines.push({
            accountCode: await this.resolveBankCode(tx, input.bankAccountId),
            debit: proceeds,
          });
        }
        if (accum > 0n) lines.push({ accountCode: accumAcc.code, debit: accum });
        if (diff < 0n) {
          const lossAcc = await accountNumbered(tx, '7201');
          lines.push({ accountCode: lossAcc.code, debit: -diff });
        }
        if (cost > 0n) lines.push({ accountCode: assetAcc.code, credit: cost });
        if (diff > 0n) {
          const gainAcc = await accountNumbered(tx, '7104');
          lines.push({ accountCode: gainAcc.code, credit: diff });
        }

        const entry = await this.posting.post(tx, a.tenantId, {
          entryDate: input.date,
          sourceType: 'intangible_disposal',
          sourceId: projectId,
          currency: 'NGN',
          memo: `Dispose intangible ${p.number} (${p.title}): ${input.reason}`,
          postedBy: a.userId,
          journalType: 'J18',
          lines,
        });
        entryId = entry.id;
      }

      await tx.query(
        `UPDATE intangible_projects
            SET disposed_at = $2::date,
                disposal_proceeds_kobo = $3::bigint,
                disposal_entry_id = $4,
                updated_at = now()
          WHERE id = $1`,
        [projectId, input.date, proceeds.toString(), entryId],
      );

      return {
        projectId,
        disposedAt: input.date,
        proceedsKobo: proceeds.toString(),
        gainOrLossKobo: diff.toString(),
        entryId,
      };
    });
  }

  private async undoIntangible(tx: Tx, e: UndoEntry) {
    const v = await undoRegisterEvent(tx, e);
    const p = (
      await tx.query(`SELECT * FROM intangible_projects WHERE id = $1 FOR UPDATE`, [v.ownerId])
    ).rows[0]!;
    if (e.sourceType === 'intangible_amortisation') {
      // with nothing amortised any more it is back in development, where it can take costs again
      await tx.query(
        `UPDATE intangible_projects
            SET amortised_kobo = amortised_kobo - $2::bigint,
                phase = CASE WHEN amortised_kobo = $2::bigint THEN 'development' ELSE phase END, updated_at = now()
          WHERE id = $1`,
        [v.ownerId, v.amount.toString()],
      );
      return {};
    }
    if (v.capitalised && BigInt(p.capitalised_kobo) - v.amount < BigInt(p.amortised_kobo))
      throw usedSince(`Reverse the amortisation of ${p.number} first`);
    await tx.query(
      `UPDATE intangible_projects SET ${v.capitalised ? 'capitalised_kobo = capitalised_kobo' : 'expensed_kobo = expensed_kobo'} - $2::bigint, updated_at = now() WHERE id = $1`,
      [v.ownerId, v.amount.toString()],
    );
    return {};
  }

  // ------------------------------------------------------------------ Group Acquisitions & Goodwill (IFRS 3)

  recordAcquisition(a: Actor, input: z.infer<typeof createAcquisitionSchema>) {
    return this.requests.submit(a, 'acquisition', input, {
      title: input.subsidiaryName,
      amount: BigInt(input.considerationKobo),
    });
  }

  linkAcquisition(a: Actor, id: string, input: z.infer<typeof linkAcquisitionSchema>) {
    return this.requests.submit(
      a,
      'acquisition_link',
      { id, input },
      { title: 'Goodwill of a company already recorded', amount: 0n },
    );
  }

  private async linkAcquisitionIn(
    tx: Tx,
    a: Actor,
    id: string,
    input: z.infer<typeof linkAcquisitionSchema>,
  ) {
    const q = (
      await tx.query(
        `SELECT *, acquisition_date::text AS ad FROM group_acquisitions WHERE id = $1 FOR UPDATE`,
        [id],
      )
    ).rows[0];
    if (!q) throw fail('ACQUISITION_NOT_FOUND', 404, 'Acquisition not found');
    if (q.company_id)
      throw fail('ALREADY_LINKED', 409, `${q.number} is in the group statements already`);
    await this.assertLinkable(tx, a, input, BigInt(q.consideration_kobo));
    await tx.query(
      `UPDATE group_acquisitions SET company_id=$2, investment_account_id=$3, fair_value_uplift_kobo=$4 WHERE id=$1`,
      [id, input.companyId, input.investmentAccountId, input.fairValueUpliftKobo],
    );
    return { id, number: q.number as string };
  }

  /** The group statements take the cost out of this account, so it has to be there. */
  private async assertLinkable(
    tx: Tx,
    a: Actor,
    i: { companyId: string; investmentAccountId: string },
    consideration: bigint,
  ) {
    const link = await tx.query(
      `SELECT 1 FROM group_links WHERE ended_at IS NULL AND parent_id = $1 AND child_id = $2 AND ownership_bp > 5000`,
      [a.tenantId, i.companyId],
    );
    if (!link.rowCount)
      throw fail(
        'COMPANY_NOT_FOUND',
        404,
        'That company is not in the group, or the group does not control it',
      );
    if (
      (await tx.query(`SELECT 1 FROM group_acquisitions WHERE company_id = $1`, [i.companyId]))
        .rowCount
    )
      throw fail('ALREADY_LINKED', 409, 'An acquisition of that company is recorded already');
    const account = (
      await tx.query(
        `SELECT a.code, a.name, a.type,
                COALESCE((SELECT SUM(l.debit - l.credit) FROM journal_lines l WHERE l.account_id = a.id), 0) AS net
           FROM accounts a WHERE a.id = $1`,
        [i.investmentAccountId],
      )
    ).rows[0];
    if (!account || account.type !== 'asset')
      throw fail('INVALID_ACCOUNT', 422, 'Choose the asset account the purchase was recorded in');
    if (BigInt(account.net) < consideration)
      throw fail(
        'INVESTMENT_NOT_RECORDED',
        422,
        `${account.code} ${account.name} holds less than was paid for the company. Record the purchase there first`,
      );
  }

  private async recordAcquisitionIn(
    tx: Tx,
    a: Actor,
    input: z.infer<typeof createAcquisitionSchema>,
  ) {
    if (input.companyId && input.investmentAccountId)
      await this.assertLinkable(
        tx,
        a,
        { companyId: input.companyId, investmentAccountId: input.investmentAccountId },
        BigInt(input.considerationKobo),
      );
    const { goodwillKobo, bargainPurchaseKobo } = computeGoodwill(
      BigInt(input.considerationKobo),
      BigInt(input.nciKobo),
      BigInt(input.netAssetsFvKobo),
    );
    const id = randomUUID();
    const number = await nextNumber(tx, a.tenantId, 'group_acquisition', 'ACQ-');

    await tx.query(
      `INSERT INTO group_acquisitions
           (id, tenant_id, number, subsidiary_name, acquisition_date, ownership_bp,
            consideration_kobo, nci_kobo, net_assets_fv_kobo, goodwill_kobo, bargain_purchase_kobo, notes, created_by,
            company_id, investment_account_id, fair_value_uplift_kobo)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
      [
        id,
        a.tenantId,
        number,
        input.subsidiaryName,
        input.acquisitionDate,
        input.ownershipBp,
        input.considerationKobo,
        input.nciKobo,
        input.netAssetsFvKobo,
        goodwillKobo.toString(),
        bargainPurchaseKobo.toString(),
        input.notes ?? null,
        a.userId,
        input.companyId ?? null,
        input.investmentAccountId ?? null,
        input.fairValueUpliftKobo,
      ],
    );

    return {
      id,
      number,
      goodwillKobo: goodwillKobo.toString(),
      bargainPurchaseKobo: bargainPurchaseKobo.toString(),
    };
  }

  overview(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const [snapshots, batches, intangibles, acquisitions] = await Promise.all([
        tx.query(
          `SELECT id, number, statement_type, period_label, as_of_date::text AS ad, accounting_framework, version, restates_id, restatement_reason, status, signed_off_at FROM report_snapshots ORDER BY signed_off_at DESC LIMIT 50`,
        ),
        tx.query(
          `SELECT *, start_date::text AS sd, completed_date::text AS cd FROM production_batches ORDER BY start_date DESC LIMIT 50`,
        ),
        tx.query(`SELECT * FROM intangible_projects ORDER BY created_at DESC LIMIT 50`),
        tx.query(
          `SELECT *, acquisition_date::text AS ad FROM group_acquisitions ORDER BY acquisition_date DESC LIMIT 50`,
        ),
      ]);
      return {
        snapshots: snapshots.rows,
        productionBatches: batches.rows,
        intangibleProjects: intangibles.rows,
        groupAcquisitions: acquisitions.rows,
      };
    });
  }

  // ------------------------------------------------------------------ Tier 3C: IAS 40 Investment Property (FVPL)

  listInvestmentProperties(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const [props, vals] = await Promise.all([
        tx.query(
          `SELECT *, acquisition_date::text AS ad, last_valuation_date::text AS lvd FROM investment_properties ORDER BY created_at DESC`,
        ),
        tx.query(
          `SELECT *, valuation_date::text AS vd FROM investment_property_valuations ORDER BY valuation_date DESC, created_at DESC LIMIT 100`,
        ),
      ]);
      return { properties: props.rows, valuations: vals.rows };
    });
  }

  createInvestmentProperty(a: Actor, input: z.infer<typeof createInvestmentPropertySchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const id = randomUUID();
      await tx.query(
        `INSERT INTO investment_properties
           (id, tenant_id, code, name, location, acquisition_date, cost_kobo, fair_value_kobo,
            last_valuation_date, valuation_model, notes, created_by)
         VALUES ($1,$2,$3,$4,$5,$6::date,$7,$7,$6::date,$8,$9,$10)`,
        [
          id,
          a.tenantId,
          input.code.toUpperCase(),
          input.name,
          input.location ?? null,
          input.acquisitionDate,
          input.costKobo,
          input.valuationModel,
          input.notes ?? null,
          a.userId,
        ],
      );
      return { id, code: input.code.toUpperCase(), fairValueKobo: input.costKobo };
    });
  }

  revalueInvestmentProperty(
    a: Actor,
    propertyId: string,
    input: z.infer<typeof revalueInvestmentPropertySchema>,
  ) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const p = (
        await tx.query(`SELECT * FROM investment_properties WHERE id = $1 FOR UPDATE`, [propertyId])
      ).rows[0];
      if (!p) throw fail('INVESTMENT_PROPERTY_NOT_FOUND', 404, 'Investment property not found');
      if (p.valuation_model !== 'fair_value')
        throw fail(
          'COST_MODEL_ONLY',
          409,
          'Only Fair Value model properties recognise FVPL revaluations',
        );

      const prev = BigInt(p.fair_value_kobo as string);
      const next = BigInt(input.newFairValueKobo);
      const diff = next - prev;
      let entryId: string | null = null;

      if (diff !== 0n) {
        const propAcct = await accountNumbered(tx, '1711');
        const abs = diff > 0n ? diff : -diff;
        const pnlAcct =
          diff > 0n ? await accountNumbered(tx, '7109') : await accountNumbered(tx, '7204');
        const posted = await this.posting.post(tx, a.tenantId, {
          entryDate: input.valuationDate,
          sourceType: 'ias40_revaluation',
          sourceId: randomUUID(),
          currency: 'NGN',
          postedBy: a.userId,
          journalType: 'J13',
          memo: `IAS 40 FVPL revaluation ${p.code} (${input.valuerName}): ${input.basis}`,
          lines:
            diff > 0n
              ? [
                  { accountCode: propAcct.code, debit: abs },
                  { accountCode: pnlAcct.code, credit: abs },
                ]
              : [
                  { accountCode: pnlAcct.code, debit: abs },
                  { accountCode: propAcct.code, credit: abs },
                ],
        });
        entryId = posted.id;
      }

      const valId = randomUUID();
      await tx.query(
        `INSERT INTO investment_property_valuations
           (id, tenant_id, property_id, valuation_date, previous_value_kobo, new_fair_value_kobo,
            gain_or_loss_kobo, valuer_name, basis, entry_id, created_by)
         VALUES ($1,$2,$3,$4::date,$5,$6,$7,$8,$9,$10,$11)`,
        [
          valId,
          a.tenantId,
          propertyId,
          input.valuationDate,
          prev.toString(),
          next.toString(),
          diff.toString(),
          input.valuerName,
          input.basis,
          entryId,
          a.userId,
        ],
      );
      await tx.query(
        `UPDATE investment_properties
            SET fair_value_kobo = $2, last_valuation_date = $3::date, updated_at = now()
          WHERE id = $1`,
        [propertyId, next.toString(), input.valuationDate],
      );
      return {
        valuationId: valId,
        previousValueKobo: prev.toString(),
        newFairValueKobo: next.toString(),
        gainOrLossKobo: diff.toString(),
        entryId,
      };
    });
  }

  // ------------------------------------------------------------------ Tier 3C: IAS 19 Actuarial Schedules

  listIas19Schedules(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const rows = (
        await tx.query(
          `SELECT *, valuation_date::text AS vd FROM ias19_actuarial_schedules ORDER BY valuation_date DESC, created_at DESC`,
        )
      ).rows;
      return { schedules: rows };
    });
  }

  createIas19Schedule(a: Actor, input: z.infer<typeof createIas19ScheduleSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const opening = BigInt(input.openingObligationKobo);
      const service = BigInt(input.currentServiceCostKobo);
      const finance = BigInt(input.netFinanceCostKobo);
      const paid = BigInt(input.benefitsPaidKobo);
      const oci = BigInt(input.actuarialRemeasurementOciKobo);
      const closing = opening + service + finance - paid + oci;
      if (closing < 0n)
        throw fail(
          'INVALID_ACTUARIAL_BALANCE',
          422,
          'Closing defined benefit obligation cannot be negative',
        );

      const pnlTotal = service + finance;
      const netObligationIncrease = pnlTotal + oci;
      let entryId: string | null = null;

      if (pnlTotal > 0n || oci !== 0n) {
        const expAcct = await accountNumbered(tx, '6101');
        const ociAcct = await accountNumbered(tx, '3111');
        const liabAcct = await accountNumbered(tx, '2609');
        const lines: Array<{ accountCode: string; debit?: bigint; credit?: bigint }> = [];
        if (pnlTotal > 0n) lines.push({ accountCode: expAcct.code, debit: pnlTotal });
        if (oci > 0n) lines.push({ accountCode: ociAcct.code, debit: oci });
        if (oci < 0n) lines.push({ accountCode: ociAcct.code, credit: -oci });
        if (netObligationIncrease > 0n)
          lines.push({ accountCode: liabAcct.code, credit: netObligationIncrease });
        if (netObligationIncrease < 0n)
          lines.push({ accountCode: liabAcct.code, debit: -netObligationIncrease });

        if (lines.length >= 2) {
          const posted = await this.posting.post(tx, a.tenantId, {
            entryDate: input.valuationDate,
            sourceType: 'ias19_actuarial',
            sourceId: randomUUID(),
            currency: 'NGN',
            postedBy: a.userId,
            journalType: 'J13',
            memo: `IAS 19 actuarial valuation (${input.planName}) — ${input.actuaryName}`,
            lines,
          });
          entryId = posted.id;
        }
      }

      const id = randomUUID();
      await tx.query(
        `INSERT INTO ias19_actuarial_schedules
           (id, tenant_id, plan_name, valuation_date, opening_obligation_kobo, current_service_cost_kobo,
            net_finance_cost_kobo, benefits_paid_kobo, actuarial_remeasurement_oci_kobo, closing_obligation_kobo,
            discount_rate_bp, salary_growth_bp, actuary_name, entry_id, created_by)
         VALUES ($1,$2,$3,$4::date,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
        [
          id,
          a.tenantId,
          input.planName,
          input.valuationDate,
          opening.toString(),
          service.toString(),
          finance.toString(),
          paid.toString(),
          oci.toString(),
          closing.toString(),
          input.discountRateBp,
          input.salaryGrowthBp,
          input.actuaryName,
          entryId,
          a.userId,
        ],
      );
      return {
        id,
        closingObligationKobo: closing.toString(),
        pnlExpenseKobo: pnlTotal.toString(),
        ociRemeasurementKobo: oci.toString(),
        entryId,
      };
    });
  }

  // ------------------------------------------------------------------ Tier 3C: IAS 29 Hyperinflationary Restatement

  upsertIas29Index(a: Actor, input: z.infer<typeof upsertIas29IndexSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      await tx.query(
        `INSERT INTO ias29_price_indices (tenant_id, period_month, cpi_index, source, created_by)
         VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (tenant_id, period_month) DO UPDATE SET
           cpi_index = EXCLUDED.cpi_index,
           source = EXCLUDED.source`,
        [a.tenantId, input.periodMonth, input.cpiIndex, input.source, a.userId],
      );
      return { periodMonth: input.periodMonth, cpiIndex: input.cpiIndex, source: input.source };
    });
  }

  ias29Restatement(tenantId: string, baseMonth: string, reportingMonth: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const idxQ = await tx.query<{ period_month: string; cpi_index: string }>(
        `SELECT period_month, cpi_index::text FROM ias29_price_indices WHERE period_month IN ($1, $2)`,
        [baseMonth, reportingMonth],
      );
      const baseRow = idxQ.rows.find((r) => r.period_month === baseMonth);
      const repRow = idxQ.rows.find((r) => r.period_month === reportingMonth);
      if (!baseRow || !repRow)
        throw fail(
          'IAS29_INDEX_MISSING',
          404,
          `CPI indices required for both ${baseMonth} and ${reportingMonth}`,
        );

      const baseCpi = Number(baseRow.cpi_index);
      const repCpi = Number(repRow.cpi_index);
      const factor = repCpi / baseCpi;
      const factorBp = BigInt(Math.round(factor * 10_000));

      const balQ = await tx.query<{ code: string; name: string; type: string; net: string }>(
        `SELECT a.code, a.name, a.type, COALESCE(SUM(jl.debit - jl.credit), 0)::text AS net
           FROM accounts a
           LEFT JOIN journal_lines jl ON jl.account_id = a.id AND jl.tenant_id = a.tenant_id
          WHERE a.type IN ('asset', 'liability', 'equity')
          GROUP BY a.code, a.name, a.type
         HAVING COALESCE(SUM(jl.debit - jl.credit), 0) <> 0
          ORDER BY a.code`,
      );

      // Non-monetary items: Inventory (13xx), PPE & Intangibles (15xx-18xx), Equity (3xxx)
      const isNonMonetary = (code: string, type: string) =>
        type === 'equity' ||
        code.startsWith('13') ||
        code.startsWith('15') ||
        code.startsWith('16') ||
        code.startsWith('17') ||
        code.startsWith('18');

      let totalNonMonetaryAdjustment = 0n;
      const restatedLines = balQ.rows.map((r) => {
        const historical = BigInt(r.net);
        const nonMon = isNonMonetary(r.code, r.type);
        const restated = nonMon ? (historical * factorBp) / 10_000n : historical;
        const adjustment = restated - historical;
        if (nonMon) totalNonMonetaryAdjustment += adjustment;
        return {
          code: r.code,
          name: r.name,
          type: r.type,
          classification: nonMon ? ('non_monetary' as const) : ('monetary' as const),
          historicalKobo: historical.toString(),
          restatedKobo: restated.toString(),
          restatementAdjustmentKobo: adjustment.toString(),
        };
      });

      // Balancing figure in IAS 29 is the Net Monetary Position Gain or Loss (credit positive = gain)
      const netMonetaryGainOrLoss = -totalNonMonetaryAdjustment;

      return {
        standard: 'IAS 29 (Financial Reporting in Hyperinflationary Economies)',
        baseMonth,
        reportingMonth,
        baseCpi,
        reportingCpi: repCpi,
        conversionFactor: Number(factor.toFixed(6)),
        netMonetaryGainOrLossKobo: netMonetaryGainOrLoss.toString(),
        lines: restatedLines,
      };
    });
  }
}
