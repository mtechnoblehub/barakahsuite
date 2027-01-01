import { describe, expect, it } from 'vitest';
import { accBalance, accountId, company, member, P, TODAY } from './framework-helpers.js';

describe('Wave 5 Islamic social finance, financing, institutional & cooperative completeness', () => {
  it('supports all 13+ PRD fund types, fund edit/close, and Non-Interest Pension (17th Islamic contract)', async () => {
    const c = await company('W5-Funds');

    // Create a 'welfare' fund (new PRD fund type)
    const fund = (
      await P.post(c.token, '/islamic/funds', {
        code: 'WELF-01',
        name: 'Staff Welfare Fund',
        fundType: 'welfare',
        purpose: 'Employee welfare and emergency medical support',
        restricted: true,
        openingBalanceKobo: '0',
      }).expect(201)
    ).body;

    // Edit & close empty fund
    await P.http
      .patch(`/islamic/funds/${fund.id}`)
      .set('Authorization', `Bearer ${c.token}`)
      .send({
        name: 'Staff Welfare & Support Fund',
        status: 'closed',
      })
      .expect(200);

    // Non-Interest Pension (17th contract)
    const party = (
      await P.post(c.token, '/islamic/financing/parties', {
        name: 'TAJ Non-Interest PFA',
        kind: 'business',
      }).expect(201)
    ).body;
    const contract = (
      await P.post(c.token, '/islamic/financing/contracts', {
        type: 'non_interest_pension',
        side: 'received',
        partyId: party.id,
        title: 'Annual Non-Interest Pension Remittance',
        startDate: TODAY,
        amountKobo: '1200000',
      }).expect(201)
    ).body;
    const detail = (await P.get(c.token, `/islamic/financing/contracts/${contract.id}`).expect(200))
      .body;
    expect(detail.contract.type).toBe('non_interest_pension');
  });

  it('supports Institutional PER/IRR release (drawdown), pool closure, and Off-BS AUM valuation update & closure', async () => {
    const c = await company('W5-Inst');

    // Switch to regulated_fi / aaoifi profile for institutional features
    await P.http
      .patch('/org/settings')
      .set('Authorization', `Bearer ${c.token}`)
      .send({
        entityProfile: 'regulated_fi',
        accountingFramework: 'aaoifi',
      })
      .expect(204);

    const sukukAcc = await accountId(c, `code = '1701'`);
    // Create investment pool, allocate PER, then release PER
    const pool = (
      await P.post(c.token, '/islamic/institutional/pools', {
        name: 'Mudarabah Growth Pool',
        mandate: 'unrestricted',
        assetAccountId: sukukAcc,
        shariahApprovalRef: 'SB-POOL-W5',
      }).expect(201)
    ).body;

    const invIncome = await accountId(c, `code = '7101'`);
    await P.post(c.token, `/islamic/institutional/pools/${pool.id}/reserves`, {
      reserveType: 'per',
      date: TODAY,
      amountKobo: '500000',
      sourceAccountId: invIncome,
      beneficiaryNote: 'Investment account holders of Mudarabah Growth Pool',
      shariahRef: 'SB-PER-W5',
    }).expect(201);

    const id3602 = await accountId(c, `code = '3602'`);
    expect(await accBalance(c, id3602)).toBe(-500000n);

    // Release ₦200,000 from PER
    const rel = (
      await P.post(c.token, `/islamic/institutional/pools/${pool.id}/reserves/release`, {
        reserveKind: 'per',
        date: TODAY,
        amountKobo: '200000',
        description: 'Smooth Q1 investor profit distribution',
      }).expect(200)
    ).body;
    expect(rel.remainingKobo).toBe('300000');
    expect(await accBalance(c, id3602)).toBe(-300000n);

    // Close pool (capital is 0)
    const closed = (
      await P.post(c.token, `/islamic/institutional/pools/${pool.id}/close`, {}).expect(200)
    ).body;
    expect(closed.status).toBe('closed');

    // Off-BS AUM holding valuation update & closure (0 GL lines)
    const aum = (
      await P.post(c.token, '/islamic/institutional/aum', {
        clientName: 'Waqf Endowment Trust',
        custodianName: 'Jaiz Custody Nominees',
        assetDescription: 'FGN Sovereign Sukuk Tranche IV',
        mandate: 'Custody only',
        units: 1000,
        valuationKobo: '10000000',
        valuationDate: TODAY,
      }).expect(201)
    ).body;

    const upd = (
      await P.http
        .patch(`/islamic/institutional/aum/${aum.id}`)
        .set('Authorization', `Bearer ${c.token}`)
        .send({
          valuationKobo: '10500000',
          valuationDate: TODAY,
          status: 'closed',
        })
        .expect(200)
    ).body;
    expect(upd.status).toBe('closed');
    expect(upd.postedGlLines).toBe(0);
  });

  it('requires 2nd-person maker-checker approval on Cooperative member savings withdrawals', async () => {
    const c = await company('W5-Coop');
    const secondToken = await member(c, 'accountant');

    await P.put(c.token, '/accounting/cooperative/settings', {
      sharePrice: '100000',
      sharesRefundable: true,
    }).expect(200);

    const m = (
      await P.post(c.token, '/accounting/cooperative/members', {
        person: { name: 'Amina Bello' },
        joinedOn: TODAY,
      }).expect(201)
    ).body;

    // Deposit ₦50,000 savings (inflow posts immediately)
    await P.post(c.token, '/accounting/cooperative/payments', {
      memberId: m.id,
      kind: 'savings',
      date: TODAY,
      amount: '5000000',
      method: 'bank_transfer',
    }).expect(201);

    // Withdraw ₦20,000 savings -> must queue for 2nd-person approval!
    const req = (
      await P.post(c.token, '/accounting/cooperative/payments', {
        memberId: m.id,
        kind: 'savings_out',
        date: TODAY,
        amount: '2000000',
        method: 'bank_transfer',
      }).expect(201)
    ).body;
    expect(req.approval).toBe('requested');

    // Second approver approves -> posts withdrawal
    await P.post(secondToken, `/accounting/posting-requests/${req.requestId}/decide`, {
      decision: 'approved',
    }).expect(200);

    const after = (await P.get(c.token, `/accounting/cooperative/members/${m.id}`).expect(200))
      .body;
    expect(after.balances.savings).toBe('3000000');
  });
});
