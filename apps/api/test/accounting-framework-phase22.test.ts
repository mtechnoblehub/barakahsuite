import { describe, expect, it } from 'vitest';
import {
  accBalance,
  accountId,
  agrees,
  balance,
  company,
  P,
  postJournal,
  stockItem,
  TODAY,
} from './framework-helpers.js';

// Accounting module v2.0, phase 22: Voucher PDFs, OCI Statement, Snapshots & Restatements (AT69),
// Manufacturing WIP & Abnormal Waste (AT60), Intangible R&D (AT63), and Group Goodwill (IFRS 3).

describe('accounting module v2.0 completion (phase 22)', () => {
  it('lists vouchers, generates valid PDF voucher, computes OCI and archives/restates snapshots (AT69)', async () => {
    const c = await company('P22-Vouchers-OCI');
    const bank = await accountId(c, `code = '1103'`);
    const sales = await accountId(c, `code = '4101'`);
    const buildings = await accountId(c, `code = '1502'`);

    // Post cash sale ₦100,000 + upward PPE revaluation ₦25,000 (OCI)
    const saleEntry = await postJournal(c, {
      date: TODAY,
      memo: 'Cash sale for voucher test',
      type: 'J03',
      lines: [
        { accountId: bank, debit: '10000000' },
        { accountId: sales, credit: '10000000' },
      ],
    });

    await P.post(c.token, '/accounting/management/revaluations', {
      kind: 'revaluation_up',
      assetAccountId: buildings,
      date: TODAY,
      amountKobo: '2500000',
      valuer: 'Independent Valuers Ltd',
      basis: 'Fair value appraisal',
    }).expect(201);

    // Voucher list & PDF download
    const vList = (await P.get(c.token, '/accounting/vouchers').expect(200)).body;
    expect(vList.vouchers.length).toBeGreaterThanOrEqual(2);

    const pdfRes = await P.get(c.token, `/accounting/vouchers/${saleEntry.entryId}/pdf`).expect(
      200,
    );
    expect(pdfRes.headers['content-type']).toContain('application/pdf');
    expect(Buffer.from(pdfRes.body).toString('utf8', 0, 5)).toBe('%PDF-');

    // OCI Statement: Net profit ₦100k + OCI ₦25k = Total Comprehensive Income ₦125k
    const oci = (
      await P.get(c.token, `/accounting/reports/oci?from=${TODAY}&to=${TODAY}`).expect(200)
    ).body;
    expect(oci.netProfitKobo).toBe('10000000');
    expect(oci.totalOciKobo).toBe('2500000');
    expect(oci.totalComprehensiveIncomeKobo).toBe('12500000');

    // AT69: Sign off v1 snapshot, then restate as v2 preserving v1 archive
    const snap1 = (
      await P.post(c.token, '/accounting/v2-extras/snapshots', {
        statementType: 'oci',
        periodLabel: 'FY2026',
        fromDate: TODAY,
        asOfDate: TODAY,
      }).expect(201)
    ).body;
    expect(snap1.version).toBe(1);

    const snap2 = (
      await P.post(c.token, `/accounting/v2-extras/snapshots/${snap1.id}/restate`, {
        reason: 'Adjusted subsequent valuation estimate',
      }).expect(200)
    ).body;
    expect(snap2.version).toBe(2);
    expect(snap2.restatesId).toBe(snap1.id);
    await agrees(c);
  });

  it('AT60: tracks manufacturing WIP, overhead absorption and expenses abnormal waste (TX083-TX086)', async () => {
    const c = await company('AT60-Manufacturing');
    const wip = await accountId(c, `code = '1303'`);
    const waste = await accountId(c, `code = '5206'`);
    const capital = await accountId(c, `code = '3101'`);
    const dates = await stockItem(c, 'Loose dates (kg)');
    const packs = await stockItem(c, 'Packaged Dates 500g');

    // 100 kg in stock at ₦500 each
    await P.post(c.token, '/inventory/stock-entries', {
      kind: 'opening',
      entryDate: TODAY,
      contraAccountId: capital,
      lines: [{ itemId: dates, quantity: '100', unitCost: '50000' }],
    }).expect(201);
    const start = (quantity: string) =>
      P.post(c.token, '/accounting/v2-extras/production', {
        productItemId: packs,
        date: TODAY,
        materials: [{ itemId: dates, quantity }],
      });
    // a batch cannot use what the business does not have
    expect((await start('101').expect(409)).body.code).toBe('INSUFFICIENT_STOCK');

    // Issue 60 kg, ₦30,000, to WIP (TX083)
    const batch = (await start('60').expect(201)).body;
    expect(batch.rawMaterialsKobo).toBe('3000000');
    expect(await accBalance(c, wip)).toBe(3_000_000n);
    expect(await balance(c, 'INVENTORY')).toBe(2_000_000n);

    // Allocate ₦10,000 eligible production overhead (TX084)
    await P.post(c.token, `/accounting/v2-extras/production/${batch.id}/overhead`, {
      date: TODAY,
      amountKobo: '1000000',
      description: 'Direct factory labour & packaging overhead',
    }).expect(201);
    expect(await accBalance(c, wip)).toBe(4_000_000n);

    // Complete batch with ₦5,000 abnormal waste -> 110 packs worth ₦35,000, ₦5,000 waste expense, WIP = 0!
    // 35,000 does not divide by 110: 20 kobo is left over and written off with the waste
    await P.post(c.token, `/accounting/v2-extras/production/${batch.id}/complete`, {
      date: TODAY,
      abnormalWasteKobo: '500000',
      finishedQuantity: '110',
    }).expect(200);
    expect(await accBalance(c, wip)).toBe(0n);
    expect(await accBalance(c, waste)).toBe(500_020n);
    expect(await balance(c, 'INVENTORY')).toBe(2_000_000n + 3_499_980n);
    const inStock = await P.asBusiness(
      c.id,
      async (tx) =>
        (
          await tx.query(
            `SELECT SUM(quantity_milli)::text AS q, SUM(value)::text AS v FROM stock_balances WHERE item_id = $1`,
            [packs],
          )
        ).rows[0],
    );
    expect(inStock).toEqual({ q: '110000', v: '3499980' });
    await agrees(c);
  });

  it('AT63 & IFRS 3: separates research expense from capitalised development and computes goodwill', async () => {
    const c = await company('AT63-Intangibles-Goodwill');
    const bank = await accountId(c, `code = '1103'`);
    const capital = await accountId(c, `code = '3101'`);
    const rdExp = await accountId(c, `code = '6408'`);
    const devAsset = await accountId(c, `code = '1609'`);
    const devAccum = await accountId(c, `code = '1610'`);

    await postJournal(c, {
      date: TODAY,
      memo: 'Capital',
      type: 'J26',
      lines: [
        { accountId: bank, debit: '50000000' },
        { accountId: capital, credit: '50000000' },
      ],
    });

    // Research project -> expensed to 6408 (TX100)
    const research = (
      await P.post(c.token, '/accounting/v2-extras/intangibles', {
        title: 'Early AI feasibility study',
        phase: 'research',
        criteriaMet: false,
      }).expect(201)
    ).body;
    await P.post(c.token, `/accounting/v2-extras/intangibles/${research.id}/spend`, {
      date: TODAY,
      amountKobo: '2000000',
      description: 'Market & algorithm exploration',
    }).expect(201);
    expect(await accBalance(c, rdExp)).toBe(2_000_000n);
    expect(await accBalance(c, devAsset)).toBe(0n);

    // Development project with attested criteria -> capitalised to 1609 (TX098) & amortised (TX099)
    const dev = (
      await P.post(c.token, '/accounting/v2-extras/intangibles', {
        title: 'Barakah POS Offline Engine',
        phase: 'development',
        criteriaMet: true,
        criteriaEvidence: 'Technical feasibility & board budget approval #2026-09',
        usefulLifeMonths: 36,
      }).expect(201)
    ).body;
    await P.post(c.token, `/accounting/v2-extras/intangibles/${dev.id}/spend`, {
      date: TODAY,
      amountKobo: '12000000',
      description: 'Core engineering implementation',
    }).expect(201);
    expect(await accBalance(c, devAsset)).toBe(12_000_000n);

    await P.post(c.token, `/accounting/v2-extras/intangibles/${dev.id}/amortise`, {
      date: TODAY,
      amountKobo: '1000000',
    }).expect(201);
    expect(await accBalance(c, devAccum)).toBe(-1_000_000n);

    // IFRS 3 Acquisition & Goodwill
    const acq = (
      await P.post(c.token, '/accounting/v2-extras/acquisitions', {
        subsidiaryName: 'Kano Logistics Ltd',
        acquisitionDate: TODAY,
        ownershipBp: 8000,
        considerationKobo: '80000000',
        nciKobo: '20000000',
        netAssetsFvKobo: '90000000',
      }).expect(201)
    ).body;
    expect(acq.goodwillKobo).toBe('10000000');
    expect(acq.bargainPurchaseKobo).toBe('0');
    await agrees(c);
  });
});
