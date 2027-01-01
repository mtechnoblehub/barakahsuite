import { describe, expect, it } from 'vitest';
import { agrees, company, P, sale, TODAY } from './framework-helpers.js';

describe('Tier 3C advanced IFRS/IAS reporting (IAS 40, IAS 19, IAS 29, IAS 34, IFRS 7, IFRS 19)', () => {
  it('posts IAS 40 investment property FVPL revaluation and IAS 19 actuarial P&L/OCI split with balanced GL', async () => {
    const c = await company('T3C-IAS');

    // 1. IAS 40 Investment Property FVPL
    const prop = (
      await P.post(c.token, '/accounting/v2-extras/investment-properties', {
        code: 'IP-001',
        name: 'Victoria Island Commercial Plaza',
        location: 'Lagos',
        acquisitionDate: TODAY,
        costKobo: '5000000000',
        valuationModel: 'fair_value',
      }).expect(201)
    ).body;

    const reval = (
      await P.post(c.token, `/accounting/v2-extras/investment-properties/${prop.id}/revalue`, {
        valuationDate: TODAY,
        newFairValueKobo: '6500000000',
        valuerName: 'Knight Frank Nigeria',
        basis: 'Open market income capitalisation',
      }).expect(201)
    ).body;
    expect(reval.gainOrLossKobo).toBe('1500000000');
    expect(reval.entryId).toBeTruthy();

    // 2. IAS 19 Actuarial Schedule (P&L service+finance cost vs OCI remeasurement)
    const ias19 = (
      await P.post(c.token, '/accounting/v2-extras/ias19', {
        planName: 'Staff Gratuity Defined Benefit Plan',
        valuationDate: TODAY,
        openingObligationKobo: '100000000',
        currentServiceCostKobo: '20000000',
        netFinanceCostKobo: '10000000',
        benefitsPaidKobo: '5000000',
        actuarialRemeasurementOciKobo: '8000000',
        discountRateBp: 1400,
        salaryGrowthBp: 800,
        actuaryName: 'HR Nigeria Actuaries',
      }).expect(201)
    ).body;
    // 100M + 20M + 10M - 5M + 8M = 133M
    expect(ias19.closingObligationKobo).toBe('133000000');
    expect(ias19.pnlExpenseKobo).toBe('30000000');
    expect(ias19.ociRemeasurementKobo).toBe('8000000');
    expect(ias19.entryId).toBeTruthy();

    // 3. IAS 29 Hyperinflationary Restatement
    await P.post(c.token, '/accounting/v2-extras/ias29/indices', {
      periodMonth: '2026-01',
      cpiIndex: 100,
      source: 'NBS CPI',
    }).expect(201);
    await P.post(c.token, '/accounting/v2-extras/ias29/indices', {
      periodMonth: '2027-01',
      cpiIndex: 150,
      source: 'NBS CPI',
    }).expect(201);

    const ias29 = (
      await P.get(
        c.token,
        '/accounting/v2-extras/ias29/restatement?baseMonth=2026-01&reportingMonth=2027-01',
      ).expect(200)
    ).body;
    expect(ias29.conversionFactor).toBe(1.5);
    expect(ias29.lines.length).toBeGreaterThan(0);
    expect(ias29).toHaveProperty('netMonetaryGainOrLossKobo');

    await agrees(c);
  });

  it('produces IAS 34 interim report, IFRS 7 quantitative risk disclosures, and IFRS 19 reduced-disclosure schedule', async () => {
    const c = await company('T3C-Disc');
    const cust = (
      await P.post(c.token, '/accounting/contacts', {
        name: 'Enterprise Client Ltd',
        isCustomer: true,
      }).expect(201)
    ).body;
    await sale(c, cust.id, '250000');

    // 1. IAS 34 Interim Financial Report
    const ias34 = (
      await P.get(c.token, `/accounting/reports/ias34-interim?from=2027-01-01&to=${TODAY}`).expect(
        200,
      )
    ).body;
    expect(ias34.standard).toContain('IAS 34');
    expect(BigInt(ias34.condensedProfitOrLoss.currentRevenueKobo)).toBeGreaterThan(0n);
    expect(ias34.requiredExplanatoryNotesChecklist.length).toBeGreaterThanOrEqual(5);

    // 2. IFRS 7 Quantitative Risk Disclosures
    const ifrs7 = (await P.get(c.token, `/accounting/reports/ifrs7-risk?asOf=${TODAY}`).expect(200))
      .body;
    expect(ifrs7.standard).toContain('IFRS 7');
    expect(BigInt(ifrs7.creditRisk.totalReceivablesExposureKobo)).toBeGreaterThan(0n);
    expect(ifrs7.liquidityRisk).toHaveProperty('maturityLadderKobo');

    // 3. IFRS 19 Subsidiary Reduced-Disclosure Schedule
    const ifrs19 = (
      await P.get(c.token, `/accounting/reports/ifrs19-reduced?from=2027-01-01&to=${TODAY}`).expect(
        200,
      )
    ).body;
    expect(ifrs19.standard).toContain('IFRS 19');
    expect(ifrs19.eligibleForReducedDisclosures).toBe(true);
    expect(BigInt(ifrs19.requiredReducedDisclosures.revenueTotalKobo)).toBeGreaterThan(0n);
    expect(ifrs19.omittedFullIfrsDisclosuresPermitted.length).toBeGreaterThanOrEqual(4);
  });
});
