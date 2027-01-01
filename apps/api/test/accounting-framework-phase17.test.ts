import { describe, expect, it } from 'vitest';
import {
  accBalance,
  accountId,
  agrees,
  company,
  customer,
  enrol,
  P,
  postJournal,
  sale,
  TODAY,
} from './framework-helpers.js';

// Accounting module v2.0, phase 17: Nigeria Tax Act 2025 compliance (AT53, AT65, TX116-TX122).

describe('Nigeria tax compliance & NRS e-invoicing (phase 17)', () => {
  it('TX116-TX122: computes, accrues and remits CIT and Development Levy without hardcoding rates', async () => {
    const c = await company('P17-TaxFilings');
    const bank = await accountId(c, `code = '1103'`);
    const capital = await accountId(c, `code = '3101'`);
    const citExp = await accountId(c, `code = '8101'`);
    const citPayable = await accountId(c, `code = '2206'`);
    const levyExp = await accountId(c, `code = '8104'`);
    const levyPayable = await accountId(c, `code = '2212'`);

    // Seed bank
    await postJournal(c, {
      date: TODAY,
      memo: 'Owner capital',
      type: 'J26',
      lines: [
        { accountId: bank, debit: '100000000' },
        { accountId: capital, credit: '100000000' },
      ],
    });

    // CIT: accounting profit ₦100,000 + ₦20,000 disallowables = ₦120,000 @ 30% = ₦36,000
    const citFiling = (
      await P.post(c.token, '/accounting/tax-compliance/filings', {
        taxType: 'cit',
        periodLabel: 'FY2026',
        periodStart: '2026-01-01',
        periodEnd: '2026-12-31',
        dueDate: '2027-06-30',
        accountingProfitKobo: '10000000',
        taxAdjustmentsKobo: '2000000',
        rateBp: 3000,
      }).expect(201)
    ).body;
    expect(citFiling.taxableProfitKobo).toBe('12000000');
    expect(citFiling.assessedKobo).toBe('3600000');

    // Accrue CIT (TX116)
    await P.post(c.token, `/accounting/tax-compliance/filings/${citFiling.id}/accrue`, {
      date: TODAY,
    }).expect(200);
    expect(await accBalance(c, citExp)).toBe(3_600_000n);
    expect(await accBalance(c, citPayable)).toBe(-3_600_000n);

    // Development levy: ₦120,000 @ 4% = ₦4,800 (TX121)
    const levyFiling = (
      await P.post(c.token, '/accounting/tax-compliance/filings', {
        taxType: 'development_levy',
        periodLabel: 'FY2026',
        periodStart: '2026-01-01',
        periodEnd: '2026-12-31',
        dueDate: '2027-06-30',
        accountingProfitKobo: '10000000',
        taxAdjustmentsKobo: '2000000',
        rateBp: 400,
      }).expect(201)
    ).body;
    expect(levyFiling.assessedKobo).toBe('480000');

    await P.post(c.token, `/accounting/tax-compliance/filings/${levyFiling.id}/accrue`, {
      date: TODAY,
    }).expect(200);
    expect(await accBalance(c, levyExp)).toBe(480_000n);
    expect(await accBalance(c, levyPayable)).toBe(-480_000n);

    // Remit Development Levy via tax payments (TX122)
    await P.post(c.token, '/accounting/tax-payments', {
      tax: 'development_levy',
      date: TODAY,
      period: 'FY2026',
      amount: '480000',
      method: 'bank_transfer',
    }).expect(201);
    expect(await accBalance(c, levyPayable)).toBe(0n);

    // Mark CIT filed
    const filed = (
      await P.post(c.token, `/accounting/tax-compliance/filings/${citFiling.id}/file`, {
        filingReference: 'NRS-CIT-2026-001',
      }).expect(200)
    ).body;
    expect(filed.status).toBe('filed');
    await agrees(c);
  });

  it('AT65: records deferred tax liabilities and assets separately from current tax (TX119-TX120)', async () => {
    const c = await company('AT65-DeferredTax');
    const dtaAcc = await accountId(c, `code = '1902'`);
    const dtlAcc = await accountId(c, `code = '2603'`);
    const dtExpAcc = await accountId(c, `code = '8102'`);

    // Asset carrying ₦1,000,000 > tax base ₦600,000 @ 30% => DTL ₦120,000 (TX119)
    const dtl = (
      await P.post(c.token, '/accounting/tax-compliance/deferred-tax', {
        asOfDate: TODAY,
        title: 'PPE accelerated tax depreciation',
        category: 'ppe',
        basisType: 'asset',
        carryingAmountKobo: '100000000',
        taxBaseKobo: '60000000',
        rateBp: 3000,
        postToLedger: true,
      }).expect(201)
    ).body;
    expect(dtl.kind).toBe('liability');
    expect(dtl.amountKobo).toBe('12000000');

    // Liability carrying ₦200,000 > tax base 0 @ 30% => DTA ₦60,000 (TX120)
    const dta = (
      await P.post(c.token, '/accounting/tax-compliance/deferred-tax', {
        asOfDate: TODAY,
        title: 'Warranty provision deductible when paid',
        category: 'provisions',
        basisType: 'liability',
        carryingAmountKobo: '20000000',
        taxBaseKobo: '0',
        rateBp: 3000,
        postToLedger: true,
      }).expect(201)
    ).body;
    expect(dta.kind).toBe('asset');
    expect(dta.amountKobo).toBe('6000000');

    expect(await accBalance(c, dtlAcc)).toBe(-12_000_000n);
    expect(await accBalance(c, dtaAcc)).toBe(6_000_000n);
    expect(await accBalance(c, dtExpAcc)).toBe(6_000_000n); // net deferred tax expense ₦60,000
    await agrees(c);
  });

  it('AT53: NRS structured invoice rejected then retried and accepted retains IRN with zero duplicates', async () => {
    const c = await company('AT53-NRS');
    const custId = await customer(c);
    // Create and issue a sales invoice
    const inv = await sale(c, custId, '100000');

    // without the seller's own tax number there is no valid e-invoice
    const body = { sourceType: 'sales_invoice', sourceId: inv.id, accessPoint: 'nrs_sandbox' };
    const none = await P.post(c.token, '/accounting/tax-compliance/e-invoices', body).expect(422);
    expect(none.body.code).toBe('COMPANY_TAX_ID_REQUIRED');
    await P.http
      .patch('/org/settings')
      .set({ Authorization: `Bearer ${c.token}` })
      .send({ companyTaxId: '12345678-0001' })
      .expect(204);
    await enrol(c);

    // 1. Prepare the structured invoice
    const sub1 = (
      await P.post(c.token, '/accounting/tax-compliance/e-invoices', {
        sourceType: 'sales_invoice',
        sourceId: inv.id,
        accessPoint: 'nrs_sandbox',
      }).expect(201)
    ).body;
    expect(sub1.status).toBe('pending');
    expect(sub1.attemptCount).toBe(1);
    const payload = await P.asBusiness(
      c.id,
      async (tx) =>
        (await tx.query(`SELECT payload FROM fiscal_invoice_submissions WHERE id = $1`, [sub1.id]))
          .rows[0].payload,
    );
    expect(payload.accounting_supplier_party.tin).toBe('12345678-0001');
    expect(payload.invoice_line).toHaveLength(1);
    expect(payload.legal_monetary_total.payable_amount).toBe(100_000);

    // 2. NRS rejects first attempt
    const rej = (
      await P.post(c.token, `/accounting/tax-compliance/e-invoices/${sub1.id}/response`, {
        status: 'rejected',
        rejectionReason: 'Temporary gateway timeout',
      }).expect(200)
    ).body;
    expect(rej.status).toBe('rejected');

    // 3. Retry same invoice -> same ID, same IRN, attemptCount = 2, no duplicate row!
    const sub2 = (
      await P.post(c.token, '/accounting/tax-compliance/e-invoices', {
        sourceType: 'sales_invoice',
        sourceId: inv.id,
        accessPoint: 'nrs_sandbox',
      }).expect(201)
    ).body;
    expect(sub2.id).toBe(sub1.id);
    expect(sub2.irn).toBe(sub1.irn);
    expect(sub2.attemptCount).toBe(2);

    // 4. NRS accepts
    const acc = (
      await P.post(c.token, `/accounting/tax-compliance/e-invoices/${sub1.id}/response`, {
        status: 'accepted',
        authorityReference: 'NRS-IRN-2026-88412',
      }).expect(200)
    ).body;
    expect(acc.status).toBe('accepted');

    // 5. Replaying submission after acceptance is idempotent
    const replay = (
      await P.post(c.token, '/accounting/tax-compliance/e-invoices', {
        sourceType: 'sales_invoice',
        sourceId: inv.id,
      }).expect(201)
    ).body;
    expect(replay.replayed).toBe(true);
    expect(replay.irn).toBe(sub1.irn);

    const rowCount = await P.asBusiness(
      c.id,
      async (tx) =>
        (
          await tx.query(
            `SELECT count(*)::int AS n FROM fiscal_invoice_submissions WHERE source_id = $1`,
            [inv.id],
          )
        ).rows[0].n,
    );
    expect(rowCount).toBe(1);
    await agrees(c);
  });
});
