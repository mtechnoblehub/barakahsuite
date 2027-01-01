import { describe, expect, it } from 'vitest';
import { accBalance, accountId, company, customer, P, TODAY } from './framework-helpers.js';

describe('Wave 4 multicurrency, schedules, intangibles, working capital & tax depth', () => {
  it('supports FX exposure report, accrued income clearing (TX054), intangible phase transition & disposal, and CCC analytics', async () => {
    const c = await company('W4-Depth');
    const cust = await customer(c);

    // 1. FX Report returns functional currency, exposure, realised FX & rate register
    const fx = (await P.get(c.token, '/accounting/currencies/fx-report').expect(200)).body;
    expect(fx.functionalCurrency).toBe('NGN');
    expect(fx.realisedFx).toHaveProperty('gainKobo');
    expect(fx.realisedFx).toHaveProperty('lossKobo');

    // 2. Accrued Income -> Clear to AR without double income (TX054)
    const id1213 = await accountId(c, `code = '1213'`);
    const id4102 = await accountId(c, `code = '4102'`);
    const sched = (
      await P.post(c.token, '/accounting/schedules', {
        kind: 'accrued_income',
        title: 'Consulting Retainer Accrual',
        startDate: TODAY,
        periods: 1,
        totalKobo: '500000',
        balanceAccountId: id1213,
        recognitionAccountId: id4102,
        postInitial: false,
      }).expect(201)
    ).body;
    await P.post(
      c.token,
      `/accounting/schedules/${sched.id}/lines/${sched.lines[0].id}/post`,
      {},
    ).expect(200);
    expect(await accBalance(c, id1213)).toBe(500000n);

    await P.post(c.token, `/accounting/schedules/${sched.id}/clear`, {
      date: TODAY,
      amountKobo: '500000',
      contactId: cust,
      reference: 'INV-ACC-001',
    }).expect(200);
    expect(await accBalance(c, id1213)).toBe(0n);

    // 3. Intangible phase transition (research -> development) and disposal
    const proj = (
      await P.post(c.token, '/accounting/v2-extras/intangibles', {
        title: 'Core Ledger Engine',
        phase: 'research',
        criteriaMet: false,
        usefulLifeMonths: 36,
      }).expect(201)
    ).body;

    const trans = (
      await P.post(c.token, `/accounting/v2-extras/intangibles/${proj.id}/transition`, {
        date: TODAY,
        usefulLifeMonths: 48,
        criteriaNote: 'Technical feasibility and commercial viability approved by board',
      }).expect(200)
    ).body;
    expect(trans.phase).toBe('development');

    await P.post(c.token, `/accounting/v2-extras/intangibles/${proj.id}/spend`, {
      date: TODAY,
      amountKobo: '1000000',
      description: 'Prototype build',
    }).expect(201);

    const disp = (
      await P.post(c.token, `/accounting/v2-extras/intangibles/${proj.id}/dispose`, {
        date: TODAY,
        proceedsKobo: '1200000',
        reason: 'Sold IP rights',
      }).expect(200)
    ).body;
    expect(disp.gainOrLossKobo).toBe('200000');

    // 4. Management overview includes DSO / DIO / DPO / CCC analytics
    const mgmt = (await P.get(c.token, '/accounting/management').expect(200)).body;
    expect(mgmt.analytics).toHaveProperty('cashConversionCycleDays');
    expect(mgmt.analytics).toHaveProperty('currentRatio');
  });

  it('supports IAS 12 Deferred Tax OCI recognition (3111) and WHT Credit Certificate register', async () => {
    const c = await company('W4-Tax');
    const cust = await customer(c);

    // Deferred tax routed to OCI (3111)
    await P.post(c.token, '/accounting/tax-compliance/deferred-tax', {
      asOfDate: TODAY,
      title: 'PPE Revaluation Surplus DTL',
      category: 'ppe',
      basisType: 'asset',
      carryingAmountKobo: '10000000',
      taxBaseKobo: '8000000',
      rateBp: 3000,
      recognitionDestination: 'oci',
      postToLedger: true,
    }).expect(201);

    const id3111 = await accountId(c, `code = '3111'`);
    const id2603 = await accountId(c, `code = '2603'`);
    expect(await accBalance(c, id3111)).toBe(600000n);
    expect(await accBalance(c, id2603)).toBe(-600000n);

    // WHT Credit Certificate register
    const cert = (
      await P.post(c.token, '/accounting/tax-compliance/wht-certificates', {
        certificateNo: 'WHT-CERT-2027-001',
        issuedDate: TODAY,
        taxAuthority: 'FIRS / NRS',
        contactId: cust,
        amountKobo: '500000',
      }).expect(201)
    ).body;

    const list1 = (await P.get(c.token, '/accounting/tax-compliance/wht-certificates').expect(200))
      .body;
    expect(list1.availableTotalKobo).toBe('500000');

    await P.post(c.token, `/accounting/tax-compliance/wht-certificates/${cert.id}/apply`, {
      notes: 'Applied against CIT assessment',
    }).expect(200);

    const list2 = (await P.get(c.token, '/accounting/tax-compliance/wht-certificates').expect(200))
      .body;
    expect(list2.availableTotalKobo).toBe('0');
  });
});
