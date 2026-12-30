import { describe, expect, it } from 'vitest';
import { accBalance, accountId, agrees, type Co, company, P, TODAY } from './framework-helpers.js';

// Accounting module v2.0, phase 20: Institutional Islamic Finance (AAOIFI FAS 45/46/47 — AT84, AT85, AT86, TX201-TX205).

const entryCount = (c: Co) =>
  P.asBusiness(
    c.id,
    async (tx) => (await tx.query(`SELECT count(*)::int AS n FROM journal_entries`)).rows[0].n,
  );

describe('institutional Islamic finance AAOIFI FAS 45/46/47 (phase 20)', () => {
  it('AT85: gates quasi-equity to AAOIFI profile and keeps 3601 separate from shareholder equity & liabilities', async () => {
    const c = await company('AT85-QuasiEquity');

    // Ordinary IFRS/SME entity is refused
    const blocked = await P.post(c.token, '/islamic/institutional/quasi-equity', {
      investorName: 'Al-Noor Endowment',
      mandate: 'unrestricted',
      profitShareBp: 7000,
      shariahRef: 'SB-2026-01',
    }).expect(409);
    expect(blocked.body.code).toBe('AAOIFI_PROFILE_REQUIRED');

    // Enable AAOIFI framework
    await P.http
      .patch('/org/settings')
      .set({ Authorization: `Bearer ${c.token}` })
      .send({ entityProfile: 'regulated_fi', accountingFramework: 'aaoifi' })
      .expect(204);

    const qe = (
      await P.post(c.token, '/islamic/institutional/quasi-equity', {
        investorName: 'Al-Noor Endowment',
        mandate: 'unrestricted',
        profitShareBp: 7000,
        shariahRef: 'SB-2026-01',
      }).expect(201)
    ).body;

    // TX201: Subscription ₦500,000 -> Dr Bank / Cr 3601
    await P.post(c.token, `/islamic/institutional/quasi-equity/${qe.id}/movements`, {
      kind: 'subscription',
      date: TODAY,
      amountKobo: '50000000',
    }).expect(201);

    const acc3601 = await accountId(c, `code = '3601'`);
    const shareCap = await accountId(c, `code = '3102'`);
    expect(await accBalance(c, acc3601)).toBe(-50_000_000n);
    expect(await accBalance(c, shareCap)).toBe(0n);

    // TX202: Partial redemption ₦150,000 -> remaining ₦350,000
    const red = (
      await P.post(c.token, `/islamic/institutional/quasi-equity/${qe.id}/movements`, {
        kind: 'redemption',
        date: TODAY,
        amountKobo: '15000000',
      }).expect(201)
    ).body;
    expect(red.balanceKobo).toBe('35000000');
    expect(await accBalance(c, acc3601)).toBe(-35_000_000n);

    // Over-redemption refused
    const over = await P.post(c.token, `/islamic/institutional/quasi-equity/${qe.id}/movements`, {
      kind: 'redemption',
      date: TODAY,
      amountKobo: '40000000',
    }).expect(409);
    expect(over.body.code).toBe('EXCEEDS_QUASI_EQUITY_BALANCE');
    await agrees(c);
  });

  it('AT84: executes inter-pool transfer conserving value and allocates PER/IRR reserves (TX204-TX205)', async () => {
    const c = await company('AT84-Pools');
    await P.http
      .patch('/org/settings')
      .set({ Authorization: `Bearer ${c.token}` })
      .send({ entityProfile: 'investment_vehicle', accountingFramework: 'aaoifi' })
      .expect(204);

    const sukukAcc = await accountId(c, `code = '1701'`);
    const fundAcc = await accountId(c, `code = '1703'`);
    const invIncome = await accountId(c, `code = '7101'`);

    const p1 = (
      await P.post(c.token, '/islamic/institutional/pools', {
        name: 'General Unrestricted Pool',
        mandate: 'unrestricted',
        assetAccountId: sukukAcc,
        shariahApprovalRef: 'SB-POOL-01',
      }).expect(201)
    ).body;

    const p2 = (
      await P.post(c.token, '/islamic/institutional/pools', {
        name: 'Restricted Infrastructure Pool',
        mandate: 'restricted',
        assetAccountId: fundAcc,
        shariahApprovalRef: 'SB-POOL-02',
      }).expect(201)
    ).body;

    // a pool can only send what it holds
    const empty = await P.post(c.token, '/islamic/institutional/pools/transfer', {
      sourcePoolId: p1.id,
      destinationPoolId: p2.id,
      date: TODAY,
      amountKobo: '20000000',
      valuationBasis: 'Independent NAV at transfer date',
    }).expect(409);
    expect(empty.body.code).toBe('EXCEEDS_POOL_BALANCE');

    // ₦300,000 goes in from the bank; nothing else is in the account to give to the pool
    const into = (kind: string, amountKobo: string) =>
      P.post(c.token, `/islamic/institutional/pools/${p1.id}/movements`, {
        kind,
        date: TODAY,
        amountKobo,
      });
    expect((await into('funded', '30000000').expect(201)).body.carryingKobo).toBe('30000000');
    expect((await into('already_held', '1').expect(409)).body.code).toBe('EXCEEDS_ACCOUNT_BALANCE');

    // TX204: Inter-pool transfer ₦200,000 -> zero invented income
    await P.post(c.token, '/islamic/institutional/pools/transfer', {
      sourcePoolId: p1.id,
      destinationPoolId: p2.id,
      date: TODAY,
      amountKobo: '20000000',
      valuationBasis: 'Independent NAV at transfer date',
    }).expect(200);

    expect(await accBalance(c, fundAcc)).toBe(20_000_000n);
    expect(await accBalance(c, sukukAcc)).toBe(10_000_000n);
    expect((await into('withdrawn', '10000001').expect(409)).body.code).toBe(
      'EXCEEDS_POOL_BALANCE',
    );
    expect(await accBalance(c, invIncome)).toBe(0n);

    // TX205: Allocate ₦10,000 to PER (3602)
    await P.post(c.token, `/islamic/institutional/pools/${p1.id}/reserves`, {
      reserveType: 'per',
      date: TODAY,
      amountKobo: '1000000',
      sourceAccountId: invIncome,
      beneficiaryNote: 'Investment account holders of General Pool',
      shariahRef: 'SB-PER-2026',
    }).expect(201);

    const perAcc = await accountId(c, `code = '3602'`);
    expect(await accBalance(c, perAcc)).toBe(-1_000_000n);
    await agrees(c);
  });

  it('AT86: records off-balance-sheet AUM with zero GL assets and posts only earned Wakala fee (TX203)', async () => {
    const c = await company('AT86-AUM');
    const before = await entryCount(c);

    const holding = (
      await P.post(c.token, '/islamic/institutional/aum', {
        clientName: 'Kano Education Endowment',
        custodianName: 'FBNQuest Trustees',
        assetDescription: 'FGN Sovereign Sukuk 2033',
        mandate: 'Discretionary Wakala custody',
        units: 5000,
        valuationKobo: '500000000',
        valuationDate: TODAY,
      }).expect(201)
    ).body;

    // Zero journal entries created for third-party AUM!
    expect(await entryCount(c)).toBe(before);

    // Record earned ₦25,000 management fee -> Dr 1206 Commission receivable / Cr 4205 Wakala fees
    await P.post(c.token, `/islamic/institutional/aum/${holding.id}/fees`, {
      date: TODAY,
      amountKobo: '2500000',
      receivedInCash: false,
      description: 'Q4 Wakala custody management fee',
    }).expect(201);

    const feeRec = await accountId(c, `code = '1206'`);
    const wakalaIncome = await accountId(c, `code = '4205'`);
    expect(await accBalance(c, feeRec)).toBe(2_500_000n);
    expect(await accBalance(c, wakalaIncome)).toBe(-2_500_000n);
    await agrees(c);
  });
});
