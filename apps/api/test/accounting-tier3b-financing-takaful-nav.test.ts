import { describe, expect, it } from 'vitest';
import { company, member, P, TODAY } from './framework-helpers.js';

describe('Tier 3B financing schedules, M01/M02 memo sync, Takaful Operator & Unitized NAV', () => {
  it('auto-syncs M02 memorandum register on approval, generates instalment schedule, and handles hardship deferral & restructuring with zero compounding', async () => {
    const c = await company('T3B-Fin');
    const secondApprover = await member(c, 'owner');

    // Create financing party & Murabaha contract (received -> M02)
    const party = (
      await P.post(c.token, '/islamic/financing/parties', {
        name: 'Jaiz Islamic Bank',
        kind: 'bank',
      }).expect(201)
    ).body;

    const contract = (
      await P.post(c.token, '/islamic/financing/contracts', {
        type: 'murabaha',
        side: 'received',
        partyId: party.id,
        title: 'Equipment Murabaha Facility',
        startDate: TODAY,
        amountKobo: '10000000',
        profitKobo: '2000000',
      }).expect(201)
    ).body;

    // Second person approves -> automatically creates M02 memorandum record
    await P.post(secondApprover, `/islamic/financing/contracts/${contract.id}/approve`, {
      shariahApprovedBy: 'Shariah Advisory Board',
      shariahReference: 'SAB-2027-01',
    }).expect(200);

    const memoSync = (
      await P.post(c.token, `/islamic/financing/contracts/${contract.id}/sync-memo`, {}).expect(200)
    ).body;
    expect(memoSync.registerCode).toBe('M02');
    expect(memoSync.amountMinor).toBe('12000000');

    // Generate 6 monthly instalments (₦2,000,000 each = ₦12,000,000 total)
    const sched = (
      await P.post(c.token, `/islamic/financing/contracts/${contract.id}/schedule`, {
        instalmentsCount: 6,
        firstDueDate: TODAY,
        frequency: 'monthly',
      }).expect(201)
    ).body;
    expect(sched.count).toBe(6);

    // Pay first instalment in full
    const inst1Id = sched.instalments[0].id as string;
    const paid1 = (
      await P.post(
        c.token,
        `/islamic/financing/contracts/${contract.id}/instalments/${inst1Id}/pay`,
        {
          amountKobo: sched.instalments[0].totalKobo,
          paidDate: TODAY,
        },
      ).expect(200)
    ).body;
    expect(paid1.status).toBe('paid');

    // Check overdue 3 months later
    const view1 = (
      await P.get(
        c.token,
        `/islamic/financing/contracts/${contract.id}/schedule?asOf=2027-04-15`,
      ).expect(200)
    ).body;
    expect(view1.overdueCount).toBeGreaterThan(0);

    // Hardship deferral shifts pending instalments forward with ZERO penalty
    const def = (
      await P.post(c.token, `/islamic/financing/contracts/${contract.id}/restructure`, {
        action: 'hardship_deferral',
        reason: 'Supply chain disruption',
        deferMonths: 3,
      }).expect(200)
    ).body;
    expect(def.additionalPenaltyKobo).toBe('0');
    expect(def.shiftedCount).toBe(5);

    // Full restructuring re-amortizes remaining ₦10,000,000 over 10 instalments with ZERO additional profit
    const rest = (
      await P.post(c.token, `/islamic/financing/contracts/${contract.id}/restructure`, {
        action: 'restructure',
        reason: 'Extended repayment tenure',
        newInstalmentsCount: 10,
        newFirstDueDate: '2027-05-01',
      }).expect(200)
    ).body;
    expect(rest.additionalProfitKobo).toBe('0');
    expect(BigInt(rest.remainingTotalKobo)).toBe(
      12_000_000n - BigInt(sched.instalments[0].totalKobo),
    );
    expect(rest.newInstalmentsCount).toBe(10);
  });

  it('tracks Takaful Operator Tabarru risk fund, Wakala fee & surplus sharing, and Islamic Fund Manager Unitized NAV', async () => {
    const c = await company('T3B-Inst');

    // 1. Takaful Operator Perspective (15% Wakala fee, 70% participant / 30% operator surplus)
    const fund = (
      await P.post(c.token, '/islamic/institutional/takaful-funds', {
        code: 'TAK-GEN',
        name: 'General Takaful Risk Pool',
        model: 'wakala',
        wakalaFeeBp: 1500,
        surplusShareParticipantBp: 7000,
      }).expect(201)
    ).body;

    // Contribution of ₦1,000,000 -> ₦150,000 Wakala fee + ₦850,000 net Tabarru'
    const contrib = (
      await P.post(c.token, `/islamic/institutional/takaful-funds/${fund.id}/transactions`, {
        txnType: 'contribution',
        txnDate: TODAY,
        amountKobo: '100000000',
        counterparty: 'Policyholder Group A',
        description: 'Annual motor takaful contributions',
      }).expect(201)
    ).body;
    expect(contrib.wakalaFeeKobo).toBe('15000000');
    expect(contrib.tabarruBalanceKobo).toBe('85000000');

    // Claim paid of ₦350,000 -> Tabarru' drops to ₦500,000
    const claim = (
      await P.post(c.token, `/islamic/institutional/takaful-funds/${fund.id}/transactions`, {
        txnType: 'claim_paid',
        txnDate: TODAY,
        amountKobo: '35000000',
        description: 'Settled accident claim #44',
      }).expect(201)
    ).body;
    expect(claim.tabarruBalanceKobo).toBe('50000000');

    // Surplus distribution of ₦200,000 -> ₦140,000 participants + ₦60,000 operator
    const surplus = (
      await P.post(c.token, `/islamic/institutional/takaful-funds/${fund.id}/transactions`, {
        txnType: 'surplus_distribution',
        txnDate: TODAY,
        amountKobo: '20000000',
        description: 'Year-end underwriting surplus distribution',
      }).expect(201)
    ).body;
    expect(surplus.participantShareKobo).toBe('14000000');
    expect(surplus.operatorShareKobo).toBe('6000000');
    expect(surplus.tabarruBalanceKobo).toBe('30000000');

    // 2. Islamic Fund Manager Unitized NAV
    const ufund = (
      await P.post(c.token, '/islamic/institutional/unit-funds', {
        code: 'HALAL-EQ',
        name: 'Barakah Shariah Equity Fund',
        currency: 'NGN',
        initialNavPerUnitKobo: '10000', // ₦100.00/unit
        managementFeeBp: 150,
      }).expect(201)
    ).body;

    // Subscription of ₦1,000,000 at ₦100/unit -> 10,000.000 units (10,000,000 milli-units)
    const sub = (
      await P.post(c.token, `/islamic/institutional/unit-funds/${ufund.id}/transactions`, {
        txnType: 'subscription',
        txnDate: TODAY,
        investorName: 'Institutional Investor 1',
        amountKobo: '100000000',
      }).expect(201)
    ).body;
    expect(sub.totalUnitsMilli).toBe('10000000');
    expect(sub.navPerUnitKobo).toBe('10000');

    // Mark-to-market valuation to ₦1,200,000 -> NAV/unit rises to ₦120.00 (12,000 kobo)
    const val = (
      await P.post(c.token, `/islamic/institutional/unit-funds/${ufund.id}/transactions`, {
        txnType: 'nav_valuation',
        txnDate: TODAY,
        amountKobo: '120000000',
        notes: 'Q1 portfolio mark-to-market',
      }).expect(201)
    ).body;
    expect(val.navPerUnitKobo).toBe('12000');

    // Redemption of ₦240,000 at ₦120/unit -> redeems 2,000.000 units, leaving 8,000.000 units & ₦960,000 NAV
    const red = (
      await P.post(c.token, `/islamic/institutional/unit-funds/${ufund.id}/transactions`, {
        txnType: 'redemption',
        txnDate: TODAY,
        investorName: 'Institutional Investor 1',
        amountKobo: '24000000',
      }).expect(201)
    ).body;
    expect(red.totalUnitsMilli).toBe('8000000');
    expect(red.navKobo).toBe('96000000');
    expect(red.navPerUnitKobo).toBe('12000');
  });
});
