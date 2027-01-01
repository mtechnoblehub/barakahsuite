import { describe, expect, it } from 'vitest';
import {
  accBalance,
  accountId,
  agrees,
  company,
  P,
  postJournal,
  TODAY,
} from './framework-helpers.js';

// Accounting module v2.0, phase 19: analytical cost allocation (AT74), IFRS 16 leases (AT64),
// Capital WIP commissioning (AT62), and PPE upward revaluation & impairment (AT98).

describe('cost allocation, leases, CWIP & revaluations (phase 19)', () => {
  it('AT74: allocates overhead across departments with zero net change to consolidated expense', async () => {
    const c = await company('AT74-Alloc');
    const rent = await accountId(c, `code = '6201'`);
    const bank = await accountId(c, `code = '1103'`);
    const capital = await accountId(c, `code = '3101'`);

    // Create two departments
    const d1 = (await P.post(c.token, '/hr/departments', { name: 'Retail' }).expect(201)).body;
    const d2 = (await P.post(c.token, '/hr/departments', { name: 'Wholesale' }).expect(201)).body;

    // Seed bank and pay ₦100,000 unallocated office rent
    await postJournal(c, {
      date: TODAY,
      memo: 'Capital',
      type: 'J26',
      lines: [
        { accountId: bank, debit: '20000000' },
        { accountId: capital, credit: '20000000' },
      ],
    });

    await postJournal(c, {
      date: TODAY,
      memo: 'Unallocated rent',
      type: 'J10',
      lines: [
        { accountId: rent, debit: '10000000' },
        { accountId: bank, credit: '10000000' },
      ],
    });

    const prof = (
      await P.post(c.token, '/accounting/management/allocations/profiles', {
        name: 'Office rent by floor area',
        driver: 'floor_area',
        sourceAccountId: rent,
        targets: [
          { departmentId: d1.id, label: 'Retail', weightBp: 6000 },
          { departmentId: d2.id, label: 'Wholesale', weightBp: 4000 },
        ],
      }).expect(201)
    ).body;

    const run = (
      await P.post(c.token, `/accounting/management/allocations/profiles/${prof.id}/run`, {
        date: TODAY,
        amountKobo: '10000000',
      }).expect(200)
    ).body;
    expect(run.breakdown[0].amountKobo).toBe('6000000');
    expect(run.breakdown[1].amountKobo).toBe('4000000');

    // Consolidated rent expense stays EXACTLY ₦100,000 (zero additional expense!)
    expect(await accBalance(c, rent)).toBe(10_000_000n);
    await agrees(c);
  });

  it('AT64: recognises IFRS 16 lease, posts payment and depreciates ROU asset', async () => {
    const c = await company('AT64-Lease');
    const bank = await accountId(c, `code = '1103'`);
    const capital = await accountId(c, `code = '3101'`);
    const rou = await accountId(c, `code = '1606'`);
    const rouDep = await accountId(c, `code = '1608'`);
    const liab = await accountId(c, `code = '2303'`);

    await postJournal(c, {
      date: TODAY,
      memo: 'Capital',
      type: 'J26',
      lines: [
        { accountId: bank, debit: '50000000' },
        { accountId: capital, credit: '50000000' },
      ],
    });

    const lease = (
      await P.post(c.token, '/accounting/management/leases', {
        title: 'Abuja Office Lease',
        lessorName: 'Aso Properties Ltd',
        commencementDate: TODAY,
        termMonths: 24,
        initialValueKobo: '24000000',
        monthlyPaymentKobo: '1000000',
      }).expect(201)
    ).body;
    expect(await accBalance(c, rou)).toBe(24_000_000n);
    expect(await accBalance(c, liab)).toBe(-24_000_000n);

    await P.post(c.token, `/accounting/management/leases/${lease.id}/payments`, {
      date: TODAY,
      principalKobo: '1000000',
      costKobo: '0',
    }).expect(201);
    expect(await accBalance(c, liab)).toBe(-23_000_000n);

    await P.post(c.token, `/accounting/management/leases/${lease.id}/depreciation`, {
      date: TODAY,
      amountKobo: '1000000',
    }).expect(201);
    expect(await accBalance(c, rouDep)).toBe(-1_000_000n);
    await agrees(c);
  });

  it('AT62 & AT98: accumulates CWIP, commissions PPE, then posts upward OCI revaluation and impairment', async () => {
    const c = await company('AT62-AT98');
    const bank = await accountId(c, `code = '1103'`);
    const capital = await accountId(c, `code = '3101'`);
    const cwip = await accountId(c, `code = '1511'`);
    const buildings = await accountId(c, `code = '1502'`);
    const revReserve = await accountId(c, `code = '3110'`);
    const impAccum = await accountId(c, `code = '1513'`);

    await postJournal(c, {
      date: TODAY,
      memo: 'Capital',
      type: 'J26',
      lines: [
        { accountId: bank, debit: '100000000' },
        { accountId: capital, credit: '100000000' },
      ],
    });

    // AT62: CWIP spend & commissioning
    const proj = (
      await P.post(c.token, '/accounting/management/cwip', {
        title: 'Warehouse extension',
        targetAccountId: buildings,
        budgetKobo: '50000000',
      }).expect(201)
    ).body;

    await P.post(c.token, `/accounting/management/cwip/${proj.id}/spend`, {
      date: TODAY,
      amountKobo: '30000000',
      description: 'Foundation and steelwork',
    }).expect(201);
    expect(await accBalance(c, cwip)).toBe(30_000_000n);
    expect(await accBalance(c, buildings)).toBe(0n);

    await P.post(c.token, `/accounting/management/cwip/${proj.id}/commission`, {
      date: TODAY,
    }).expect(200);
    expect(await accBalance(c, cwip)).toBe(0n);
    expect(await accBalance(c, buildings)).toBe(30_000_000n);
    // and it is in the register, so it is depreciated with the rest
    const made = await P.asBusiness(
      c.id,
      async (tx) =>
        (
          await tx.query(
            `SELECT a.id, a.code, a.purchase_cost::text AS cost, a.acquisition_type, a.useful_life_months > 0 AS life
               FROM fixed_assets a JOIN capital_wip_projects p ON p.asset_id = a.id WHERE p.id = $1`,
            [proj.id],
          )
        ).rows,
    );
    expect(made).toEqual([
      {
        id: expect.any(String),
        code: proj.number,
        cost: '30000000',
        acquisition_type: 'built',
        life: true,
      },
    ]);

    // AT98: Upward revaluation goes to 3110 OCI reserve (not P&L)
    const onAccount = await P.post(c.token, '/accounting/management/revaluations', {
      kind: 'revaluation_up',
      assetAccountId: buildings,
      date: TODAY,
      amountKobo: '5000000',
      valuer: 'Knight Frank Nigeria',
      basis: 'Open market value appraisal',
    }).expect(422);
    expect(onAccount.body.code).toBe('ASSET_REQUIRED');
    await P.post(c.token, '/accounting/management/revaluations', {
      kind: 'revaluation_up',
      assetId: made[0].id,
      date: TODAY,
      amountKobo: '5000000',
      valuer: 'Knight Frank Nigeria',
      basis: 'Open market value appraisal',
    }).expect(201);
    expect(await accBalance(c, buildings)).toBe(35_000_000n);
    expect(await accBalance(c, revReserve)).toBe(-5_000_000n);

    // Impairment posts to 6503 / 1513
    await P.post(c.token, '/accounting/management/revaluations', {
      kind: 'impairment',
      assetId: made[0].id,
      date: TODAY,
      amountKobo: '2000000',
      valuer: 'Internal recoverable value review',
      basis: 'Storm roof damage assessment',
    }).expect(201);
    expect(await accBalance(c, impAccum)).toBe(-2_000_000n);
    await agrees(c);
  });
});
