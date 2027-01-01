import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { z } from 'zod';
import {
  ZAKAH_ASNAF,
  type createBeneficiarySchema,
  type createDisbursementSchema,
  type createIslamicCampaignSchema,
  type createIslamicDonorSchema,
  type createIslamicFundSchema,
  type createQardApplicationSchema,
  type createQardHasanLoanSchema,
  type createWaqfAssetSchema,
  type updateWaqfAssetSchema,
  type createZakahAssessmentSchema,
  type decideDisbursementSchema,
  type decidePurificationSchema,
  type decideQardApplicationSchema,
  type disburseQardApplicationSchema,
  type recordDonationSchema,
  type recordPurificationEntrySchema,
  type recordQardHasanRepaymentSchema,
  type recordWaqfTransactionSchema,
  type FundTreatment,
  type recordZakahPaymentSchema,
  type reverseZakahPaymentSchema,
  type updateQardHardshipSchema,
  type updateZakahSettingsSchema,
  type IslamicFundType,
  type JournalType,
} from '@barakah/contracts';
import PDFDocument from 'pdfkit';
import { accountNumbered, ensureMapped, ensureQardStaffReceivable } from '../accounting/shared.js';
import { AuditService } from '../audit/audit.service.js';
import { safeEqual } from '../auth/crypto.js';
import { DomainError } from '../common/domain-error.js';
import { type Env, ENV } from '../config/env.js';
import { PostingEngine } from '../core/ledger/posting.engine.js';
import { DbService, type Tx } from '../db/db.service.js';
import { membersWithPermission } from '../notifications/recipients.js';
import { spendableFor } from './foundation-logic.js';
import {
  changeFund,
  FUND_JOURNAL,
  fundKey,
  fundMoney,
  fundPosition,
  lockFund,
  ownMoney,
  waqfIncomeLeft,
} from './fund-accounts.js';
import { qardLent, setQardAllowance } from './qard-accounts.js';
import { loadFundAvailability } from './fund-availability.js';
import {
  calculateZakah,
  computeFundMovement,
  computeWaqfDistributableIncome,
  generateQardHasanSchedule,
  generateQardHasanScheduleByRate,
  gregorianToHijri,
} from './islamic-logic.js';
import { lagosDate } from '../accounting/shared.js';

const fail = (code: string, status: number, msg: string) => new DomainError(code, status, msg);

function refNo(prefix: string): string {
  return `${prefix}-${new Date().getUTCFullYear()}-${randomBytes(3).toString('hex').toUpperCase()}`;
}

function formatKoboLabel(kobo: bigint): string {
  const whole = kobo / 100n;
  const frac = (kobo % 100n).toString().padStart(2, '0');
  return `NGN ${whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',')}.${frac}`;
}

async function buildSimplePdf(title: string, lines: Array<[string, string]>): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 48 });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    doc.fontSize(18).text('Barakah Suite — Halal Finance', { align: 'left' });
    doc.moveDown(0.3);
    doc.fontSize(14).text(title, { align: 'left' });
    doc.moveDown(1);

    for (const [k, v] of lines) {
      doc.fontSize(10).text(`${k}: `, { continued: true }).text(v);
      doc.moveDown(0.35);
    }

    doc.moveDown(1.5);
    doc.fontSize(9).text('Generated deterministically from verified Barakah Suite ledger records.');
    doc.end();
  });
}

/** What a Zakah calculator export holds: the lines typed in, the totals, and the nisab used. */
export const ZAKAH_CALC_ASSETS = [
  ['cash', 'Cash in hand and in the bank'],
  ['gold', 'Gold and silver (value today)'],
  ['stock', 'Stock held for sale (value at today’s selling price)'],
  ['receivables', 'Money owed to you that you expect to be paid'],
  ['investments', 'Shares and investments held for trading'],
  ['other', 'Other zakatable assets'],
] as const;
export const ZAKAH_CALC_LIABILITIES = [
  ['payables', 'Debts due within the year (suppliers, bills)'],
  ['wages', 'Wages, taxes and rent due now'],
] as const;

interface ZakahWorking {
  company: string;
  preparedOn: string;
  standard: 'gold' | 'silver';
  nisab: {
    kobo: bigint;
    grams: string;
    pricePerGramKobo: bigint;
    effectiveDate: string;
    source: string;
  } | null;
  rateBps: number;
  assets: Array<[string, bigint]>;
  liabilities: Array<[string, bigint]>;
  totalAssets: bigint;
  totalOwed: bigint;
  base: bigint;
  reaches: boolean | null;
  due: bigint;
}

const DISCLAIMER =
  'A guide, not a ruling: ask a scholar about anything particular to your situation. Zakah is due once wealth at or above the nisab has been held for a lunar year (hawl).';

function zakahWorkingPdf(w: ZakahWorking): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 48 });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    const left = 48;
    const right = doc.page.width - 48;
    const row = (label: string, value: string, bold = false) => {
      const y = doc.y;
      doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(10);
      doc.text(label, left, y, { width: right - left - 160 });
      const h = doc.y;
      doc.text(value, right - 160, y, { width: 160, align: 'right' });
      doc.y = Math.max(h, doc.y) + 4;
    };
    const heading = (t: string) => {
      doc.moveDown(0.6);
      doc.font('Helvetica-Bold').fontSize(12).text(t, left);
      doc
        .moveTo(left, doc.y + 2)
        .lineTo(right, doc.y + 2)
        .strokeColor('#cccccc')
        .stroke();
      doc.moveDown(0.5);
    };
    doc.font('Helvetica-Bold').fontSize(18).text('Zakah calculation', left);
    doc.font('Helvetica').fontSize(10).fillColor('#555555');
    doc.text(`${w.company} · prepared ${w.preparedOn}`);
    doc.fillColor('#000000');

    heading('What you hold');
    for (const [l, v] of w.assets) row(l, formatKoboLabel(v));
    row('Zakatable assets', formatKoboLabel(w.totalAssets), true);
    heading('What you owe now');
    for (const [l, v] of w.liabilities) row(l, formatKoboLabel(v));
    row('Debts taken off', formatKoboLabel(w.totalOwed), true);

    heading('Result');
    row('Net zakatable wealth', formatKoboLabel(w.base), true);
    if (w.nisab) {
      row(
        `Nisab (${w.standard === 'gold' ? 'gold' : 'silver'}, ${w.nisab.grams} g at ${formatKoboLabel(w.nisab.pricePerGramKobo)} a gram, ${w.nisab.effectiveDate})`,
        formatKoboLabel(w.nisab.kobo),
      );
      row('Reaches the nisab', w.reaches ? 'Yes' : 'No');
    } else {
      row('Nisab', `No ${w.standard} price is set, so the nisab was not checked`);
    }
    row(`Zakah due (${(w.rateBps / 100).toFixed(1)}%)`, formatKoboLabel(w.due), true);

    doc.moveDown(1.2);
    doc
      .font('Helvetica')
      .fontSize(9)
      .fillColor('#555555')
      .text(DISCLAIMER, left, doc.y, {
        width: right - left,
      });
    if (w.nisab?.source) doc.text(`Nisab source: ${w.nisab.source}`, { width: right - left });
    doc.end();
  });
}

const esc = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );

/** A Word document (HTML that Word and Google Docs open as a .doc). */
function zakahWorkingDoc(w: ZakahWorking): Buffer {
  const tr = (l: string, v: string, bold = false) =>
    `<tr${bold ? ' class="b"' : ''}><td>${esc(l)}</td><td class="n">${esc(v)}</td></tr>`;
  const section = (title: string, rows: string) => `<h2>${esc(title)}</h2><table>${rows}</table>`;
  const html = `<!DOCTYPE html><html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word"><head><meta charset="utf-8"><title>Zakah calculation</title>
<style>body{font-family:Calibri,Arial,sans-serif;font-size:11pt}h1{font-size:20pt;margin:0}h2{font-size:13pt;margin:18pt 0 4pt;border-bottom:1px solid #ccc}table{width:100%;border-collapse:collapse}td{padding:3pt 0}td.n{text-align:right;white-space:nowrap}tr.b td{font-weight:bold;border-top:1px solid #ccc}.m{color:#555;font-size:9pt}</style></head><body>
<h1>Zakah calculation</h1><p class="m">${esc(w.company)} · prepared ${esc(w.preparedOn)}</p>
${section('What you hold', w.assets.map(([l, v]) => tr(l, formatKoboLabel(v))).join('') + tr('Zakatable assets', formatKoboLabel(w.totalAssets), true))}
${section('What you owe now', w.liabilities.map(([l, v]) => tr(l, formatKoboLabel(v))).join('') + tr('Debts taken off', formatKoboLabel(w.totalOwed), true))}
${section(
  'Result',
  tr('Net zakatable wealth', formatKoboLabel(w.base), true) +
    (w.nisab
      ? tr(
          `Nisab (${w.standard}, ${w.nisab.grams} g at ${formatKoboLabel(w.nisab.pricePerGramKobo)} a gram, ${w.nisab.effectiveDate})`,
          formatKoboLabel(w.nisab.kobo),
        ) + tr('Reaches the nisab', w.reaches ? 'Yes' : 'No')
      : tr('Nisab', `No ${w.standard} price is set, so the nisab was not checked`)) +
    tr(`Zakah due (${(w.rateBps / 100).toFixed(1)}%)`, formatKoboLabel(w.due), true),
)}
<p class="m">${esc(DISCLAIMER)}</p>${w.nisab?.source ? `<p class="m">Nisab source: ${esc(w.nisab.source)}</p>` : ''}
</body></html>`;
  return Buffer.from(html, 'utf8');
}

@Injectable()
export class IslamicService {
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(PostingEngine) private readonly posting: PostingEngine,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  private appealSig(tenantId: string, campaignId: string): string {
    return createHmac('sha256', this.env.JWT_SECRET)
      .update(`appeal-share:${tenantId}:${campaignId}`)
      .digest('base64url')
      .slice(0, 32);
  }

  appealShareToken(tenantId: string, campaignId: string): string {
    return `${tenantId}.${campaignId}.${this.appealSig(tenantId, campaignId)}`;
  }

  appealShareUrl(tenantId: string, campaignId: string): string {
    return `${this.env.APP_BASE_URL.replace(/\/$/, '')}/appeal/${this.appealShareToken(tenantId, campaignId)}`;
  }

  async publicAppeal(token: string) {
    const m = /^([0-9a-f-]{36})\.([0-9a-f-]{36})\.([A-Za-z0-9_-]{32})$/i.exec(token.trim());
    if (!m) throw fail('LINK_INVALID', 404, 'This appeal link is not valid');
    const tenantId = m[1]!.toLowerCase();
    const campaignId = m[2]!.toLowerCase();
    if (!safeEqual(m[3]!, this.appealSig(tenantId, campaignId))) {
      throw fail('LINK_INVALID', 404, 'This appeal link is not valid');
    }

    return this.db.forTenant(tenantId, async (tx) => {
      const c = (
        await tx.query<{
          id: string;
          name: string;
          description: string | null;
          target_amount_kobo: string;
          raised_kobo: string;
          start_date: string;
          end_date: string | null;
          status: string;
          payment_url: string | null;
          fund_name: string;
          fund_type: string;
          foundation_name: string;
        }>(
          `SELECT c.id, c.name, c.description, c.target_amount_kobo::text,
                  COALESCE((SELECT SUM(d.amount_kobo) FROM islamic_donations d WHERE d.campaign_id = c.id), 0)::text AS raised_kobo,
                  c.start_date::text, c.end_date::text, c.status, c.payment_url,
                  f.name AS fund_name, f.fund_type,
                  t.name AS foundation_name
             FROM islamic_campaigns c
             JOIN islamic_funds f ON f.id = c.fund_id
             JOIN tenants t ON t.id = c.tenant_id
            WHERE c.id = $1`,
          [campaignId],
        )
      ).rows[0];
      if (!c) throw fail('NOT_FOUND', 404, 'Appeal not found');

      const bank = (
        await tx.query<{
          bank_name: string | null;
          account_name: string | null;
          account_number: string | null;
          name: string;
        }>(
          `SELECT name, bank_name, account_name, account_number
             FROM bank_accounts
            WHERE is_active = true
            ORDER BY is_default DESC, created_at ASC
            LIMIT 1`,
        )
      ).rows[0];

      const isActive = c.status === 'active';
      return {
        foundationName: c.foundation_name,
        appealName: c.name,
        description: c.description,
        fundName: c.fund_name,
        fundType: c.fund_type,
        targetAmountKobo: c.target_amount_kobo,
        raisedKobo: c.raised_kobo,
        startDate: c.start_date,
        endDate: c.end_date,
        status: c.status,
        paymentUrl: isActive ? c.payment_url : null,
        bankAccount:
          isActive && bank
            ? {
                bankName: bank.bank_name || bank.name,
                accountName: bank.account_name || c.foundation_name,
                accountNumber: bank.account_number,
              }
            : null,
      };
    });
  }

  private cashOrBankKey(method: string): 'CASH' | 'BANK_DEFAULT' {
    return method === 'cash' ? 'CASH' : 'BANK_DEFAULT';
  }

  /**
   * Posts to the ledger, or fails the whole action. A date with no open period is refused with the reason, so money
   * is never recorded in a register while the books miss it.
   */
  private async postEntry(
    tx: Tx,
    tenantId: string,
    req: Parameters<PostingEngine['post']>[2],
  ): Promise<string> {
    return (await this.posting.post(tx, tenantId, req)).id;
  }

  // ---------------------------------------------------------------- Shariah Compliance Dashboard

  async getDashboard(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const zakahQ = await tx.query<{
        total_due: string;
        total_paid: string;
        open_count: number;
      }>(
        `SELECT COALESCE(SUM(zakah_due_kobo), 0)::text AS total_due,
                COALESCE(SUM(paid_kobo), 0)::text AS total_paid,
                COUNT(*) FILTER (WHERE status IN ('approved', 'partly_paid'))::int AS open_count
           FROM zakah_assessments`,
      );
      const purQ = await tx.query<{ inflows: string; outflows: string }>(
        `SELECT COALESCE(SUM(amount_kobo) FILTER (WHERE direction = 'inflow'), 0)::text AS inflows,
                COALESCE(SUM(amount_kobo) FILTER (WHERE direction = 'disbursement'), 0)::text AS outflows
           FROM purification_entries`,
      );
      const fundQ = await tx.query<{
        restricted_total: string;
        unrestricted_total: string;
        fund_count: number;
      }>(
        `SELECT COALESCE(SUM(current_balance_kobo) FILTER (WHERE restricted = true), 0)::text AS restricted_total,
                COALESCE(SUM(current_balance_kobo) FILTER (WHERE restricted = false), 0)::text AS unrestricted_total,
                COUNT(*)::int AS fund_count
           FROM islamic_funds`,
      );
      const waqfQ = await tx.query<{ capital_total: string; asset_count: number }>(
        `SELECT COALESCE(SUM(capital_value_kobo), 0)::text AS capital_total, COUNT(*)::int AS asset_count
           FROM waqf_assets WHERE status = 'active'`,
      );
      const qardQ = await tx.query<{
        outstanding: string;
        active_count: number;
        disbursed: string;
        returned: string;
      }>(
        `SELECT COALESCE(SUM(principal_kobo - repaid_kobo - waived_kobo) FILTER (WHERE status = 'active'), 0)::text AS outstanding,
                COUNT(*) FILTER (WHERE status = 'active')::int AS active_count,
                COALESCE(SUM(principal_kobo), 0)::text AS disbursed,
                COALESCE(SUM(repaid_kobo), 0)::text AS returned
           FROM qard_hasan_loans`,
      );
      const cashWaqfQ = await tx.query<{ total: string; count: number }>(
        `SELECT COALESCE(SUM(capital_value_kobo), 0)::text AS total, COUNT(*)::int AS count
           FROM waqf_assets WHERE asset_type = 'cash_waqf'`,
      );
      const takafulQ = await tx.query<{ coverage_type: string; count: number }>(
        `SELECT coverage_type, COUNT(*)::int AS count
           FROM takaful_policies WHERE status = 'active'
          GROUP BY coverage_type ORDER BY COUNT(*) DESC, coverage_type`,
      );
      // Repayments are not recorded against funding yet, so approved funding is all still owed.
      const fundingQ = await tx.query<{ outstanding: string; approved_count: number }>(
        `SELECT COALESCE(SUM(requested_amount_kobo), 0)::text AS outstanding,
                COUNT(*)::int AS approved_count
           FROM funding_applications WHERE status = 'approved'`,
      );
      const investQ = await tx.query<{ active: number; pending: number; invested: string }>(
        `SELECT COUNT(*) FILTER (WHERE status = 'approved')::int AS active,
                COUNT(*) FILTER (WHERE status IN ('submitted', 'under_review', 'more_info_needed'))::int AS pending,
                COALESCE(SUM(amount_kobo) FILTER (WHERE status = 'approved'), 0)::text AS invested
           FROM investment_applications`,
      );
      const purEntries = await tx.query<{
        id: string;
        direction: string;
        amount_kobo: string;
        entry_date: string;
        source_or_recipient: string;
        notes: string;
        method: string;
      }>(
        `SELECT id, direction, amount_kobo::text, entry_date::text, source_or_recipient, notes, method
           FROM purification_entries ORDER BY entry_date DESC, created_at DESC LIMIT 50`,
      );

      const zakahDue = BigInt(zakahQ.rows[0]?.total_due ?? '0');
      const zakahPaid = BigInt(zakahQ.rows[0]?.total_paid ?? '0');
      const purIn = BigInt(purQ.rows[0]?.inflows ?? '0');
      const purOut = BigInt(purQ.rows[0]?.outflows ?? '0');

      return {
        zakahOutstandingKobo: (zakahDue > zakahPaid ? zakahDue - zakahPaid : 0n).toString(),
        zakahOpenCount: zakahQ.rows[0]?.open_count ?? 0,
        purificationBalanceKobo: (purIn - purOut).toString(),
        purificationInflowKobo: purIn.toString(),
        purificationDisbursedKobo: purOut.toString(),
        restrictedFundsBalanceKobo: fundQ.rows[0]?.restricted_total ?? '0',
        unrestrictedFundsBalanceKobo: fundQ.rows[0]?.unrestricted_total ?? '0',
        fundCount: fundQ.rows[0]?.fund_count ?? 0,
        waqfCapitalKobo: waqfQ.rows[0]?.capital_total ?? '0',
        waqfAssetCount: waqfQ.rows[0]?.asset_count ?? 0,
        qardOutstandingKobo: qardQ.rows[0]?.outstanding ?? '0',
        qardActiveCount: qardQ.rows[0]?.active_count ?? 0,
        qardDisbursedKobo: qardQ.rows[0]?.disbursed ?? '0',
        qardReturnedKobo: qardQ.rows[0]?.returned ?? '0',
        zakahPaidKobo: zakahPaid.toString(),
        cashWaqfPaidKobo: cashWaqfQ.rows[0]?.total ?? '0',
        cashWaqfCount: cashWaqfQ.rows[0]?.count ?? 0,
        takafulPolicyTypes: takafulQ.rows,
        fundingOutstandingKobo: fundingQ.rows[0]?.outstanding ?? '0',
        fundingApprovedCount: fundingQ.rows[0]?.approved_count ?? 0,
        investmentActiveCount: investQ.rows[0]?.active ?? 0,
        investmentPendingCount: investQ.rows[0]?.pending ?? 0,
        investmentActiveKobo: investQ.rows[0]?.invested ?? '0',
        purificationEntries: purEntries.rows,
      };
    });
  }

  // ---------------------------------------------------------------- Purification

  private async postPurificationEntry(
    tx: Tx,
    tenantId: string,
    userId: string,
    id: string,
    direction: 'inflow' | 'designation' | 'disbursement',
    amount: bigint,
    entryDate: string,
    sourceOrRecipient: string,
    method: string,
  ): Promise<string> {
    const bankKey = this.cashOrBankKey(method);
    let lines: Array<{
      accountKey?: string;
      accountCode?: string;
      debit?: bigint;
      credit?: bigint;
    }>;

    if (direction === 'inflow') {
      // TX158: Segregate identified non-compliant income
      lines = [
        { accountKey: bankKey, debit: amount },
        { accountKey: 'NON_COMPLIANT_INCOME', credit: amount },
      ];
    } else if (direction === 'designation') {
      // TX159: Shariah-approved designation -> DR 7402 / CR 2408
      const expAcc = await accountNumbered(tx, '7402');
      const payAcc = await accountNumbered(tx, '2408');
      lines = [
        { accountCode: expAcc.code, debit: amount },
        { accountCode: payAcc.code, credit: amount },
      ];
    } else {
      // TX160: Charity/purification remittance
      // Prefer designated 2408 balance when present; fall back to NON_COMPLIANT_INCOME for direct inflows
      const payAcc = await accountNumbered(tx, '2408').catch(() => null);
      let use2408 = false;
      if (payAcc) {
        const bal2408 = await tx.query<{ bal: string }>(
          `SELECT COALESCE(SUM(l.credit - l.debit), 0)::text AS bal
             FROM journal_lines l
            WHERE l.account_id = $1`,
          [payAcc.id],
        );
        if (BigInt(bal2408.rows[0]?.bal ?? '0') >= amount) use2408 = true;
      }
      lines =
        use2408 && payAcc
          ? [
              { accountCode: payAcc.code, debit: amount },
              { accountKey: bankKey, credit: amount },
            ]
          : [
              { accountKey: 'NON_COMPLIANT_INCOME', debit: amount },
              { accountKey: bankKey, credit: amount },
            ];
    }

    return this.postEntry(tx, tenantId, {
      entryDate,
      sourceType: `purification_${direction}`,
      sourceId: id,
      currency: 'NGN',
      memo: `Purification ${direction}: ${sourceOrRecipient}`,
      postedBy: userId,
      journalType: 'J50',
      lines,
    });
  }

  async recordPurification(
    tenantId: string,
    userId: string,
    input: z.infer<typeof recordPurificationEntrySchema>,
  ) {
    return this.db.forTenant(tenantId, async (tx) => {
      const amount = BigInt(input.amountKobo);
      if (input.direction === 'disbursement') {
        const balQ = await tx.query<{ inflows: string; designations: string; outflows: string }>(
          `SELECT COALESCE(SUM(amount_kobo) FILTER (WHERE direction = 'inflow' AND status = 'posted'), 0)::text AS inflows,
                  COALESCE(SUM(amount_kobo) FILTER (WHERE direction = 'designation' AND status = 'posted'), 0)::text AS designations,
                  COALESCE(SUM(amount_kobo) FILTER (WHERE direction = 'disbursement' AND status = 'posted'), 0)::text AS outflows
             FROM purification_entries`,
        );
        const avail =
          BigInt(balQ.rows[0]?.inflows ?? '0') +
          BigInt(balQ.rows[0]?.designations ?? '0') -
          BigInt(balQ.rows[0]?.outflows ?? '0');
        if (amount > avail) {
          throw fail(
            'INSUFFICIENT_PURIFICATION_BALANCE',
            409,
            'Purification disbursement exceeds the available Purification Account balance.',
          );
        }
      }

      const id = randomUUID();
      const needsShariahApproval =
        input.direction !== 'inflow' &&
        (await membersWithPermission(tx, 'islamic:disbursement:approve')).some(
          (m) => m.userId !== userId,
        );

      if (needsShariahApproval) {
        await tx.query(
          `INSERT INTO purification_entries (
             id, tenant_id, direction, amount_kobo, entry_date, source_or_recipient, notes, method,
             status, shariah_reference, created_by
           ) VALUES ($1, $2, $3, $4::bigint, $5::date, $6, $7, $8, 'pending_shariah', $9, $10)`,
          [
            id,
            tenantId,
            input.direction,
            input.amountKobo,
            input.entryDate,
            input.sourceOrRecipient,
            input.notes,
            input.method,
            input.shariahReference ?? null,
            userId,
          ],
        );

        await this.audit.record(tx, {
          module: 'islamic',
          action: `purification.${input.direction}.requested`,
          category: 'financial',
          entityType: 'purification_entry',
          entityId: id,
          changes: { amountKobo: { to: input.amountKobo }, status: { to: 'pending_shariah' } },
        });

        return { id, status: 'pending_shariah' as const, entryId: null };
      }

      const entryId = await this.postPurificationEntry(
        tx,
        tenantId,
        userId,
        id,
        input.direction,
        amount,
        input.entryDate,
        input.sourceOrRecipient,
        input.method,
      );

      await tx.query(
        `INSERT INTO purification_entries (
           id, tenant_id, direction, amount_kobo, entry_date, source_or_recipient, notes, method,
           status, shariah_approved_by, shariah_approved_at, shariah_reference, journal_entry_id, created_by
         ) VALUES ($1, $2, $3, $4::bigint, $5::date, $6, $7, $8, 'posted', $9, now(), $10, $11, $12)`,
        [
          id,
          tenantId,
          input.direction,
          input.amountKobo,
          input.entryDate,
          input.sourceOrRecipient,
          input.notes,
          input.method,
          input.direction === 'inflow' ? null : userId,
          input.shariahReference ?? null,
          entryId,
          userId,
        ],
      );

      await this.audit.record(tx, {
        module: 'islamic',
        action: `purification.${input.direction}`,
        category: 'financial',
        entityType: 'purification_entry',
        entityId: id,
        changes: { amountKobo: { to: input.amountKobo } },
      });

      return { id, status: 'posted' as const, entryId };
    });
  }

  async decidePurification(
    tenantId: string,
    userId: string,
    id: string,
    input: z.infer<typeof decidePurificationSchema>,
  ) {
    return this.db.forTenant(tenantId, async (tx) => {
      const row = (
        await tx.query<{
          id: string;
          direction: 'inflow' | 'designation' | 'disbursement';
          amount_kobo: string;
          entry_date: string;
          source_or_recipient: string;
          method: string;
          status: string;
          created_by: string | null;
          shariah_reference: string | null;
        }>(
          `SELECT id, direction, amount_kobo::text, entry_date::text, source_or_recipient, method, status, created_by, shariah_reference
             FROM purification_entries
            WHERE id = $1
            FOR UPDATE`,
          [id],
        )
      ).rows[0];
      if (!row) throw fail('PURIFICATION_NOT_FOUND', 404, 'Purification entry not found.');
      if (row.status !== 'pending_shariah') {
        throw fail(
          'ALREADY_DECIDED',
          409,
          'This purification entry is not awaiting Shariah approval.',
        );
      }
      if (input.decision === 'reject') {
        await tx.query(
          `UPDATE purification_entries
              SET status = 'rejected', shariah_approved_by = $2, shariah_approved_at = now(), rejection_reason = $3
            WHERE id = $1`,
          [id, userId, input.reason ?? 'Rejected by Shariah reviewer'],
        );
        await this.audit.record(tx, {
          module: 'islamic',
          action: 'purification.rejected',
          category: 'financial',
          entityType: 'purification_entry',
          entityId: id,
          changes: { status: { from: 'pending_shariah', to: 'rejected' } },
        });
        return { id, status: 'rejected' as const, entryId: null };
      }

      if (row.created_by === userId) {
        const approvers = await membersWithPermission(tx, 'islamic:disbursement:approve');
        if (approvers.some((m) => m.userId !== userId)) {
          throw fail(
            'SAME_PERSON',
            403,
            'A second authorised reviewer must approve this purification entry.',
          );
        }
      }

      const entryId = await this.postPurificationEntry(
        tx,
        tenantId,
        userId,
        id,
        row.direction,
        BigInt(row.amount_kobo),
        row.entry_date,
        row.source_or_recipient,
        row.method,
      );

      await tx.query(
        `UPDATE purification_entries
            SET status = 'posted',
                shariah_approved_by = $2,
                shariah_approved_at = now(),
                shariah_reference = COALESCE($3, shariah_reference),
                journal_entry_id = $4
          WHERE id = $1`,
        [id, userId, input.shariahReference ?? null, entryId],
      );

      await this.audit.record(tx, {
        module: 'islamic',
        action: `purification.${row.direction}.approved`,
        category: 'financial',
        entityType: 'purification_entry',
        entityId: id,
        changes: { status: { from: 'pending_shariah', to: 'posted' } },
      });

      return { id, status: 'posted' as const, entryId };
    });
  }

  // ---------------------------------------------------------------- Zakah

  async getZakahOverview(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const nisabQ = await tx.query<{
        standard: string;
        weight_grams: string;
        price_per_gram_kobo: string;
        nisab_kobo: string;
        effective_date: string;
        source_note: string;
      }>(
        `SELECT DISTINCT ON (standard) standard, weight_grams::text, price_per_gram_kobo::text,
                nisab_kobo::text, effective_date::text, source_note
           FROM zakah_nisab_rates
          ORDER BY standard, effective_date DESC, created_at DESC`,
      );
      const settingsQ = await tx.query(`SELECT * FROM zakah_settings WHERE tenant_id = $1`, [
        tenantId,
      ]);
      const assessmentsQ = await tx.query(
        `SELECT id, assessment_no, mode, assessment_date::text, hijri_date, hijri_year,
                nisab_standard, nisab_kobo::text, zakatable_base_kobo::text, rate_bps,
                zakah_due_kobo::text, paid_kobo::text, status, override_reason, payer, adjustments, created_at::text
           FROM zakah_assessments ORDER BY assessment_date DESC, created_at DESC`,
      );
      const paymentsQ = await tx.query(
        `SELECT id, assessment_id, amount_kobo::text, paid_date::text, method, recipient_name, notes, reversed_at::text, reverse_reason
           FROM zakah_payments ORDER BY paid_date DESC, created_at DESC`,
      );
      const settingsRow = settingsQ.rows[0] ?? {
        nisab_standard: 'gold',
        calculation_method: 'net_zakatable_assets',
        hawl_day_hijri: 1,
        hawl_month_hijri: 9,
        rate_bps: 250,
        accrual_enabled: true,
        nisab_override_kobo: null,
        nisab_override_reason: null,
        hawl_start_date: null,
        last_hawl_completed_date: null,
      };
      const std = (settingsRow.nisab_standard as string) ?? 'gold';
      const platformNisab = nisabQ.rows.find((r) => r.standard === std)?.nisab_kobo ?? '892500000';
      const effectiveNisabKobo =
        settingsRow.nisab_override_kobo != null
          ? String(settingsRow.nisab_override_kobo)
          : platformNisab;
      const hawlStart =
        settingsRow.hawl_start_date instanceof Date
          ? settingsRow.hawl_start_date.toISOString().slice(0, 10)
          : settingsRow.hawl_start_date
            ? String(settingsRow.hawl_start_date).slice(0, 10)
            : null;
      const todayMs = Date.now();
      let daysElapsed = 0;
      let daysRemaining = 354;
      let hawlComplete = false;
      let estimatedDueDate: string | null = null;
      if (hawlStart) {
        const startMs = Date.parse(`${hawlStart}T00:00:00Z`);
        daysElapsed = Math.max(0, Math.floor((todayMs - startMs) / 86_400_000));
        daysRemaining = Math.max(0, 354 - daysElapsed);
        hawlComplete = daysElapsed >= 354;
        estimatedDueDate = new Date(startMs + 354 * 86_400_000).toISOString().slice(0, 10);
      }
      return {
        nisabRates: nisabQ.rows,
        settings: settingsRow,
        hawlTracker: {
          hawlStartDate: hawlStart,
          daysElapsed,
          lunarYearDays: 354,
          daysRemaining,
          hawlComplete,
          estimatedDueDate,
          effectiveNisabKobo,
          nisabSource:
            settingsRow.nisab_override_kobo != null
              ? ('tenant_override' as const)
              : ('platform_rate' as const),
          nisabOverrideReason: (settingsRow.nisab_override_reason as string | null) ?? null,
        },
        assessments: assessmentsQ.rows,
        payments: paymentsQ.rows,
      };
    });
  }

  async updateZakahSettings(tenantId: string, input: z.infer<typeof updateZakahSettingsSchema>) {
    return this.db.forTenant(tenantId, async (tx) => {
      await tx.query(
        `INSERT INTO zakah_settings (
           tenant_id, nisab_standard, calculation_method, hawl_day_hijri, hawl_month_hijri,
           rate_bps, accrual_enabled, default_beneficiary_id,
           nisab_override_kobo, nisab_override_reason, hawl_start_date
         ) VALUES (
           $1, COALESCE($2, 'gold'), COALESCE($3, 'net_zakatable_assets'),
           COALESCE($4, 1), COALESCE($5, 9), COALESCE($6, 250), COALESCE($7, true), $8,
           $10::bigint, $11, $12::date
         )
         ON CONFLICT (tenant_id) DO UPDATE SET
           nisab_standard = COALESCE($2, zakah_settings.nisab_standard),
           calculation_method = COALESCE($3, zakah_settings.calculation_method),
           hawl_day_hijri = COALESCE($4, zakah_settings.hawl_day_hijri),
           hawl_month_hijri = COALESCE($5, zakah_settings.hawl_month_hijri),
           rate_bps = COALESCE($6, zakah_settings.rate_bps),
           accrual_enabled = COALESCE($7, zakah_settings.accrual_enabled),
           default_beneficiary_id = CASE WHEN $9::boolean THEN $8 ELSE zakah_settings.default_beneficiary_id END,
           nisab_override_kobo = CASE WHEN $13::boolean THEN $10::bigint ELSE zakah_settings.nisab_override_kobo END,
           nisab_override_reason = CASE WHEN $14::boolean THEN $11 ELSE zakah_settings.nisab_override_reason END,
           hawl_start_date = CASE WHEN $15::boolean THEN $12::date ELSE zakah_settings.hawl_start_date END,
           updated_at = now()`,
        [
          tenantId,
          input.nisabStandard ?? null,
          input.calculationMethod ?? null,
          input.hawlDayHijri ?? null,
          input.hawlMonthHijri ?? null,
          input.rateBps ?? null,
          input.accrualEnabled ?? null,
          input.defaultBeneficiaryId ?? null,
          input.defaultBeneficiaryId !== undefined,
          input.nisabOverrideKobo ?? null,
          input.nisabOverrideReason ?? null,
          input.hawlStartDate ?? null,
          input.nisabOverrideKobo !== undefined,
          input.nisabOverrideReason !== undefined,
          input.hawlStartDate !== undefined,
        ],
      );
      await this.audit.record(tx, {
        module: 'islamic',
        action: 'zakah.settings_updated',
        category: 'data',
        entityType: 'zakah_settings',
        entityId: tenantId,
      });
      return { ok: true };
    });
  }

  async createZakahAssessment(
    tenantId: string,
    userId: string,
    input: z.infer<typeof createZakahAssessmentSchema>,
  ) {
    return this.db.forTenant(tenantId, async (tx) => {
      const settingsQ = await tx.query<{
        rate_bps: number;
        nisab_standard: string;
        nisab_override_kobo: string | null;
      }>(
        `SELECT rate_bps, nisab_standard, nisab_override_kobo::text FROM zakah_settings WHERE tenant_id = $1`,
        [tenantId],
      );
      const rateBps = settingsQ.rows[0]?.rate_bps ?? 250;
      const standard = input.nisabStandard ?? settingsQ.rows[0]?.nisab_standard ?? 'gold';

      const nisabQ = await tx.query<{ nisab_kobo: string }>(
        `SELECT nisab_kobo::text FROM zakah_nisab_rates
          WHERE standard = $1 ORDER BY effective_date DESC, created_at DESC LIMIT 1`,
        [standard],
      );
      const nisabKobo = BigInt(
        settingsQ.rows[0]?.nisab_override_kobo ?? nisabQ.rows[0]?.nisab_kobo ?? '892500000',
      );

      let cashKobo = BigInt(input.cashAndBankKobo ?? '0');
      let recvKobo = BigInt(input.receivablesKobo ?? '0');
      let invKobo = BigInt(input.inventoryKobo ?? '0');
      const investKobo = BigInt(input.shortTermInvestmentsKobo ?? '0');
      let liabKobo = BigInt(input.deductibleLiabilitiesKobo ?? '0');

      if (input.mode === 'ledger') {
        // Balances on the assessment date, by what each account is and not by its number: a business can hold any
        // number of bank accounts, and each has its own ledger account.
        const balQ = await tx.query<{ bucket: string; net: string }>(
          `SELECT bucket, SUM(net)::text AS net
             FROM (SELECT CASE
                            WHEN a.type = 'asset' AND (a.subtype IN ('cash', 'bank')
                              OR EXISTS (SELECT 1 FROM account_mappings m WHERE m.account_id = a.id AND m.key IN ('CASH', 'BANK_DEFAULT'))) THEN 'cash'
                            WHEN a.type = 'asset' AND (a.subtype = 'receivable'
                              OR EXISTS (SELECT 1 FROM account_mappings m WHERE m.account_id = a.id AND m.key IN ('AR_CONTROL', 'POS_SETTLEMENT', 'GATEWAY_SETTLEMENT', 'SUPPLIER_REFUNDS'))) THEN 'receivable'
                            WHEN a.type = 'asset' AND (a.subtype = 'inventory'
                              OR EXISTS (SELECT 1 FROM account_mappings m WHERE m.account_id = a.id AND m.key = 'INVENTORY')) THEN 'inventory'
                            WHEN a.type = 'liability' AND (a.subtype IN ('payable', 'reimbursements', 'tax', 'tax_payable', 'payroll_tax', 'payroll')
                              OR EXISTS (SELECT 1 FROM account_mappings m WHERE m.account_id = a.id
                                          AND m.key IN ('AP_CONTROL', 'CUSTOMER_ADVANCES', 'CUSTOMER_REFUNDS', 'GOODS_RECEIVED', 'UNIDENTIFIED_RECEIPTS', 'WHT_PAYABLE', 'INCOME_TAX_PAYABLE', 'EMP_PAYABLE', 'VAT_OUTPUT', 'PAYE_PAYABLE', 'PENSION_PAYABLE', 'NHF_PAYABLE', 'SALARIES_PAYABLE'))) THEN 'liability'
                          END AS bucket,
                          jl.debit - jl.credit AS net
                     FROM journal_lines jl
                     JOIN journal_entries je ON je.id = jl.entry_id
                     JOIN accounts a ON a.id = jl.account_id
                    WHERE jl.tenant_id = $1 AND je.entry_date <= $2::date
                      -- money given for a charity fund, or held to be purified, is not the business's own wealth
                      AND jl.fund_id IS NULL
                      AND NOT (a.type = 'asset' AND je.source_type IN ('islamic_donation', 'islamic_disbursement', 'purification_inflow', 'purification_disbursement'))) x
            WHERE bucket IS NOT NULL
            GROUP BY bucket`,
          [tenantId, input.assessmentDate],
        );
        const net = new Map(balQ.rows.map((r) => [r.bucket, BigInt(r.net)]));
        const pos = (v: bigint) => (v > 0n ? v : 0n);
        if (input.cashAndBankKobo === undefined) cashKobo = pos(net.get('cash') ?? 0n);
        if (input.receivablesKobo === undefined) recvKobo = pos(net.get('receivable') ?? 0n);
        if (input.inventoryKobo === undefined) invKobo = pos(net.get('inventory') ?? 0n);
        if (input.deductibleLiabilitiesKobo === undefined)
          liabKobo = pos(-(net.get('liability') ?? 0n));
      }

      for (const a of input.adjustments ?? [])
        if (a.effect === 'deduct') liabKobo += BigInt(a.amountKobo);
      const added = (input.adjustments ?? [])
        .filter((a) => a.effect === 'add')
        .reduce((t, a) => t + BigInt(a.amountKobo), 0n);
      const totalAssets = cashKobo + recvKobo + invKobo + investKobo + added;
      const calc = calculateZakah({
        zakatableAssetsKobo: totalAssets,
        deductibleLiabilitiesKobo: liabKobo,
        nisabKobo,
        rateBps,
      });

      const hijri = gregorianToHijri(input.assessmentDate);
      const id = randomUUID();
      const assessmentNo = refNo('ZAK');

      await tx.query(
        `INSERT INTO zakah_assessments (
           id, tenant_id, assessment_no, mode, assessment_date, hijri_date, hijri_year,
           nisab_standard, nisab_kobo, cash_and_bank_kobo, receivables_kobo, inventory_kobo,
           short_term_investments_kobo, deductible_liabilities_kobo, zakatable_base_kobo,
           rate_bps, zakah_due_kobo, override_reason, status, created_by, payer, adjustments
         ) VALUES (
           $1, $2, $3, $4, $5::date, $6, $7, $8, $9::bigint, $10::bigint, $11::bigint,
           $12::bigint, $13::bigint, $14::bigint, $15::bigint, $16, $17::bigint, $18, 'draft', $19, $20, $21::jsonb
         )`,
        [
          id,
          tenantId,
          assessmentNo,
          input.mode,
          input.assessmentDate,
          hijri.formatted,
          hijri.year,
          standard,
          nisabKobo.toString(),
          cashKobo.toString(),
          recvKobo.toString(),
          invKobo.toString(),
          investKobo.toString(),
          liabKobo.toString(),
          calc.zakatableBaseKobo.toString(),
          rateBps,
          calc.zakahDueKobo.toString(),
          input.overrideReason ?? null,
          userId,
          input.payer,
          JSON.stringify(input.adjustments ?? []),
        ],
      );

      await this.audit.record(tx, {
        module: 'islamic',
        action: 'zakah.assessment_created',
        category: 'data',
        entityType: 'zakah_assessment',
        entityId: id,
        changes: { zakahDueKobo: { to: calc.zakahDueKobo.toString() } },
      });

      return {
        id,
        assessmentNo,
        hijriDate: hijri.formatted,
        zakatableBaseKobo: calc.zakatableBaseKobo.toString(),
        zakahDueKobo: calc.zakahDueKobo.toString(),
        meetsNisab: calc.meetsNisab,
      };
    });
  }

  async approveZakahAssessment(tenantId: string, userId: string, assessmentId: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const q = await tx.query<{
        id: string;
        assessment_no: string;
        assessment_date: string;
        zakah_due_kobo: string;
        status: string;
        payer: string;
      }>(
        `SELECT id, assessment_no, assessment_date::text, zakah_due_kobo::text, status, payer
           FROM zakah_assessments WHERE id = $1 FOR UPDATE`,
        [assessmentId],
      );
      const a = q.rows[0];
      if (!a) throw fail('NOT_FOUND', 404, 'Zakah assessment not found.');
      if (a.status !== 'draft') {
        throw fail('INVALID_STATE', 409, 'Only draft assessments can be approved.');
      }

      const settingsQ = await tx.query<{ accrual_enabled: boolean }>(
        `SELECT accrual_enabled FROM zakah_settings WHERE tenant_id = $1`,
        [tenantId],
      );
      const accrual = settingsQ.rows[0]?.accrual_enabled ?? true;
      const due = BigInt(a.zakah_due_kobo);
      let entryId: string | null = null;

      // the owner's own Zakah is never the business's expense or debt
      if (accrual && due > 0n && a.payer === 'business') {
        entryId = await this.postEntry(tx, tenantId, {
          entryDate: a.assessment_date,
          sourceType: 'zakah_accrual',
          sourceId: a.id,
          currency: 'NGN',
          memo: `Zakah accrual (${a.assessment_no})`,
          postedBy: userId,
          lines: [
            { accountKey: 'ZAKAH_DISTRIBUTION', debit: due },
            { accountKey: 'ZAKAH_PAYABLE', credit: due },
          ],
        });
      }

      const nextStatus = due === 0n ? 'paid' : 'approved';
      await tx.query(
        `UPDATE zakah_assessments
            SET status = $2, accrual_entry_id = $3, approved_by = $4, approved_at = now(), updated_at = now()
          WHERE id = $1`,
        [assessmentId, nextStatus, entryId, userId],
      );

      return { status: nextStatus, accrualEntryId: entryId };
    });
  }

  async recordZakahPayment(
    tenantId: string,
    userId: string,
    assessmentId: string,
    input: z.infer<typeof recordZakahPaymentSchema>,
  ) {
    return this.db.forTenant(tenantId, (tx) =>
      this.payZakah(tx, tenantId, userId, assessmentId, input),
    );
  }

  /** Pays an assessment inside the caller's transaction. */
  async payZakah(
    tx: Tx,
    tenantId: string,
    userId: string,
    assessmentId: string,
    input: z.infer<typeof recordZakahPaymentSchema>,
  ) {
    const a = (
      await tx.query<{
        id: string;
        assessment_no: string;
        zakah_due_kobo: string;
        paid_kobo: string;
        status: string;
        accrual_entry_id: string | null;
        payer: string;
      }>(
        `SELECT id, assessment_no, zakah_due_kobo::text, paid_kobo::text, status, accrual_entry_id, payer
           FROM zakah_assessments WHERE id = $1 FOR UPDATE`,
        [assessmentId],
      )
    ).rows[0];
    if (!a) throw fail('NOT_FOUND', 404, 'Zakah assessment not found.');
    if (a.status === 'draft' || a.status === 'paid')
      throw fail('INVALID_STATE', 409, `Cannot record payment for a ${a.status} assessment.`);
    const due = BigInt(a.zakah_due_kobo);
    const paid = BigInt(a.paid_kobo);
    const amt = BigInt(input.amountKobo);
    if (paid + amt > due)
      throw fail('VALIDATION_ERROR', 400, 'Payment exceeds remaining Zakah due.');

    const payId = randomUUID();
    if (a.payer === 'owner') await ensureMapped(tx, tenantId, ['OWNER_DRAWINGS']);
    const debitKey =
      a.payer === 'owner'
        ? 'OWNER_DRAWINGS'
        : a.accrual_entry_id
          ? 'ZAKAH_PAYABLE'
          : 'ZAKAH_DISTRIBUTION';
    const from =
      input.method === 'in_kind'
        ? { accountCode: await this.givenFrom(tx, input.givenFromAccountId) }
        : await ownMoney(tx, input.method, input.bankAccountId);
    const entryId = await this.postEntry(tx, tenantId, {
      entryDate: input.paidDate,
      sourceType: 'zakah_payment',
      sourceId: payId,
      currency: 'NGN',
      memo: `Zakah payment to ${input.recipientName} (${a.assessment_no})`,
      postedBy: userId,
      lines: [
        { accountKey: debitKey, debit: amt },
        { ...from, credit: amt },
      ],
    });
    await tx.query(
      `INSERT INTO zakah_payments (
         id, tenant_id, assessment_id, amount_kobo, paid_date, method, recipient_name, beneficiary_id, notes, entry_id, created_by
       ) VALUES ($1, $2, $3, $4::bigint, $5::date, $6, $7, $8, $9, $10, $11)`,
      [
        payId,
        tenantId,
        assessmentId,
        amt.toString(),
        input.paidDate,
        input.method,
        input.recipientName,
        input.beneficiaryId ?? null,
        input.notes ?? null,
        entryId,
        userId,
      ],
    );
    const status = await this.setZakahPaid(tx, assessmentId, paid + amt, due);
    return { id: payId, status, entryId };
  }

  private async setZakahPaid(tx: Tx, id: string, paid: bigint, due: bigint) {
    const status = paid >= due ? 'paid' : paid > 0n ? 'partly_paid' : 'approved';
    await tx.query(
      `UPDATE zakah_assessments SET paid_kobo = $2::bigint, status = $3, updated_at = now() WHERE id = $1`,
      [id, paid.toString(), status],
    );
    return status;
  }

  /** What was given away in kind has to leave the account that held it. */
  private async givenFrom(tx: Tx, accountId?: string): Promise<string> {
    if (!accountId)
      throw fail(
        'GIVEN_FROM_REQUIRED',
        422,
        'Choose the account that held what was given. For goods from your stock, take them out of stock first and choose the account they were moved to.',
      );
    const x = (
      await tx.query(
        `SELECT code, type, is_control FROM accounts WHERE id = $1 AND is_active AND subtype IS DISTINCT FROM 'header'`,
        [accountId],
      )
    ).rows[0];
    if (!x) throw fail('ACCOUNT_NOT_FOUND', 422, 'Account not found');
    if (x.is_control || (x.type !== 'asset' && x.type !== 'expense'))
      throw fail(
        'INVALID_GIVEN_FROM',
        422,
        'Choose an asset or expense account that is not kept by a register such as stock',
      );
    return x.code as string;
  }

  /** Takes back a payment recorded by mistake or returned. The assessment is owed again. */
  async reverseZakahPayment(
    tenantId: string,
    userId: string,
    paymentId: string,
    input: z.infer<typeof reverseZakahPaymentSchema>,
  ) {
    return this.db.forTenant(tenantId, async (tx) => {
      const p = (
        await tx.query(
          `SELECT p.id, p.amount_kobo::text AS amount, p.entry_id, p.reversed_at, a.id AS assessment_id, a.paid_kobo::text AS paid, a.zakah_due_kobo::text AS due
             FROM zakah_payments p JOIN zakah_assessments a ON a.id = p.assessment_id
            WHERE p.id = $1 FOR UPDATE OF a`,
          [paymentId],
        )
      ).rows[0];
      if (!p) throw fail('NOT_FOUND', 404, 'Zakah payment not found.');
      if (p.reversed_at)
        throw fail('ALREADY_REVERSED', 409, 'This payment has already been reversed.');
      const rev = p.entry_id
        ? (
            await this.posting.reverse(tx, tenantId, p.entry_id, {
              entryDate: input.date,
              memo: `Zakah payment reversed: ${input.reason}`,
              postedBy: userId,
            })
          ).id
        : null;
      await tx.query(
        `UPDATE zakah_payments SET reversal_entry_id = $2, reversed_at = now(), reverse_reason = $3 WHERE id = $1`,
        [paymentId, rev, input.reason],
      );
      const status = await this.setZakahPaid(
        tx,
        p.assessment_id,
        BigInt(p.paid) - BigInt(p.amount),
        BigInt(p.due),
      );
      await this.audit.record(tx, {
        module: 'islamic',
        action: 'zakah.payment_reversed',
        category: 'financial',
        entityType: 'zakah_payment',
        entityId: paymentId,
        summary: input.reason,
      });
      return { status, entryId: rev };
    });
  }

  /**
   * The Zakah calculator's working as a PDF or Word document. Nothing is saved: the figures typed in are worked
   * through here again, with today's nisab and the business's rate, so the document matches the rules, not the browser.
   */
  async zakahCalculatorExport(
    tenantId: string,
    input: { standard?: 'gold' | 'silver'; values: Record<string, string> },
    format: 'pdf' | 'doc',
  ): Promise<{ content: Buffer; mime: string; fileName: string }> {
    const ctx = await this.db.forTenant(tenantId, async (tx) => {
      const settings = (
        await tx.query<{ nisab_standard: 'gold' | 'silver'; rate_bps: number }>(
          `SELECT nisab_standard, rate_bps FROM zakah_settings WHERE tenant_id = $1`,
          [tenantId],
        )
      ).rows[0];
      const standard = input.standard ?? settings?.nisab_standard ?? 'gold';
      const nisab = (
        await tx.query<{
          weight_grams: string;
          price_per_gram_kobo: string;
          nisab_kobo: string;
          effective_date: string;
          source_note: string;
        }>(
          `SELECT weight_grams::text, price_per_gram_kobo::text, nisab_kobo::text, effective_date::text, source_note
             FROM zakah_nisab_rates WHERE standard = $1
            ORDER BY effective_date DESC, created_at DESC LIMIT 1`,
          [standard],
        )
      ).rows[0];
      const company = (
        await tx.query<{ name: string }>(`SELECT name FROM tenants WHERE id = $1`, [tenantId])
      ).rows[0]?.name;
      return {
        standard,
        rateBps: settings?.rate_bps || 250,
        nisab,
        company: company ?? 'Your business',
      };
    });
    const amount = (key: string) => {
      const raw = input.values[key];
      return raw && /^\d+$/.test(raw) ? BigInt(raw) : 0n;
    };
    const assets = ZAKAH_CALC_ASSETS.map(([k, l]) => [l, amount(k)] as [string, bigint]);
    const liabilities = ZAKAH_CALC_LIABILITIES.map(([k, l]) => [l, amount(k)] as [string, bigint]);
    const totalAssets = assets.reduce((s, [, v]) => s + v, 0n);
    const totalOwed = liabilities.reduce((s, [, v]) => s + v, 0n);
    const base = totalAssets > totalOwed ? totalAssets - totalOwed : 0n;
    const nisabKobo = ctx.nisab ? BigInt(ctx.nisab.nisab_kobo) : null;
    const reaches = nisabKobo === null ? null : base >= nisabKobo;
    const due = reaches ? (base * BigInt(ctx.rateBps) + 5000n) / 10000n : 0n;
    const preparedOn = new Date().toLocaleDateString('en-NG', {
      day: 'numeric',
      month: 'long',
      year: 'numeric',
      timeZone: 'Africa/Lagos',
    });
    const w: ZakahWorking = {
      company: ctx.company,
      preparedOn,
      standard: ctx.standard,
      nisab: ctx.nisab
        ? {
            kobo: BigInt(ctx.nisab.nisab_kobo),
            grams: ctx.nisab.weight_grams,
            pricePerGramKobo: BigInt(ctx.nisab.price_per_gram_kobo),
            effectiveDate: ctx.nisab.effective_date,
            source: ctx.nisab.source_note,
          }
        : null,
      rateBps: ctx.rateBps,
      assets,
      liabilities,
      totalAssets,
      totalOwed,
      base,
      reaches,
      due,
    };
    const stamp = lagosDate(new Date());
    return format === 'pdf'
      ? {
          content: await zakahWorkingPdf(w),
          mime: 'application/pdf',
          fileName: `zakah-calculation-${stamp}.pdf`,
        }
      : {
          content: zakahWorkingDoc(w),
          mime: 'application/msword',
          fileName: `zakah-calculation-${stamp}.doc`,
        };
  }

  async zakahCertificatePdf(tenantId: string, assessmentId: string): Promise<Buffer> {
    const data = await this.db.forTenant(tenantId, async (tx) => {
      const q = await tx.query<{
        assessment_no: string;
        assessment_date: string;
        hijri_date: string;
        nisab_standard: string;
        zakatable_base_kobo: string;
        zakah_due_kobo: string;
        paid_kobo: string;
        status: string;
      }>(`SELECT * FROM zakah_assessments WHERE id = $1`, [assessmentId]);
      const t = await tx.query<{ name: string }>(`SELECT name FROM tenants WHERE id = $1`, [
        tenantId,
      ]);
      if (!q.rows[0]) throw fail('NOT_FOUND', 404, 'Zakah assessment not found.');
      return { a: q.rows[0], company: t.rows[0]?.name ?? 'Barakah Business' };
    });

    return buildSimplePdf(`Zakah Assessment Certificate (${data.a.assessment_no})`, [
      ['Organisation', data.company],
      ['Assessment No', data.a.assessment_no],
      ['Gregorian Date', data.a.assessment_date],
      ['Hijri Date', data.a.hijri_date],
      ['Nisab Standard', data.a.nisab_standard.toUpperCase()],
      ['Zakatable Base', formatKoboLabel(BigInt(data.a.zakatable_base_kobo))],
      ['Zakah Due', formatKoboLabel(BigInt(data.a.zakah_due_kobo))],
      ['Zakah Paid', formatKoboLabel(BigInt(data.a.paid_kobo))],
      ['Status', data.a.status.toUpperCase()],
    ]);
  }

  // ---------------------------------------------------------------- Funds, Donors, Campaigns & Donations

  async listFundsOverview(tenantId: string, canSeeAnonymousDonors: boolean) {
    return this.db.forTenant(tenantId, async (tx) => {
      const funds = (
        await tx.query(
          `SELECT f.id, f.code, f.name, f.fund_type, f.purpose, f.restricted, f.opening_balance_kobo::text, f.current_balance_kobo::text, f.currency,
                  f.treatment, f.posting, f.administrator, f.owner_name, f.bank_account_id, b.name AS bank_name
             FROM islamic_funds f LEFT JOIN bank_accounts b ON b.id = f.bank_account_id ORDER BY f.name ASC`,
        )
      ).rows;
      const defaultTreatment =
        (await tx.query(`SELECT fund_treatment FROM tenant_settings`)).rows[0]?.fund_treatment ??
        null;
      const donors = (
        await tx.query(
          `SELECT id, donor_type,
                  CASE WHEN anonymous AND $1::boolean = false THEN 'Anonymous Donor' ELSE name END AS name,
                  CASE WHEN anonymous AND $1::boolean = false THEN NULL ELSE email END AS email,
                  CASE WHEN anonymous AND $1::boolean = false THEN NULL ELSE phone END AS phone,
                  anonymous
             FROM islamic_donors ORDER BY created_at DESC`,
          [canSeeAnonymousDonors],
        )
      ).rows;
      const campaigns = (
        await tx.query(
          `SELECT c.id, c.fund_id, f.name AS fund_name, c.name, c.description,
                  c.target_amount_kobo::text, c.start_date::text, c.end_date::text, c.status, c.payment_url,
                  COALESCE((SELECT SUM(d.amount_kobo) FROM islamic_donations d WHERE d.campaign_id = c.id), 0)::text AS raised_kobo
             FROM islamic_campaigns c
             JOIN islamic_funds f ON f.id = c.fund_id
            ORDER BY c.start_date DESC`,
        )
      ).rows.map((c) => ({
        ...c,
        share_token: this.appealShareToken(tenantId, c.id as string),
        share_url: this.appealShareUrl(tenantId, c.id as string),
      }));
      const donations = (
        await tx.query(
          `SELECT d.id, d.receipt_no, d.fund_id, f.name AS fund_name, d.campaign_id,
                  CASE WHEN dn.anonymous AND $1::boolean = false THEN 'Anonymous Donor' ELSE COALESCE(dn.name, 'Walk-in / General') END AS donor_name,
                  d.amount_kobo::text, d.donation_date::text, d.method, d.notes
             FROM islamic_donations d
             JOIN islamic_funds f ON f.id = d.fund_id
             LEFT JOIN islamic_donors dn ON dn.id = d.donor_id
            ORDER BY d.donation_date DESC, d.created_at DESC
            LIMIT 100`,
          [canSeeAnonymousDonors],
        )
      ).rows;
      return { funds, donors, campaigns, donations, defaultTreatment };
    });
  }

  async createFund(
    tenantId: string,
    userId: string,
    input: z.infer<typeof createIslamicFundSchema>,
  ) {
    return this.db.forTenant(tenantId, async (tx) => {
      const id = randomUUID();
      const usual = (await tx.query(`SELECT fund_treatment FROM tenant_settings`)).rows[0]
        ?.fund_treatment as FundTreatment | null | undefined;
      const treatment = input.treatment ?? usual ?? 'own';
      if (input.bankAccountId) await ownMoney(tx, 'bank_transfer', input.bankAccountId);
      const opening = BigInt(input.openingBalanceKobo);
      const today =
        input.openingDate ?? new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Lagos' });
      try {
        await tx.query(
          `INSERT INTO islamic_funds (
             id, tenant_id, code, name, fund_type, purpose, restricted,
             opening_balance_kobo, current_balance_kobo, account_id, created_by,
             treatment, posting, bank_account_id, administrator, owner_name, opening_date
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::bigint, $8::bigint, $9, $10, $11, 'dedicated', $12, $13, $14, $15::date)`,
          [
            id,
            tenantId,
            input.code.toUpperCase(),
            input.name,
            input.fundType,
            input.purpose,
            input.restricted,
            input.openingBalanceKobo,
            input.accountId ?? null,
            userId,
            treatment,
            input.bankAccountId ?? null,
            input.administrator || null,
            input.ownerName || null,
            opening > 0n ? today : null,
          ],
        );
      } catch (e) {
        if ((e as { code?: string }).code === '23505') {
          throw fail('CONFLICT', 409, 'A fund with that code already exists.');
        }
        throw e;
      }
      const fund = await lockFund(tx, tenantId, id);
      let entryId: string | null = null;
      if (opening > 0n) {
        const money = fundMoney(fund);
        entryId = await this.postEntry(tx, tenantId, {
          entryDate: today,
          sourceType: 'fund_opening',
          sourceId: id,
          journalType: 'J02',
          currency: 'NGN',
          memo: `Opening balance of ${fund.name}`,
          postedBy: userId,
          lines: [
            { ...money, debit: opening, fundId: id },
            { accountKey: fundKey(fund), credit: opening, fundId: id },
            // money already counted in the bank was counted as the owner's; both are put right
            ...(input.openingInBooks
              ? ([
                  { accountKey: 'OWNER_CAPITAL', debit: opening },
                  { accountKey: 'BANK_DEFAULT', credit: opening },
                ] as const)
              : []),
          ],
        });
        await tx.query(`UPDATE islamic_funds SET opening_entry_id = $2 WHERE id = $1`, [
          id,
          entryId,
        ]);
      }
      await this.audit.record(tx, {
        module: 'islamic',
        action: 'fund.created',
        category: 'financial',
        entityType: 'islamic_fund',
        entityId: id,
        changes: { treatment: { to: treatment }, openingBalanceKobo: { to: opening.toString() } },
      });
      return { id, treatment, entryId };
    });
  }

  async createDonor(tenantId: string, input: z.infer<typeof createIslamicDonorSchema>) {
    return this.db.forTenant(tenantId, async (tx) => {
      const id = randomUUID();
      await tx.query(
        `INSERT INTO islamic_donors (id, tenant_id, donor_type, name, email, phone, anonymous)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          id,
          tenantId,
          input.donorType,
          input.name,
          input.email ?? null,
          input.phone ?? null,
          input.anonymous,
        ],
      );
      return { id };
    });
  }

  async createCampaign(tenantId: string, input: z.infer<typeof createIslamicCampaignSchema>) {
    return this.db.forTenant(tenantId, async (tx) => {
      const id = randomUUID();
      await tx.query(
        `INSERT INTO islamic_campaigns (id, tenant_id, fund_id, name, description, target_amount_kobo, start_date, end_date, payment_url)
         VALUES ($1, $2, $3, $4, $5, $6::bigint, $7::date, $8::date, $9)`,
        [
          id,
          tenantId,
          input.fundId,
          input.name,
          input.description ?? null,
          input.targetAmountKobo,
          input.startDate,
          input.endDate ?? null,
          input.paymentUrl ?? null,
        ],
      );
      return { id };
    });
  }

  async recordDonation(
    tenantId: string,
    userId: string,
    input: z.infer<typeof recordDonationSchema>,
    /** more to keep with the donation, or nothing is kept at all */
    also?: (tx: Tx, donationId: string) => Promise<void>,
  ) {
    return this.db.forTenant(tenantId, async (tx) => {
      const fund = await lockFund(tx, tenantId, input.fundId);

      const id = randomUUID();
      const receiptNo = refNo('DON');
      const amt = BigInt(input.amountKobo);
      const kind =
        input.kind ??
        (input.method === 'cash'
          ? 'cash'
          : input.method === 'in_kind'
            ? input.items?.length
              ? 'items'
              : 'other'
            : 'money');
      const method =
        kind === 'cash' ? 'cash' : kind === 'items' || kind === 'other' ? 'in_kind' : input.method!;

      // Items may be counted without a price, and then the books have nothing to record. A value given to them is
      // held as donated goods until they are given out.
      const dedicated = fund.posting === 'dedicated';
      if (method === 'in_kind' && amt > 0n && dedicated) {
        if (fund.fund_type === 'waqf' && fund.treatment === 'own')
          throw fail(
            'REGISTER_WAQF_ASSET',
            422,
            'Add property or goods given as Waqf to the Waqf register, so the asset itself is kept.',
          );
        await ensureMapped(tx, tenantId, ['IN_KIND_ASSETS']);
      }
      const entryId =
        amt === 0n || (method === 'in_kind' && !dedicated)
          ? null
          : await this.postEntry(tx, tenantId, {
              entryDate: input.donationDate,
              sourceType: 'islamic_donation',
              journalType: FUND_JOURNAL[fund.fund_type],
              sourceId: id,
              currency: 'NGN',
              memo: `Donation ${receiptNo} to ${fund.name}`,
              postedBy: userId,
              lines: [
                {
                  ...(method === 'in_kind'
                    ? { accountKey: 'IN_KIND_ASSETS' as const }
                    : fundMoney(fund, method)),
                  debit: amt,
                  fundId: fund.id,
                },
                { accountKey: fundKey(fund), credit: amt, fundId: fund.id },
              ],
            });

      await tx.query(
        `INSERT INTO islamic_donations (
           id, tenant_id, receipt_no, donor_id, fund_id, campaign_id, amount_kobo, donation_date, method, notes, entry_id, created_by,
           donation_kind, description
         ) VALUES ($1, $2, $3, $4, $5, $6, $7::bigint, $8::date, $9, $10, $11, $12, $13, $14)`,
        [
          id,
          tenantId,
          receiptNo,
          input.donorId ?? null,
          input.fundId,
          input.campaignId ?? null,
          amt.toString(),
          input.donationDate,
          method,
          input.notes ?? null,
          entryId,
          userId,
          kind,
          input.description?.trim() || null,
        ],
      );

      if (kind === 'items') {
        for (const line of input.items ?? []) {
          const itemId = line.itemId
            ? (
                await tx.query<{ id: string }>(
                  `SELECT id FROM foundation_stock_items WHERE id = $1`,
                  [line.itemId],
                )
              ).rows[0]?.id
            : (
                await tx.query<{ id: string }>(
                  `INSERT INTO foundation_stock_items (tenant_id, name, unit, created_by)
                   VALUES ($1, $2, $3, $4)
                   ON CONFLICT (tenant_id, lower(btrim(name)), lower(btrim(unit)))
                   DO UPDATE SET is_active = true
                   RETURNING id`,
                  [tenantId, line.name!.trim(), line.unit!.trim(), userId],
                )
              ).rows[0]?.id;
          if (!itemId) throw fail('NOT_FOUND', 404, 'One of the items was not found.');
          await tx.query(
            `INSERT INTO foundation_stock_moves
               (tenant_id, item_id, direction, quantity, donation_id, move_date, created_by)
             VALUES ($1, $2, 'in', $3, $4, $5::date, $6)`,
            [tenantId, itemId, line.quantity, id, input.donationDate, userId],
          );
        }
      }

      if (amt > 0n) {
        await tx.query(
          `UPDATE islamic_funds
              SET current_balance_kobo = current_balance_kobo + $2::bigint, updated_at = now()
            WHERE id = $1`,
          [fund.id, amt.toString()],
        );
      }
      await also?.(tx, id);

      return { id, receiptNo, entryId };
    });
  }

  async donationReceiptPdf(tenantId: string, donationId: string): Promise<Buffer> {
    const data = await this.db.forTenant(tenantId, async (tx) => {
      const q = await tx.query<{
        receipt_no: string;
        fund_name: string;
        donor_name: string;
        amount_kobo: string;
        donation_date: string;
        method: string;
        notes: string | null;
        donation_kind: string;
        description: string | null;
        items_summary: string | null;
      }>(
        `SELECT d.receipt_no, f.name AS fund_name,
                CASE WHEN dn.anonymous THEN 'Anonymous Donor' ELSE COALESCE(dn.name, 'General Donor') END AS donor_name,
                d.amount_kobo::text, d.donation_date::text, d.method, d.notes,
                d.donation_kind, d.description,
                (SELECT string_agg(rtrim(rtrim(m.quantity::text, '0'), '.') || ' ' || i.unit || ' ' || i.name,
                                   ', ' ORDER BY i.name)
                   FROM foundation_stock_moves m JOIN foundation_stock_items i ON i.id = m.item_id
                  WHERE m.donation_id = d.id) AS items_summary
           FROM islamic_donations d
           JOIN islamic_funds f ON f.id = d.fund_id
           LEFT JOIN islamic_donors dn ON dn.id = d.donor_id
          WHERE d.id = $1`,
        [donationId],
      );
      if (!q.rows[0]) throw fail('NOT_FOUND', 404, 'Donation receipt not found.');
      const t = await tx.query<{ name: string }>(`SELECT name FROM tenants WHERE id = $1`, [
        tenantId,
      ]);
      return { d: q.rows[0], company: t.rows[0]?.name ?? 'Barakah Business' };
    });

    return buildSimplePdf(`Official Donation Receipt (${data.d.receipt_no})`, [
      ['Organisation', data.company],
      ['Receipt No', data.d.receipt_no],
      ['Donor', data.d.donor_name],
      ['Fund', data.d.fund_name],
      ...(data.d.items_summary
        ? ([['Items received', data.d.items_summary]] as [string, string][])
        : []),
      ...(BigInt(data.d.amount_kobo) > 0n || !data.d.items_summary
        ? ([['Amount', formatKoboLabel(BigInt(data.d.amount_kobo))]] as [string, string][])
        : []),
      ['Date', data.d.donation_date],
      [
        'Given as',
        data.d.donation_kind === 'items'
          ? 'Items (in kind)'
          : data.d.donation_kind === 'other'
            ? 'Other (in kind)'
            : data.d.method.replace(/_/g, ' '),
      ],
      ...(data.d.description ? ([['Description', data.d.description]] as [string, string][]) : []),
      ['Notes', data.d.notes ?? '—'],
    ]);
  }

  async getFundMovementReport(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const { rows } = await tx.query<{
        id: string;
        code: string;
        name: string;
        fund_type: string;
        restricted: boolean;
        opening_balance_kobo: string;
        total_in_kobo: string;
        total_out_kobo: string;
        other_in_kobo: string;
        other_out_kobo: string;
        current_balance_kobo: string;
      }>(
        `SELECT f.id, f.code, f.name, f.fund_type, f.restricted, f.opening_balance_kobo::text,
                COALESCE((SELECT SUM(d.amount_kobo) FROM islamic_donations d WHERE d.fund_id = f.id), 0)::text AS total_in_kobo,
                COALESCE((SELECT SUM(b.amount_kobo) FROM islamic_disbursements b WHERE b.fund_id = f.id AND b.status = 'paid'), 0)::text AS total_out_kobo,
                COALESCE((SELECT SUM(e.amount_kobo) FROM islamic_fund_entries e WHERE e.fund_id = f.id AND e.amount_kobo > 0), 0)::text AS other_in_kobo,
                COALESCE((SELECT -SUM(e.amount_kobo) FROM islamic_fund_entries e WHERE e.fund_id = f.id AND e.amount_kobo < 0), 0)::text AS other_out_kobo,
                f.current_balance_kobo::text
           FROM islamic_funds f
          ORDER BY f.restricted DESC, f.name ASC`,
      );
      return {
        funds: rows.map((r) => {
          const mv = computeFundMovement({
            openingBalanceKobo: BigInt(r.opening_balance_kobo),
            totalInKobo: BigInt(r.total_in_kobo) + BigInt(r.other_in_kobo),
            totalOutKobo: BigInt(r.total_out_kobo) + BigInt(r.other_out_kobo),
          });
          return {
            id: r.id,
            code: r.code,
            name: r.name,
            fundType: r.fund_type,
            restricted: r.restricted,
            openingBalanceKobo: mv.openingBalanceKobo.toString(),
            totalInKobo: mv.totalInKobo.toString(),
            totalOutKobo: mv.totalOutKobo.toString(),
            closingBalanceKobo: mv.closingBalanceKobo.toString(),
          };
        }),
      };
    });
  }

  // ---------------------------------------------------------------- Beneficiaries & Disbursements

  async listDisbursementsOverview(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const beneficiaries = (
        await tx.query(
          `SELECT id, name, category, phone, household_size, address, status
             FROM islamic_beneficiaries ORDER BY name ASC`,
        )
      ).rows;
      const disbursements = (
        await tx.query(
          `SELECT d.id, d.disbursement_no, d.fund_id, f.name AS fund_name, d.beneficiary_id,
                  b.name AS beneficiary_name, d.amount_kobo::text, d.purpose,
                  d.disbursement_date::text, d.method, d.status, d.decision_note, d.requested_by,
                  f.fund_type, b.category AS beneficiary_category, d.project_id, p.name AS project_name
             FROM islamic_disbursements d
             JOIN islamic_funds f ON f.id = d.fund_id
             JOIN islamic_beneficiaries b ON b.id = d.beneficiary_id
             LEFT JOIN projects p ON p.id = d.project_id
            ORDER BY d.created_at DESC`,
        )
      ).rows;
      return { beneficiaries, disbursements };
    });
  }

  async createBeneficiary(tenantId: string, input: z.infer<typeof createBeneficiarySchema>) {
    return this.db.forTenant(tenantId, async (tx) => {
      const id = randomUUID();
      await tx.query(
        `INSERT INTO islamic_beneficiaries (id, tenant_id, name, category, phone, household_size, address, notes)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          id,
          tenantId,
          input.name,
          input.category,
          input.phone ?? null,
          input.householdSize ?? null,
          input.address ?? null,
          input.notes ?? null,
        ],
      );
      return { id };
    });
  }

  async requestDisbursement(
    tenantId: string,
    userId: string,
    input: z.infer<typeof createDisbursementSchema>,
  ) {
    return this.db.forTenant(tenantId, async (tx) => {
      const fund = await lockFund(tx, tenantId, input.fundId);
      const bQ = await tx.query<{ category: string; status: string }>(
        `SELECT category, status FROM islamic_beneficiaries WHERE id = $1`,
        [input.beneficiaryId],
      );
      const beneficiary = bQ.rows[0];
      if (!beneficiary) throw fail('NOT_FOUND', 404, 'Beneficiary not found.');
      if (beneficiary.status !== 'active') {
        throw fail(
          'BENEFICIARY_INACTIVE',
          409,
          'This beneficiary is inactive. Reactivate them first.',
        );
      }
      // A cash Waqf fund's balance is the endowment itself; only its returns may be distributed, and those go
      // through the Waqf asset register, which caps distributions at net income. Waqf money held for someone else is
      // there to be passed on.
      if (fund.fund_type === 'waqf' && fund.treatment === 'own') {
        throw fail(
          'WAQF_CAPITAL_PROTECTED',
          409,
          'Waqf capital cannot be paid out. Record its returns against the Waqf asset and distribute them from the Waqf register.',
        );
      }
      // Zakah may only go to the eight asnaf (Qur'an 9:60); general welfare is paid from Sadaqah or other funds.
      if (
        fund.fund_type === 'zakah' &&
        !(ZAKAH_ASNAF as readonly string[]).includes(beneficiary.category)
      ) {
        throw fail(
          'ZAKAH_ASNAF_ONLY',
          422,
          'Zakah can only be paid to the eight eligible categories (asnaf). Pay general welfare from a Sadaqah or general fund.',
        );
      }
      if (input.projectId) {
        const pQ = await tx.query(`SELECT 1 FROM projects WHERE id = $1`, [input.projectId]);
        if (!pQ.rowCount) throw fail('NOT_FOUND', 404, 'Programme not found.');
      }
      if (BigInt(input.amountKobo) > BigInt(fund.current_balance_kobo)) {
        throw fail(
          'INSUFFICIENT_FUND_BALANCE',
          409,
          `Requested disbursement exceeds available balance in ${fund.name}.`,
        );
      }
      const inKind = input.method === 'in_kind' && fund.posting === 'dedicated';
      if (inKind) {
        const goods = (await fundPosition(tx, fund.id)).inKind;
        if (BigInt(input.amountKobo) > goods)
          throw fail(
            'INSUFFICIENT_FUND_BALANCE',
            409,
            `${fund.name} holds donated goods worth ${formatKoboLabel(goods)}.`,
          );
      }
      // money allocated to programmes is reserved for them
      const avail = await loadFundAvailability(tx, input.fundId);
      if (!inKind && BigInt(input.amountKobo) > avail.balanceKobo)
        throw fail(
          'INSUFFICIENT_FUND_BALANCE',
          409,
          `${fund.name} has ${formatKoboLabel(avail.balanceKobo)} in money. The rest is lent out or in donated goods.`,
        );
      if (!inKind && BigInt(input.amountKobo) > spendableFor(avail, input.projectId)) {
        throw fail(
          'INSUFFICIENT_FUND_BALANCE',
          409,
          `Part of ${fund.name} is allocated to programmes. Choose the programme this payment serves, or request no more than ${formatKoboLabel(spendableFor(avail, input.projectId))}.`,
        );
      }
      const id = randomUUID();
      const no = refNo('DSB');
      await tx.query(
        `INSERT INTO islamic_disbursements (
           id, tenant_id, disbursement_no, fund_id, beneficiary_id, amount_kobo, purpose, disbursement_date, method, requested_by, project_id
         ) VALUES ($1, $2, $3, $4, $5, $6::bigint, $7, $8::date, $9, $10, $11)`,
        [
          id,
          tenantId,
          no,
          input.fundId,
          input.beneficiaryId,
          input.amountKobo,
          input.purpose,
          input.disbursementDate,
          input.method,
          userId,
          input.projectId ?? null,
        ],
      );
      return { id, disbursementNo: no, status: 'pending_approval' };
    });
  }

  async decideDisbursement(
    tenantId: string,
    userId: string,
    id: string,
    input: z.infer<typeof decideDisbursementSchema>,
  ) {
    return this.db.forTenant(tenantId, async (tx) => {
      const q = await tx.query<{ status: string; requested_by: string }>(
        `SELECT status, requested_by FROM islamic_disbursements WHERE id = $1 FOR UPDATE`,
        [id],
      );
      const d = q.rows[0];
      if (!d) throw fail('NOT_FOUND', 404, 'Disbursement not found.');
      if (d.status !== 'pending_approval') {
        throw fail('INVALID_STATE', 409, 'Disbursement has already been decided.');
      }
      if (d.requested_by === userId) {
        throw fail('SAME_PERSON', 403, 'Creator cannot approve their own fund disbursement.');
      }
      await tx.query(
        `UPDATE islamic_disbursements
            SET status = $2, decision_note = $3, approved_by = $4, approved_at = now()
          WHERE id = $1`,
        [id, input.decision, input.note ?? null, userId],
      );
      return { status: input.decision };
    });
  }

  async payDisbursement(tenantId: string, userId: string, id: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const q = await tx.query<{
        id: string;
        disbursement_no: string;
        fund_id: string;
        amount_kobo: string;
        disbursement_date: string;
        method: string;
        status: string;
      }>(
        `SELECT id, disbursement_no, fund_id, amount_kobo::text, disbursement_date::text, method, status
           FROM islamic_disbursements WHERE id = $1 FOR UPDATE`,
        [id],
      );
      const d = q.rows[0];
      if (!d) throw fail('NOT_FOUND', 404, 'Disbursement not found.');
      if (d.status !== 'approved') {
        throw fail('INVALID_STATE', 409, 'Only approved disbursements can be paid.');
      }
      const fund = await lockFund(tx, tenantId, d.fund_id);
      const has = await fundPosition(tx, fund.id);
      const dedicated = fund.posting === 'dedicated';
      const goods = d.method === 'in_kind';
      const avail = goods ? (dedicated ? has.inKind : has.balance) : has.cash;
      const amt = BigInt(d.amount_kobo);
      if (amt > avail) {
        throw fail('INSUFFICIENT_FUND_BALANCE', 409, 'Disbursement exceeds current fund balance.');
      }

      if (goods && dedicated) await ensureMapped(tx, tenantId, ['IN_KIND_ASSETS']);
      const entryId =
        goods && !dedicated
          ? null
          : await this.postEntry(tx, tenantId, {
              entryDate: d.disbursement_date,
              sourceType: 'islamic_disbursement',
              journalType: FUND_JOURNAL[fund.fund_type],
              sourceId: d.id,
              currency: 'NGN',
              memo: `Fund disbursement ${d.disbursement_no}`,
              postedBy: userId,
              lines: [
                { accountKey: fundKey(fund), debit: amt, fundId: fund.id },
                {
                  ...(goods
                    ? { accountKey: 'IN_KIND_ASSETS' as const }
                    : fundMoney(fund, d.method)),
                  credit: amt,
                  fundId: fund.id,
                },
              ],
            });

      await tx.query(
        `UPDATE islamic_funds SET current_balance_kobo = current_balance_kobo - $2::bigint, updated_at = now() WHERE id = $1`,
        [d.fund_id, amt.toString()],
      );
      await tx.query(
        `UPDATE islamic_disbursements SET status = 'paid', entry_id = $2, paid_at = now() WHERE id = $1`,
        [d.id, entryId],
      );

      return { status: 'paid', entryId };
    });
  }

  // ---------------------------------------------------------------- Waqf

  async listWaqfOverview(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const assets = (
        await tx.query(
          `SELECT w.id, w.asset_code, w.name, w.asset_type, w.capital_value_kobo::text,
                  w.purpose, w.acquired_date::text, w.status, w.acquisition_type, w.donor_name,
                  w.fund_id, f.name AS fund_name, f.treatment, w.book_value_kobo::text,
                  w.deed_reference, w.deed_date::text, w.beneficiaries,
                  (SELECT count(*)::int FROM attachments t WHERE t.entity_type='waqf_asset' AND t.entity_id = w.id) AS documents,
                  COALESCE((SELECT SUM(t.amount_kobo) FROM waqf_transactions t WHERE t.waqf_asset_id = w.id AND t.txn_type = 'income'), 0)::text AS total_income_kobo,
                  COALESCE((SELECT SUM(t.amount_kobo) FROM waqf_transactions t WHERE t.waqf_asset_id = w.id AND t.txn_type = 'expense'), 0)::text AS total_expense_kobo,
                  COALESCE((SELECT SUM(t.amount_kobo) FROM waqf_transactions t WHERE t.waqf_asset_id = w.id AND t.txn_type = 'distribution'), 0)::text AS total_distributed_kobo
             FROM waqf_assets w LEFT JOIN islamic_funds f ON f.id = w.fund_id ORDER BY w.created_at DESC`,
        )
      ).rows;
      return {
        assets: assets.map((a) => ({
          ...a,
          distributableIncomeKobo: computeWaqfDistributableIncome({
            totalIncomeKobo: BigInt(a.total_income_kobo),
            totalExpenseKobo: BigInt(a.total_expense_kobo),
            totalDistributedKobo: BigInt(a.total_distributed_kobo),
          }).toString(),
        })),
      };
    });
  }

  async createWaqfAsset(
    tenantId: string,
    userId: string,
    input: z.infer<typeof createWaqfAssetSchema>,
  ) {
    return this.db.forTenant(tenantId, async (tx) => {
      const id = randomUUID();
      await tx.query(
        `INSERT INTO waqf_assets (id, tenant_id, asset_code, name, asset_type, capital_value_kobo, purpose, acquired_date,
                                  acquisition_type, donor_name, deed_reference, deed_date, beneficiaries)
         VALUES ($1, $2, $3, $4, $5, $6::bigint, $7, $8::date, $9, $10, $11, $12::date, $13::jsonb)`,
        [
          id,
          tenantId,
          input.assetCode.toUpperCase(),
          input.name,
          input.assetType,
          input.capitalValueKobo,
          input.purpose,
          input.acquiredDate,
          input.acquisitionType,
          input.acquisitionType === 'donated' ? input.donorName?.trim() || null : null,
          input.deedReference || null,
          input.deedDate ?? null,
          JSON.stringify(input.beneficiaries ?? []),
        ],
      );
      const entryId = input.fundId
        ? await this.waqfAssetIntoBooks(tx, tenantId, userId, id, {
            fundId: input.fundId,
            date: input.acquiredDate,
          })
        : null;
      return { id, entryId };
    });
  }

  /** The deed, the beneficiaries and the purpose. What it is worth changes only through the books. */
  async updateWaqfAsset(tenantId: string, id: string, i: z.infer<typeof updateWaqfAssetSchema>) {
    return this.db.forTenant(tenantId, async (tx) => {
      const cur = (
        await tx.query(
          `SELECT name, purpose, deed_reference, deed_date::text, beneficiaries FROM waqf_assets WHERE id=$1 FOR UPDATE`,
          [id],
        )
      ).rows[0];
      if (!cur) throw fail('WAQF_ASSET_NOT_FOUND', 404, 'Waqf asset not found');
      const next = {
        purpose: i.purpose ?? cur.purpose,
        deedReference: i.deedReference === undefined ? cur.deed_reference : i.deedReference || null,
        deedDate: i.deedDate === undefined ? cur.deed_date : i.deedDate,
        beneficiaries: i.beneficiaries ?? cur.beneficiaries,
      };
      await tx.query(
        `UPDATE waqf_assets SET purpose=$2, deed_reference=$3, deed_date=$4::date, beneficiaries=$5::jsonb WHERE id=$1`,
        [id, next.purpose, next.deedReference, next.deedDate, JSON.stringify(next.beneficiaries)],
      );
      await this.audit.record(tx, {
        module: 'islamic',
        action: 'waqf_asset_edited',
        category: 'financial',
        entityType: 'waqf_asset',
        entityId: id,
        summary: `Waqf asset ${cur.name}: deed or beneficiaries changed`,
        changes: {
          purpose: { from: cur.purpose, to: next.purpose },
          deedReference: { from: cur.deed_reference, to: next.deedReference },
          deedDate: { from: cur.deed_date, to: next.deedDate },
          beneficiaries: { from: cur.beneficiaries, to: next.beneficiaries },
        },
      });
      return { id };
    });
  }

  /**
   * Puts a Waqf asset in the books of its fund. What was given adds to the capital; what was bought or built with
   * Waqf money only changes its form. An asset held for someone else is not the organisation's, so only its income
   * and payments are recorded.
   */
  async waqfAssetIntoBooks(
    tx: Tx,
    tenantId: string,
    userId: string,
    assetId: string,
    to: { fundId: string; date: string; bringingIn?: boolean },
  ): Promise<string | null> {
    const w = (
      await tx.query(
        `SELECT id, name, asset_type, capital_value_kobo::text AS value, acquisition_type, fund_id FROM waqf_assets WHERE id = $1 FOR UPDATE`,
        [assetId],
      )
    ).rows[0];
    if (!w) throw fail('NOT_FOUND', 404, 'Waqf asset not found.');
    if (w.fund_id) throw fail('ALREADY_IN_BOOKS', 409, 'This asset is already in the books.');
    const fund = await lockFund(tx, tenantId, to.fundId);
    if (fund.fund_type !== 'waqf')
      throw fail('NOT_A_WAQF_FUND', 422, 'A Waqf asset belongs to a Waqf fund.');
    if (fund.posting !== 'dedicated')
      throw fail(
        'FUND_NOT_SET_UP',
        409,
        `Set up the accounts of ${fund.name} first, on the fund accounts page.`,
      );
    const value = BigInt(w.value);
    const cash = w.asset_type === 'cash_waqf';
    const given = w.acquisition_type === 'donated' || to.bringingIn === true;
    let entryId: string | null = null;
    const free = (await fundPosition(tx, fund.id)).cash;
    // cash Waqf is recorded when it is received; here it is only named, or it would be counted twice
    if (cash && value > free)
      throw fail(
        'RECORD_WAQF_RECEIVED_FIRST',
        409,
        `${fund.name} has ${formatKoboLabel(free)} in money. Record the cash as Waqf received first.`,
      );
    if (fund.treatment === 'own' && !cash) {
      if (!given && value > free)
        throw fail(
          'INSUFFICIENT_FUND_BALANCE',
          409,
          `${fund.name} has ${formatKoboLabel(free)} of its capital in money.`,
        );
      const asset = await this.waqfAssetKey(tx, tenantId, w.asset_type);
      entryId = await this.postEntry(tx, tenantId, {
        entryDate: to.date,
        sourceType: 'waqf_asset',
        sourceId: assetId,
        journalType: 'J33',
        currency: 'NGN',
        memo: `Waqf asset ${w.name}`,
        postedBy: userId,
        lines: [
          { accountKey: asset, debit: value, fundId: fund.id },
          {
            ...(given ? { accountKey: fundKey(fund) } : fundMoney(fund)),
            credit: value,
            fundId: fund.id,
          },
        ],
      });
      if (given)
        await changeFund(tx, tenantId, {
          fundId: fund.id,
          kind: 'waqf_asset',
          amount: value,
          date: to.date,
          description: w.name,
          sourceId: assetId,
          entryId,
          userId,
        });
    }
    await tx.query(
      `UPDATE waqf_assets SET fund_id = $2, entry_id = $3, book_value_kobo = $4::bigint WHERE id = $1`,
      [assetId, fund.id, entryId, (entryId ? value : 0n).toString()],
    );
    return entryId;
  }

  private async waqfAssetKey(tx: Tx, tenantId: string, type: string) {
    const key = type === 'investment' ? 'WAQF_INVESTMENTS' : 'WAQF_PROPERTY';
    await ensureMapped(tx, tenantId, [key]);
    return key;
  }

  async recordWaqfTransaction(
    tenantId: string,
    userId: string,
    assetId: string,
    input: z.infer<typeof recordWaqfTransactionSchema>,
  ) {
    return this.db.forTenant(tenantId, async (tx) => {
      const w = (
        await tx.query(
          `SELECT id, name, asset_type, status, fund_id, book_value_kobo::text AS book FROM waqf_assets WHERE id = $1 FOR UPDATE`,
          [assetId],
        )
      ).rows[0];
      if (!w) throw fail('NOT_FOUND', 404, 'Waqf asset not found.');
      if (w.status !== 'active') throw fail('INVALID_STATE', 409, 'This asset is no longer held.');
      const amount = BigInt(input.amountKobo);

      if (input.txnType === 'distribution') {
        const totals = (
          await tx.query<{ inc: string; exp: string; dist: string }>(
            `SELECT COALESCE(SUM(amount_kobo) FILTER (WHERE txn_type = 'income'), 0)::text AS inc,
                    COALESCE(SUM(amount_kobo) FILTER (WHERE txn_type = 'expense'), 0)::text AS exp,
                    COALESCE(SUM(amount_kobo) FILTER (WHERE txn_type = 'distribution'), 0)::text AS dist
               FROM waqf_transactions WHERE waqf_asset_id = $1`,
            [assetId],
          )
        ).rows[0]!;
        const avail = computeWaqfDistributableIncome({
          totalIncomeKobo: BigInt(totals.inc),
          totalExpenseKobo: BigInt(totals.exp),
          totalDistributedKobo: BigInt(totals.dist),
        });
        if (amount > avail) {
          throw fail(
            'WAQF_CAPITAL_PROTECTED',
            409,
            'Waqf distribution cannot exceed net distributable income; capital corpus must be preserved.',
          );
        }
      }

      const id = randomUUID();
      const entryId = w.fund_id
        ? await this.postWaqfTransaction(tx, tenantId, userId, w, id, input)
        : null;
      if (!w.fund_id && ['impairment', 'valuation_gain', 'disposal'].includes(input.txnType))
        throw fail(
          'NOT_IN_BOOKS',
          409,
          'Put this asset in the books first, by choosing the Waqf fund it belongs to.',
        );
      await tx.query(
        `INSERT INTO waqf_transactions (id, tenant_id, waqf_asset_id, txn_type, amount_kobo, txn_date, description, beneficiary_id, created_by, entry_id, authority)
         VALUES ($1, $2, $3, $4, $5::bigint, $6::date, $7, $8, $9, $10, $11)`,
        [
          id,
          tenantId,
          assetId,
          input.txnType,
          input.amountKobo,
          input.txnDate,
          input.description,
          input.beneficiaryId ?? null,
          userId,
          entryId,
          input.authority ?? null,
        ],
      );
      return { id, entryId };
    });
  }

  private async postWaqfTransaction(
    tx: Tx,
    tenantId: string,
    userId: string,
    w: { id: string; name: string; asset_type: string; fund_id: string; book: string },
    id: string,
    input: z.infer<typeof recordWaqfTransactionSchema>,
  ): Promise<string> {
    const fund = await lockFund(tx, tenantId, w.fund_id);
    const amount = BigInt(input.amountKobo);
    const book = BigInt(w.book);
    const own = fund.treatment === 'own';
    const money = fundMoney(fund);
    const post = (lines: Parameters<PostingEngine['post']>[2]['lines']) =>
      this.postEntry(tx, tenantId, {
        entryDate: input.txnDate,
        sourceType: 'waqf_transaction',
        sourceId: id,
        journalType: input.txnType === 'impairment' ? 'J40' : 'J33',
        currency: 'NGN',
        memo: `${w.name}: ${input.description}`,
        postedBy: userId,
        lines: lines.map((l) => ({ ...l, fundId: fund.id })),
      });
    const change = (kind: string, by: bigint, entryId: string) =>
      changeFund(tx, tenantId, {
        fundId: fund.id,
        kind,
        amount: by,
        date: input.txnDate,
        description: `${w.name}: ${input.description}`,
        sourceId: id,
        entryId,
        userId,
      });

    if (
      input.txnType === 'income' ||
      input.txnType === 'expense' ||
      input.txnType === 'distribution'
    ) {
      const income = input.txnType === 'income';
      if (!own) {
        // held for others: income is owed to them, and what is paid out settles it
        const entryId = await post(
          income
            ? [
                { ...money, debit: amount },
                { accountKey: fundKey(fund), credit: amount },
              ]
            : [
                { accountKey: fundKey(fund), debit: amount },
                { ...money, credit: amount },
              ],
        );
        await change(`waqf_${input.txnType}`, income ? amount : -amount, entryId);
        return entryId;
      }
      const left = await waqfIncomeLeft(tx, fund.id);
      if (!income && amount > left) {
        if (input.txnType === 'distribution')
          throw fail(
            'WAQF_CAPITAL_PROTECTED',
            409,
            `${fund.name} has ${formatKoboLabel(left > 0n ? left : 0n)} of income to give. Its capital must be preserved.`,
          );
        if (!input.authority)
          throw fail(
            'WAQF_AUTHORITY_REQUIRED',
            422,
            'This upkeep is more than the income of the fund, so it would use Waqf capital. Say who allowed it.',
          );
      }
      const key = income
        ? 'WAQF_INCOME'
        : input.txnType === 'expense'
          ? 'WAQF_MAINTENANCE'
          : 'BENEFICIARY_DISTRIBUTION';
      await ensureMapped(tx, tenantId, [key]);
      return post(
        income
          ? [
              { ...money, debit: amount },
              { accountKey: key, credit: amount },
            ]
          : [
              { accountKey: key, debit: amount },
              { ...money, credit: amount },
            ],
      );
    }

    if (input.txnType === 'corpus_addition') {
      const entryId = await post([
        { ...money, debit: amount },
        { accountKey: fundKey(fund), credit: amount },
      ]);
      await tx.query(
        `UPDATE waqf_assets SET book_value_kobo = book_value_kobo + $2::bigint WHERE id = $1`,
        [w.id, amount.toString()],
      );
      await change('waqf_corpus_addition', amount, entryId);
      return entryId;
    }

    if (input.txnType === 'income_reinvestment') {
      if (!own) {
        throw fail(
          'OWN_WAQF_ONLY',
          422,
          'Income reinvestment into corpus applies only to own governed Waqf funds',
        );
      }
      const left = await waqfIncomeLeft(tx, fund.id);
      if (amount > left) {
        throw fail(
          'INSUFFICIENT_WAQF_INCOME',
          409,
          `Only ${formatKoboLabel(left)} of Waqf income is available to reinvest into corpus.`,
        );
      }
      await ensureMapped(tx, tenantId, ['WAQF_INCOME_FUND']);
      const entryId = await post([
        { accountKey: 'WAQF_INCOME_FUND', debit: amount },
        { accountKey: fundKey(fund), credit: amount },
      ]);
      await tx.query(
        `UPDATE waqf_assets SET book_value_kobo = book_value_kobo + $2::bigint WHERE id = $1`,
        [w.id, amount.toString()],
      );
      return entryId;
    }

    if (!own || book === 0n)
      throw fail('NO_BOOK_VALUE', 409, 'The books carry no value for this asset to change.');
    const asset = await this.waqfAssetKey(tx, tenantId, w.asset_type);
    const setBook = (v: bigint, status = 'active') =>
      tx.query(`UPDATE waqf_assets SET book_value_kobo = $2::bigint, status = $3 WHERE id = $1`, [
        w.id,
        v.toString(),
        status,
      ]);
    if (input.txnType === 'disposal') {
      // what it fetched above or below its value belongs to the capital
      const diff = amount - book;
      const entryId = await post([
        { ...money, debit: amount },
        { accountKey: asset, credit: book, cashFlow: 'investing' as const },
        ...(diff > 0n
          ? [{ accountKey: fundKey(fund), credit: diff, cashFlow: 'investing' as const }]
          : []),
        ...(diff < 0n
          ? [{ accountKey: fundKey(fund), debit: -diff, cashFlow: 'investing' as const }]
          : []),
      ]);
      await setBook(0n, 'inactive');
      await change('waqf_value', diff, entryId);
      return entryId;
    }
    const down = input.txnType === 'impairment';
    if (down && amount > book)
      throw fail(
        'IMPAIRMENT_TOO_LARGE',
        422,
        `The books carry this asset at ${formatKoboLabel(book)}.`,
      );
    const entryId = await post([
      { accountKey: down ? fundKey(fund) : asset, debit: amount },
      { accountKey: down ? asset : fundKey(fund), credit: amount },
    ]);
    await setBook(down ? book - amount : book + amount);
    await change('waqf_value', down ? -amount : amount, entryId);
    return entryId;
  }

  // ---------------------------------------------------------------- Qard Hasan (Zero Profit)

  async listQardHasanLoans(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const loans = (
        await tx.query(
          `SELECT q.id, q.loan_no, q.employee_id, q.beneficiary_id,
                  COALESCE(e.full_name, b.name) AS beneficiary_name,
                  e.full_name AS employee_name, e.staff_no,
                  q.principal_kobo::text, q.repaid_kobo::text, q.tenure_months,
                  q.disbursed_date::text, q.first_due_date::text, q.schedule, q.purpose, q.status,
                  q.monthly_repayment_kobo::text, q.deduct_via_payroll, q.waived_kobo::text, q.allowance_kobo::text,
                  q.entry_id, q.fund_id, f.name AS fund_name
             FROM qard_hasan_loans q
             LEFT JOIN employees e ON e.id = q.employee_id AND e.tenant_id = q.tenant_id
             LEFT JOIN islamic_beneficiaries b ON b.id = q.beneficiary_id
             LEFT JOIN islamic_funds f ON f.id = q.fund_id
            ORDER BY q.created_at DESC`,
        )
      ).rows;
      const staff = (
        await tx.query(
          `SELECT id, full_name, staff_no
             FROM employees
            WHERE status IN ('active', 'on_leave')
            ORDER BY full_name ASC`,
        )
      ).rows;
      return { loans, staff };
    });
  }

  async createQardHasanLoan(
    tenantId: string,
    userId: string,
    input: z.infer<typeof createQardHasanLoanSchema>,
  ) {
    return this.db.forTenant(tenantId, async (tx) => {
      const id = randomUUID();
      const loanNo = refNo('QH');
      const principal = BigInt(input.principalKobo);
      // The repayment rate wins when given; otherwise the tenure splits the principal evenly.
      const schedule = input.monthlyRepaymentKobo
        ? generateQardHasanScheduleByRate({
            principalKobo: principal,
            monthlyKobo: BigInt(input.monthlyRepaymentKobo),
            firstDueDate: input.firstDueDate,
          })
        : generateQardHasanSchedule({
            principalKobo: principal,
            tenureMonths: input.tenureMonths!,
            firstDueDate: input.firstDueDate,
          });
      const tenureMonths = schedule.length;
      const monthly = input.monthlyRepaymentKobo ?? schedule[0]!.amountDueKobo;
      if (input.employeeId) {
        const emp = await tx.query(`SELECT 1 FROM employees WHERE id = $1`, [input.employeeId]);
        if (!emp.rowCount) throw fail('NOT_FOUND', 404, 'Staff member not found.');
      }
      const fund = input.fundId ? await lockFund(tx, tenantId, input.fundId) : null;
      if (fund) {
        if (fund.fund_type === 'zakah' || fund.fund_type === 'waqf')
          throw fail(
            'FUND_CANNOT_LEND',
            422,
            `${fund.name} cannot be lent. Lend from a Qard Hasan or general fund.`,
          );
        const free = (await loadFundAvailability(tx, fund.id)).unallocatedKobo;
        if (principal > free)
          throw fail(
            'INSUFFICIENT_FUND_BALANCE',
            409,
            `${fund.name} has ${formatKoboLabel(free)} free to lend.`,
          );
      }

      await tx.query(
        `INSERT INTO qard_hasan_loans (
           id, tenant_id, loan_no, employee_id, beneficiary_id, fund_id, principal_kobo, tenure_months,
           disbursed_date, first_due_date, schedule, purpose, created_by, monthly_repayment_kobo, deduct_via_payroll
         ) VALUES ($1, $2, $3, $4, $5, $6, $7::bigint, $8, $9::date, $10::date, $11::jsonb, $12, $13, $14::bigint, $15)`,
        [
          id,
          tenantId,
          loanNo,
          input.employeeId ?? null,
          input.beneficiaryId ?? null,
          input.fundId ?? null,
          input.principalKobo,
          tenureMonths,
          input.disbursedDate,
          input.firstDueDate,
          JSON.stringify(schedule),
          input.purpose,
          userId,
          monthly,
          // a loan from a fund is paid back into the fund, not kept out of a salary the business owes
          Boolean(input.employeeId) && !input.fundId && input.deductViaPayroll !== false,
        ],
      );

      // Money lent is money owed back: DR Qard Hasan lent, CR the fund's money, or the business's own.
      const entryId = await this.postEntry(tx, tenantId, {
        entryDate: input.disbursedDate,
        sourceType: 'qard_hasan_disbursement',
        sourceId: id,
        currency: 'NGN',
        memo: `Qard Hasan loan ${loanNo}${input.employeeId ? ' to staff' : ''}`,
        postedBy: userId,
        lines: [
          {
            ...(await qardLent(tx, tenantId, Boolean(input.employeeId))),
            debit: principal,
            fundId: fund?.id,
          },
          {
            ...(fund
              ? fundMoney(fund, input.disbursementMethod)
              : await ownMoney(tx, input.disbursementMethod ?? 'bank_transfer')),
            credit: principal,
            fundId: fund?.id,
          },
        ],
      });
      await tx.query(`UPDATE qard_hasan_loans SET entry_id = $2 WHERE id = $1`, [id, entryId]);
      return { id, loanNo, schedule, tenureMonths, monthlyRepaymentKobo: monthly, entryId };
    });
  }

  async recordQardHasanRepayment(
    tenantId: string,
    userId: string,
    loanId: string,
    input: z.infer<typeof recordQardHasanRepaymentSchema>,
  ) {
    return this.db.forTenant(tenantId, async (tx) => {
      const loan = (
        await tx.query(
          `SELECT id, loan_no, employee_id, fund_id, entry_id, principal_kobo::text, repaid_kobo::text, waived_kobo::text, allowance_kobo::text, status
             FROM qard_hasan_loans WHERE id = $1 FOR UPDATE`,
          [loanId],
        )
      ).rows[0];
      if (!loan) throw fail('NOT_FOUND', 404, 'Qard Hasan loan not found.');
      if (loan.status !== 'active') {
        throw fail('INVALID_STATE', 409, `Loan is already ${loan.status}.`);
      }
      const amount = BigInt(input.amountKobo);
      const owed =
        BigInt(loan.principal_kobo) - BigInt(loan.repaid_kobo) - BigInt(loan.waived_kobo);
      if (amount > owed) {
        throw fail('VALIDATION_ERROR', 400, 'Repayment exceeds remaining Qard Hasan principal.');
      }
      const left = owed - amount;
      const fund = loan.fund_id ? await lockFund(tx, tenantId, loan.fund_id) : null;

      const id = randomUUID();
      // a loan recorded before beneficiary loans were posted stays out of the books until it is brought in
      const entryId = loan.entry_id
        ? await this.postEntry(tx, tenantId, {
            entryDate: input.paidDate,
            sourceType: 'qard_hasan_repayment',
            sourceId: id,
            currency: 'NGN',
            memo: `Qard Hasan repayment ${loan.loan_no}`,
            postedBy: userId,
            lines: [
              {
                ...(fund ? fundMoney(fund, input.method) : await ownMoney(tx, input.method)),
                debit: amount,
                fundId: fund?.id,
              },
              {
                ...(await qardLent(tx, tenantId, Boolean(loan.employee_id))),
                credit: amount,
                fundId: fund?.id,
              },
            ],
          })
        : null;
      await tx.query(
        `INSERT INTO qard_hasan_repayments (id, tenant_id, loan_id, amount_kobo, paid_date, method, reference, created_by, entry_id)
         VALUES ($1, $2, $3, $4::bigint, $5::date, $6, $7, $8, $9)`,
        [
          id,
          tenantId,
          loanId,
          input.amountKobo,
          input.paidDate,
          input.method,
          input.reference ?? null,
          userId,
          entryId,
        ],
      );
      // more came back than was expected, so less is set aside
      if (BigInt(loan.allowance_kobo) > left)
        await setQardAllowance(tx, this.posting, tenantId, userId, loan, left, {
          date: input.paidDate,
          reason: 'Repaid',
        });
      const nextStatus = left === 0n ? 'repaid' : 'active';
      await tx.query(
        `UPDATE qard_hasan_loans SET repaid_kobo = repaid_kobo + $2::bigint, status = $3 WHERE id = $1`,
        [loanId, amount.toString(), nextStatus],
      );
      return { id, status: nextStatus, outstandingKobo: left.toString() };
    });
  }

  // ---------------------------------------------------------------- Tier 3A: Qard Hasan Intake, Hardship, Ageing & Liquidity

  async listQardApplications(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const rows = (
        await tx.query(
          `SELECT a.*, b.name AS beneficiary_name, f.name AS fund_name
             FROM qard_hasan_applications a
             JOIN islamic_beneficiaries b ON b.id = a.beneficiary_id AND b.tenant_id = a.tenant_id
             LEFT JOIN islamic_funds f ON f.id = a.fund_id AND f.tenant_id = a.tenant_id
            ORDER BY a.created_at DESC`,
        )
      ).rows;
      return {
        applications: rows.map((r) => ({
          id: r.id as string,
          applicationNo: r.application_no as string,
          beneficiaryId: r.beneficiary_id as string,
          beneficiaryName: r.beneficiary_name as string,
          fundId: (r.fund_id as string | null) ?? null,
          fundName: (r.fund_name as string | null) ?? null,
          requestedKobo: String(r.requested_kobo),
          tenureMonths: Number(r.tenure_months),
          purpose: r.purpose as string,
          eligibilityScore: r.eligibility_score != null ? Number(r.eligibility_score) : null,
          eligibilityNotes: (r.eligibility_notes as string | null) ?? null,
          guarantorName: (r.guarantor_name as string | null) ?? null,
          guarantorPhone: (r.guarantor_phone as string | null) ?? null,
          status: r.status as string,
          decisionNote: (r.decision_note as string | null) ?? null,
          loanId: (r.loan_id as string | null) ?? null,
          createdAt: String(r.created_at),
        })),
      };
    });
  }

  async createQardApplication(
    tenantId: string,
    userId: string,
    input: z.infer<typeof createQardApplicationSchema>,
  ) {
    return this.db.forTenant(tenantId, async (tx) => {
      const ben = (
        await tx.query(`SELECT id FROM islamic_beneficiaries WHERE id = $1`, [input.beneficiaryId])
      ).rows[0];
      if (!ben) throw fail('BENEFICIARY_NOT_FOUND', 404, 'Beneficiary not found.');
      const seq = Number(
        (await tx.query<{ n: string }>(`SELECT count(*)::text AS n FROM qard_hasan_applications`))
          .rows[0]!.n,
      );
      const applicationNo = `QHA-${String(seq + 1).padStart(4, '0')}`;
      const id = randomUUID();
      await tx.query(
        `INSERT INTO qard_hasan_applications
           (id, tenant_id, application_no, beneficiary_id, fund_id, requested_kobo, tenure_months,
            purpose, eligibility_score, eligibility_notes, guarantor_name, guarantor_phone, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [
          id,
          tenantId,
          applicationNo,
          input.beneficiaryId,
          input.fundId ?? null,
          input.requestedKobo,
          input.tenureMonths,
          input.purpose,
          input.eligibilityScore ?? null,
          input.eligibilityNotes ?? null,
          input.guarantorName ?? null,
          input.guarantorPhone ?? null,
          userId,
        ],
      );
      return { id, applicationNo, status: 'submitted' as const };
    });
  }

  async decideQardApplication(
    tenantId: string,
    userId: string,
    id: string,
    input: z.infer<typeof decideQardApplicationSchema>,
  ) {
    return this.db.forTenant(tenantId, async (tx) => {
      const app = (
        await tx.query(
          `SELECT id, status, application_no FROM qard_hasan_applications WHERE id = $1 FOR UPDATE`,
          [id],
        )
      ).rows[0];
      if (!app) throw fail('NOT_FOUND', 404, 'Qard Hasan application not found.');
      if (app.status === 'disbursed')
        throw fail('ALREADY_DISBURSED', 409, 'Disbursed applications cannot be changed.');
      await tx.query(
        `UPDATE qard_hasan_applications
            SET status = $2,
                eligibility_score = COALESCE($3, eligibility_score),
                decision_note = COALESCE($4, decision_note),
                decided_by = $5,
                decided_at = now(),
                updated_at = now()
          WHERE id = $1`,
        [id, input.decision, input.eligibilityScore ?? null, input.decisionNote ?? null, userId],
      );
      await this.audit.record(tx, {
        module: 'islamic',
        action: `qard_application.${input.decision}`,
        category: 'financial',
        entityType: 'qard_hasan_application',
        entityId: id,
        summary: `${app.application_no} marked ${input.decision}`,
      });
      return { id, status: input.decision };
    });
  }

  async disburseQardApplication(
    tenantId: string,
    userId: string,
    id: string,
    input: z.infer<typeof disburseQardApplicationSchema>,
  ) {
    const app = await this.db.forTenant(tenantId, async (tx) => {
      const row = (await tx.query(`SELECT * FROM qard_hasan_applications WHERE id = $1`, [id]))
        .rows[0];
      if (!row) throw fail('NOT_FOUND', 404, 'Qard Hasan application not found.');
      if (row.status !== 'approved')
        throw fail('NOT_APPROVED', 409, 'Only approved Qard Hasan applications can be disbursed.');
      return row;
    });

    const loan = await this.createQardHasanLoan(tenantId, userId, {
      beneficiaryId: app.beneficiary_id as string,
      fundId: input.fundId ?? ((app.fund_id as string | null) || undefined),
      principalKobo: String(app.requested_kobo),
      tenureMonths: Number(app.tenure_months),
      disbursedDate: input.disbursedDate,
      firstDueDate: input.firstDueDate,
      purpose: app.purpose as string,
      disbursementMethod: input.method,
    });

    await this.db.forTenant(tenantId, async (tx) => {
      await tx.query(
        `UPDATE qard_hasan_applications
            SET status = 'disbursed', loan_id = $2, updated_at = now()
          WHERE id = $1`,
        [id, loan.id],
      );
    });
    return {
      applicationId: id,
      loanId: loan.id,
      loanNo: loan.loanNo,
      status: 'disbursed' as const,
    };
  }

  async updateQardHardship(
    tenantId: string,
    userId: string,
    loanId: string,
    input: z.infer<typeof updateQardHardshipSchema>,
  ) {
    return this.db.forTenant(tenantId, async (tx) => {
      const loan = (
        await tx.query(
          `SELECT id, loan_no, status FROM qard_hasan_loans WHERE id = $1 FOR UPDATE`,
          [loanId],
        )
      ).rows[0];
      if (!loan) throw fail('NOT_FOUND', 404, 'Qard Hasan loan not found.');
      if (loan.status !== 'active')
        throw fail('LOAN_NOT_ACTIVE', 409, 'Hardship status can only be changed on active loans.');
      await tx.query(
        `UPDATE qard_hasan_loans
            SET hardship_status = $2,
                hardship_reason = $3,
                hardship_deferred_until = $4::date,
                hardship_updated_at = now()
          WHERE id = $1`,
        [loanId, input.hardshipStatus, input.reason ?? null, input.deferredUntil ?? null],
      );
      await this.audit.record(tx, {
        module: 'islamic',
        action: 'qard_loan.hardship_updated',
        category: 'financial',
        entityType: 'qard_hasan_loan',
        entityId: loanId,
        summary: `${loan.loan_no} hardship -> ${input.hardshipStatus}`,
      });
      return {
        loanId,
        hardshipStatus: input.hardshipStatus,
        deferredUntil: input.deferredUntil ?? null,
      };
    });
  }

  async qardAnalytics(tenantId: string, asOf?: string) {
    const refDate = asOf ?? new Date().toISOString().slice(0, 10);
    const refMs = Date.parse(`${refDate}T00:00:00Z`);
    return this.db.forTenant(tenantId, async (tx) => {
      const [loansQ, fundsQ, pendingAppsQ] = await Promise.all([
        tx.query(
          `SELECT id, loan_no, principal_kobo::text, repaid_kobo::text, status,
                  schedule, hardship_status, hardship_deferred_until::text
             FROM qard_hasan_loans`,
        ),
        tx.query<{ bal: string }>(
          `SELECT COALESCE(SUM(current_balance_kobo), 0)::text AS bal
             FROM islamic_funds
            WHERE fund_type = 'qard_hasan' AND status = 'active'`,
        ),
        tx.query<{ pending: string; cnt: string }>(
          `SELECT COALESCE(SUM(requested_kobo), 0)::text AS pending, count(*)::text AS cnt
             FROM qard_hasan_applications
            WHERE status = 'approved'`,
        ),
      ]);

      let totalDisbursed = 0n;
      let totalRepaid = 0n;
      let activeOutstanding = 0n;
      let current = 0n;
      let days1To30 = 0n;
      let days31To60 = 0n;
      let days61To90 = 0n;
      let days90Plus = 0n;
      let hardshipLoansCount = 0;

      for (const l of loansQ.rows) {
        const principal = BigInt(l.principal_kobo as string);
        const repaid = BigInt(l.repaid_kobo as string);
        totalDisbursed += principal;
        totalRepaid += repaid;
        if (l.status !== 'active') continue;

        const outstanding = principal > repaid ? principal - repaid : 0n;
        activeOutstanding += outstanding;
        if (l.hardship_status && l.hardship_status !== 'none') hardshipLoansCount += 1;

        const deferredUntil = l.hardship_deferred_until as string | null;
        if (deferredUntil && deferredUntil >= refDate) {
          current += outstanding;
          continue;
        }

        const sched = Array.isArray(l.schedule)
          ? (l.schedule as Array<{ dueDate?: string; amountDueKobo?: string; amountKobo?: string }>)
          : [];
        let remainingRepaid = repaid;
        for (const inst of sched) {
          const amt = BigInt(inst.amountDueKobo ?? inst.amountKobo ?? '0');
          if (remainingRepaid >= amt) {
            remainingRepaid -= amt;
            continue;
          }
          const unpaidPart = amt - remainingRepaid;
          remainingRepaid = 0n;
          const due = inst.dueDate;
          if (!due || due >= refDate) {
            current += unpaidPart;
          } else {
            const daysLate = Math.floor((refMs - Date.parse(`${due}T00:00:00Z`)) / 86_400_000);
            if (daysLate <= 30) days1To30 += unpaidPart;
            else if (daysLate <= 60) days31To60 += unpaidPart;
            else if (daysLate <= 90) days61To90 += unpaidPart;
            else days90Plus += unpaidPart;
          }
        }
      }

      const fundBalance = BigInt(fundsQ.rows[0]?.bal ?? '0');
      const pendingCommitments = BigInt(pendingAppsQ.rows[0]?.pending ?? '0');
      const availableCapacity =
        fundBalance > pendingCommitments ? fundBalance - pendingCommitments : 0n;
      const overdueTotal = days1To30 + days31To60 + days61To90 + days90Plus;

      return {
        asOf: refDate,
        ageing: {
          currentKobo: current.toString(),
          days1To30Kobo: days1To30.toString(),
          days31To60Kobo: days31To60.toString(),
          days61To90Kobo: days61To90.toString(),
          days90PlusKobo: days90Plus.toString(),
          overdueTotalKobo: overdueTotal.toString(),
        },
        liquidity: {
          fundBalanceKobo: fundBalance.toString(),
          totalDisbursedKobo: totalDisbursed.toString(),
          totalRepaidKobo: totalRepaid.toString(),
          activeOutstandingKobo: activeOutstanding.toString(),
          hardshipLoansCount,
          approvedPendingApplicationsCount: Number(pendingAppsQ.rows[0]?.cnt ?? '0'),
          pendingApprovedCommitmentsKobo: pendingCommitments.toString(),
          availableCapacityKobo: availableCapacity.toString(),
        },
      };
    });
  }

  // ---------------------------------------------------------------- Tier 3A: Dedicated Zakah & Waqf Financial Statements

  async zakahStatement(tenantId: string, from?: string, to?: string) {
    const start = from ?? `${new Date().getUTCFullYear()}-01-01`;
    const end = to ?? new Date().toISOString().slice(0, 10);
    return this.db.forTenant(tenantId, async (tx) => {
      const [assessmentsQ, paymentsQ, disbQ, fundQ] = await Promise.all([
        tx.query(
          `SELECT id, assessment_no, assessment_date::text, hijri_year, zakatable_base_kobo::text,
                  zakah_due_kobo::text, paid_kobo::text, status, payer
             FROM zakah_assessments
            WHERE assessment_date BETWEEN $1::date AND $2::date
            ORDER BY assessment_date DESC`,
          [start, end],
        ),
        tx.query<{ paid: string }>(
          `SELECT COALESCE(SUM(amount_kobo), 0)::text AS paid
             FROM zakah_payments
            WHERE reversed_at IS NULL AND paid_date BETWEEN $1::date AND $2::date`,
          [start, end],
        ),
        tx.query<{ asnaf: string; total: string }>(
          `SELECT COALESCE(b.category, 'general_welfare') AS asnaf,
                  COALESCE(SUM(d.amount_kobo), 0)::text AS total
             FROM islamic_disbursements d
             JOIN islamic_funds f ON f.id = d.fund_id AND f.tenant_id = d.tenant_id
             LEFT JOIN islamic_beneficiaries b ON b.id = d.beneficiary_id AND b.tenant_id = d.tenant_id
            WHERE f.fund_type = 'zakah'
              AND d.status = 'paid'
              AND d.disbursement_date BETWEEN $1::date AND $2::date
            GROUP BY 1`,
          [start, end],
        ),
        tx.query<{ bal: string }>(
          `SELECT COALESCE(SUM(current_balance_kobo), 0)::text AS bal
             FROM islamic_funds
            WHERE fund_type = 'zakah'`,
        ),
      ]);

      const byAsnaf: Record<string, string> = Object.fromEntries(ZAKAH_ASNAF.map((a) => [a, '0']));
      let totalAsnafDisbursed = 0n;
      for (const r of disbQ.rows) {
        const amt = BigInt(r.total);
        if (r.asnaf in byAsnaf) byAsnaf[r.asnaf] = (BigInt(byAsnaf[r.asnaf]!) + amt).toString();
        totalAsnafDisbursed += amt;
      }
      const amilKobo = BigInt(byAsnaf.amil ?? '0');
      const amilShareBp =
        totalAsnafDisbursed > 0n ? Number((amilKobo * 10_000n) / totalAsnafDisbursed) : 0;

      const totalAssessed = assessmentsQ.rows.reduce(
        (acc, a) => acc + BigInt(a.zakah_due_kobo as string),
        0n,
      );
      const totalPaid = BigInt(paymentsQ.rows[0]?.paid ?? '0');

      return {
        period: { from: start, to: end },
        standard: 'AAOIFI FAS 9 (Zakah)',
        totalAssessedKobo: totalAssessed.toString(),
        totalPaymentsKobo: totalPaid.toString(),
        totalFundDisbursedKobo: totalAsnafDisbursed.toString(),
        closingZakahFundBalanceKobo: fundQ.rows[0]?.bal ?? '0',
        asnafBreakdown: byAsnaf,
        amilShareBp,
        amilWithinCap: amilShareBp <= 1250,
        assessments: assessmentsQ.rows,
      };
    });
  }

  async waqfStatement(tenantId: string, from?: string, to?: string) {
    const start = from ?? `${new Date().getUTCFullYear()}-01-01`;
    const end = to ?? new Date().toISOString().slice(0, 10);
    return this.db.forTenant(tenantId, async (tx) => {
      const [assetsQ, txnsQ] = await Promise.all([
        tx.query(
          `SELECT id, asset_code, name, asset_type, capital_value_kobo::text,
                  purpose, acquired_date::text, status
             FROM waqf_assets
            ORDER BY created_at DESC`,
        ),
        tx.query<{ txn_type: string; total: string }>(
          `SELECT txn_type, COALESCE(SUM(amount_kobo), 0)::text AS total
             FROM waqf_transactions
            WHERE txn_date BETWEEN $1::date AND $2::date
            GROUP BY txn_type`,
          [start, end],
        ),
      ]);

      const sumBy = (k: string) => BigInt(txnsQ.rows.find((r) => r.txn_type === k)?.total ?? '0');

      const corpusAdditions = sumBy('corpus_addition');
      const incomeReinvested = sumBy('income_reinvestment');
      const incomeEarned = sumBy('income');
      const maintenance = sumBy('expense') + sumBy('maintenance');
      const managementFee = sumBy('management_fee');
      const distributions = sumBy('distribution');
      const closingCorpus = assetsQ.rows.reduce(
        (acc, a) => acc + BigInt(a.capital_value_kobo as string),
        0n,
      );
      const openingCorpus =
        closingCorpus > corpusAdditions + incomeReinvested
          ? closingCorpus - corpusAdditions - incomeReinvested
          : 0n;
      const netDistributableSurplus =
        incomeEarned - maintenance - managementFee - distributions - incomeReinvested;

      return {
        period: { from: start, to: end },
        standard: 'AAOIFI FAS 37 (Waqf)',
        corpus: {
          openingCorpusKobo: openingCorpus.toString(),
          corpusAdditionsKobo: corpusAdditions.toString(),
          incomeReinvestedKobo: incomeReinvested.toString(),
          closingCorpusKobo: closingCorpus.toString(),
        },
        incomeStatement: {
          incomeEarnedKobo: incomeEarned.toString(),
          maintenanceKobo: maintenance.toString(),
          managementFeeKobo: managementFee.toString(),
          distributionsKobo: distributions.toString(),
          incomeReinvestedKobo: incomeReinvested.toString(),
          netDistributableSurplusKobo: netDistributableSurplus.toString(),
        },
        assets: assetsQ.rows,
      };
    });
  }
}
