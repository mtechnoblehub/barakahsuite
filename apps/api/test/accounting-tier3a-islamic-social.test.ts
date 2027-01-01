import { describe, expect, it } from 'vitest';
import { auth, company, P, TODAY } from './framework-helpers.js';

describe('Tier 3A Islamic social finance depth (Qard Hasan, Zakah & Waqf)', () => {
  it('supports Qard Hasan intake -> approval -> disbursement, hardship deferral, overdue ageing & revolving liquidity', async () => {
    const c = await company('T3A-Qard');

    // Create beneficiary & Qard Hasan fund
    const ben = (
      await P.post(c.token, '/islamic/beneficiaries', {
        name: 'Mallam Musa',
        category: 'miskin',
      }).expect(201)
    ).body;

    // 1. Submit intake application
    const app = (
      await P.post(c.token, '/islamic/qard-hasan/applications', {
        beneficiaryId: ben.id,
        requestedKobo: '12000000',
        tenureMonths: 6,
        purpose: 'Small business inventory restock',
        eligibilityScore: 85,
        guarantorName: 'Alhaji Bello',
      }).expect(201)
    ).body;
    expect(app.applicationNo).toMatch(/^QHA-/);
    expect(app.status).toBe('submitted');

    // 2. Approve application
    const decided = (
      await P.post(c.token, `/islamic/qard-hasan/applications/${app.id}/decide`, {
        decision: 'approved',
        decisionNote: 'Verified need & guarantor',
      }).expect(200)
    ).body;
    expect(decided.status).toBe('approved');

    // 3. Disburse approved application into a Qard Hasan loan
    const disb = (
      await P.post(c.token, `/islamic/qard-hasan/applications/${app.id}/disburse`, {
        disbursedDate: TODAY,
        firstDueDate: TODAY,
        method: 'cash',
      }).expect(201)
    ).body;
    expect(disb.status).toBe('disbursed');
    expect(disb.loanId).toBeTruthy();

    // 4. Analytics as of 3 months later shows overdue ageing buckets before hardship deferral
    const futureAsOf = '2027-04-01';
    const analytics1 = (
      await P.get(c.token, `/islamic/qard-hasan/analytics?asOf=${futureAsOf}`).expect(200)
    ).body;
    expect(BigInt(analytics1.ageing.overdueTotalKobo)).toBeGreaterThan(0n);
    expect(analytics1.liquidity.activeOutstandingKobo).toBe('12000000');

    // 5. Grant hardship deferral -> moves overdue principal back to current bucket
    const hard = (
      await P.post(c.token, `/islamic/qard-hasan/${disb.loanId}/hardship`, {
        hardshipStatus: 'approved_deferral',
        reason: 'Temporary medical emergency',
        deferredUntil: '2027-06-01',
      }).expect(200)
    ).body;
    expect(hard.hardshipStatus).toBe('approved_deferral');

    const analytics2 = (
      await P.get(c.token, `/islamic/qard-hasan/analytics?asOf=${futureAsOf}`).expect(200)
    ).body;
    expect(analytics2.ageing.overdueTotalKobo).toBe('0');
    expect(analytics2.liquidity.hardshipLoansCount).toBe(1);
  });

  it('supports Zakah tenant Nisab override, automated Hawl tracker, and dedicated Zakah & Waqf statements', async () => {
    const c = await company('T3A-Zakah');

    // 1. Set tenant Nisab override & Hawl start date > 354 days ago
    await P.http
      .patch('/islamic/zakah/settings')
      .set(auth(c.token))
      .send({
        nisabOverrideKobo: '500000000',
        nisabOverrideReason: 'Local Shariah council gold rate',
        hawlStartDate: '2025-12-01',
      })
      .expect(200);

    const overview = (await P.get(c.token, '/islamic/zakah').expect(200)).body;
    expect(overview.hawlTracker.effectiveNisabKobo).toBe('500000000');
    expect(overview.hawlTracker.nisabSource).toBe('tenant_override');
    expect(overview.hawlTracker.hawlComplete).toBe(true);

    // 2. Assessment uses tenant Nisab override (₦5,000,000)
    const assessment = (
      await P.post(c.token, '/islamic/zakah/assessments', {
        mode: 'manual',
        assessmentDate: TODAY,
        nisabStandard: 'gold',
        cashAndBankKobo: '600000000',
      }).expect(201)
    ).body;
    expect(BigInt(assessment.zakahDueKobo)).toBeGreaterThan(0n);
    const overview2 = (await P.get(c.token, '/islamic/zakah').expect(200)).body;
    expect(overview2.assessments[0].nisab_kobo).toBe('500000000');

    // 3. Dedicated Zakah Statement (AAOIFI FAS 9)
    const zStmt = (await P.get(c.token, '/islamic/zakah/statement').expect(200)).body;
    expect(zStmt.standard).toContain('FAS 9');
    expect(Object.keys(zStmt.asnafBreakdown)).toHaveLength(8);
    expect(zStmt.amilWithinCap).toBe(true);

    // 4. Dedicated Waqf Statement (AAOIFI FAS 37)
    const wStmt = (await P.get(c.token, '/islamic/waqf/statement').expect(200)).body;
    expect(wStmt.standard).toContain('FAS 37');
    expect(wStmt.corpus).toHaveProperty('closingCorpusKobo');
    expect(wStmt.incomeStatement).toHaveProperty('netDistributableSurplusKobo');
  });
});
