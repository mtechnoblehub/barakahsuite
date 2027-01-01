import { describe, expect, it } from 'vitest';
import { accountId, company, P, postJournal, TODAY } from './framework-helpers.js';

describe('Wave 3 financial statements, CSV export, related parties & readiness', () => {
  it('supports CSV export on statements, opening/closing trial balance views, P&L KPIs, and unified cross-statement tie-out', async () => {
    const c = await company('W3-Reports');
    const bank = await accountId(c, `code = '1103'`);
    const sales = await accountId(c, `code = '4101'`);
    const rent = await accountId(c, `code = '6201'`);

    await postJournal(c, {
      date: TODAY,
      memo: 'Cash sale',
      type: 'J03',
      lines: [
        { accountId: bank, debit: '10000000' },
        { accountId: sales, credit: '10000000' },
      ],
    });
    await postJournal(c, {
      date: TODAY,
      memo: 'Office rent paid',
      type: 'J10',
      lines: [
        { accountId: rent, debit: '2000000' },
        { accountId: bank, credit: '2000000' },
      ],
    });

    // CSV export works on Trial Balance
    const csvRes = await P.get(
      c.token,
      `/accounting/reports/trial-balance?asOf=${TODAY}&format=csv`,
    ).expect(200);
    expect(csvRes.headers['content-type']).toContain('text/csv');
    expect(csvRes.text).toContain('W3-Reports');
    expect(csvRes.text).toContain('Generated');

    // Opening & Closing TB views work
    const openTb = (
      await P.get(c.token, `/accounting/reports/trial-balance?asOf=${TODAY}&view=opening`).expect(
        200,
      )
    ).body;
    expect(openTb.view).toBe('opening');
    expect(openTb.balanced).toBe(true);

    const closeTb = (
      await P.get(c.token, `/accounting/reports/trial-balance?asOf=${TODAY}&view=closing`).expect(
        200,
      )
    ).body;
    expect(closeTb.view).toBe('closing');
    expect(closeTb.balanced).toBe(true);

    // P&L includes costsPctOfRevenue KPI
    const pl = (await P.get(c.token, `/accounting/reports/profit-and-loss?to=${TODAY}`).expect(200))
      .body;
    expect(pl.measures.costsPctOfRevenue[0]).toBe('20.0');

    // Unified Cross-Statement Tie-Out passes all 4 checks
    const tie = (await P.get(c.token, `/accounting/reports/tie-out?to=${TODAY}`).expect(200)).body;
    expect(tie.allPassed).toBe(true);
    expect(tie.checks).toHaveLength(4);
  });

  it('manages IAS 24 Related Parties register and computes Section 23 Financial Readiness + Evidence Package PDF', async () => {
    const c = await company('W3-Readiness');
    const bank = await accountId(c, `code = '1103'`);
    const sales = await accountId(c, `code = '4101'`);
    await postJournal(c, {
      date: TODAY,
      memo: 'Commercial sale',
      type: 'J03',
      lines: [
        { accountId: bank, debit: '5000000' },
        { accountId: sales, credit: '5000000' },
      ],
    });

    // Create & close Related Party disclosure
    const rp = (
      await P.post(c.token, '/accounting/reports/related-parties', {
        partyName: 'Alhaji Musa (Director)',
        relationshipType: 'director',
        effectiveDate: TODAY,
        transactionType: 'Personal guarantee',
        description: 'Director provided guarantee for supplier credit line',
        amountKobo: '2000000',
        outstandingBalanceKobo: '2000000',
      }).expect(201)
    ).body;

    const list = (await P.get(c.token, '/accounting/reports/related-parties').expect(200)).body;
    expect(list.relatedParties).toHaveLength(1);
    expect(list.relatedParties[0].partyName).toBe('Alhaji Musa (Director)');

    await P.put(c.token, `/accounting/reports/related-parties/${rp.id}`, {
      status: 'closed',
      outstandingBalanceKobo: '0',
    }).expect(200);

    // Financial Readiness ratios
    const ready = (
      await P.get(c.token, `/accounting/reports/financial-readiness?to=${TODAY}`).expect(200)
    ).body;
    expect(ready.profitability.netRevenueKobo).toBe('5000000');
    expect(ready.liquidity.availableUnrestrictedCashKobo).toBe('5000000');

    // Time-stamped Evidence Package PDF
    const pdfRes = await P.get(c.token, `/accounting/reports/evidence-package?to=${TODAY}`).expect(
      200,
    );
    expect(pdfRes.headers['content-type']).toContain('application/pdf');
  });
});
