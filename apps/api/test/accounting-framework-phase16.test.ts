import { describe, expect, it } from 'vitest';
import {
  accBalance,
  accountId,
  agrees,
  company,
  P,
  postJournal,
  TODAY,
  YEAR,
} from './framework-helpers.js';

// Accounting module v2.0, phase 16: automated schedules & provisions (AT55-AT58, TX051-TX058, TX068-TX072, TX080-TX081).

describe('accounting schedules & provisions (phase 16)', () => {
  it('AT55: prepaid annual rent 120,000 recognised one month of 10,000 without duplicating cost', async () => {
    const c = await company('AT55-Prepaid');
    const bank = await accountId(c, `code = '1103'`);
    const capital = await accountId(c, `code = '3101'`);
    const prepaidRent = await accountId(c, `code = '1401'`);
    const rentExp = await accountId(c, `code = '6201'`);

    // Inject capital so bank has funds
    await postJournal(c, {
      date: TODAY,
      memo: 'Owner capital',
      type: 'J26',
      lines: [
        { accountId: bank, debit: '50000000' },
        { accountId: capital, credit: '50000000' },
      ],
    });

    // Create 12-month prepayment schedule for ₦120,000 (12,000,000 kobo) with initial bank payment
    const sched = (
      await P.post(c.token, '/accounting/schedules', {
        kind: 'prepayment',
        title: 'Annual office rent',
        balanceAccountId: prepaidRent,
        recognitionAccountId: rentExp,
        totalKobo: '12000000',
        startDate: TODAY,
        periods: 12,
        postInitial: true,
      }).expect(201)
    ).body;

    expect(sched.lines).toHaveLength(12);
    expect(await accBalance(c, prepaidRent)).toBe(12_000_000n);
    expect(await accBalance(c, rentExp)).toBe(0n);

    // Post period 1 (₦10,000)
    await P.post(
      c.token,
      `/accounting/schedules/${sched.id}/lines/${sched.lines[0].id}/post`,
      {},
    ).expect(200);

    // Double posting the same period is refused
    const dup = await P.post(
      c.token,
      `/accounting/schedules/${sched.id}/lines/${sched.lines[0].id}/post`,
      {},
    ).expect(409);
    expect(dup.body.code).toBe('LINE_ALREADY_POSTED');

    expect(await accBalance(c, prepaidRent)).toBe(11_000_000n);
    expect(await accBalance(c, rentExp)).toBe(1_000_000n);
    await agrees(c);
  });

  it('AT56: cash subscription advance 240,000 recognises two of twelve months (40,000)', async () => {
    const c = await company('AT56-DeferredRev');
    const deferredRev = await accountId(c, `code = '2109'`);
    const subRev = await accountId(c, `code = '4107'`);

    const sched = (
      await P.post(c.token, '/accounting/schedules', {
        kind: 'deferred_revenue',
        title: 'Annual SaaS subscription',
        balanceAccountId: deferredRev,
        recognitionAccountId: subRev,
        totalKobo: '24000000',
        startDate: `${YEAR}-01-01`,
        periods: 12,
        postInitial: true,
        initialDate: TODAY,
      }).expect(201)
    ).body;

    // Post 2 periods (₦20,000 each = ₦40,000)
    await P.post(
      c.token,
      `/accounting/schedules/${sched.id}/lines/${sched.lines[0].id}/post`,
      {},
    ).expect(200);
    await P.post(
      c.token,
      `/accounting/schedules/${sched.id}/lines/${sched.lines[1].id}/post`,
      {},
    ).expect(200);

    expect(await accBalance(c, deferredRev)).toBe(-20_000_000n); // credit balance ₦200,000
    expect(await accBalance(c, subRev)).toBe(-4_000_000n); // credit revenue ₦40,000
    await agrees(c);
  });

  it('AT57 & TX080-TX081: accrued expense and deferred grant release reconcile', async () => {
    const c = await company('AT57-AccrualGrant');
    const accruedExp = await accountId(c, `code = '2103'`);
    const electricity = await accountId(c, `code = '6202'`);
    const deferredGrant = await accountId(c, `code = '2611'`);
    const grantIncome = await accountId(c, `code = '4301'`);

    const accSched = (
      await P.post(c.token, '/accounting/schedules', {
        kind: 'accrued_expense',
        title: 'Monthly electricity accrual',
        balanceAccountId: accruedExp,
        recognitionAccountId: electricity,
        totalKobo: '3000000',
        startDate: TODAY,
        periods: 1,
      }).expect(201)
    ).body;

    const grantSched = (
      await P.post(c.token, '/accounting/schedules', {
        kind: 'deferred_grant',
        title: 'SME digitalisation grant',
        balanceAccountId: deferredGrant,
        recognitionAccountId: grantIncome,
        totalKobo: '10000000',
        startDate: TODAY,
        periods: 2,
        postInitial: true,
      }).expect(201)
    ).body;

    // Run due postings up to TODAY (should post period 1 of both schedules!)
    const ran = (
      await P.post(c.token, '/accounting/schedules/run-due', { upTo: TODAY }).expect(200)
    ).body;
    expect(ran.count).toBe(2);
    expect(accSched.id).toBeTruthy();
    expect(grantSched.id).toBeTruthy();

    expect(await accBalance(c, electricity)).toBe(3_000_000n);
    expect(await accBalance(c, accruedExp)).toBe(-3_000_000n);
    expect(await accBalance(c, deferredGrant)).toBe(-5_000_000n);
    expect(await accBalance(c, grantIncome)).toBe(-5_000_000n);
    await agrees(c);
  });

  it('AT58: warranty provision estimate revised, utilised and unused balance released', async () => {
    const c = await company('AT58-Provision');
    const bank = await accountId(c, `code = '1103'`);
    const capital = await accountId(c, `code = '3101'`);
    const warrantyProv = await accountId(c, `code = '2610'`);
    const warrantyExp = await accountId(c, `code = '6610'`);

    await postJournal(c, {
      date: TODAY,
      memo: 'Owner capital',
      type: 'J26',
      lines: [
        { accountId: bank, debit: '50000000' },
        { accountId: capital, credit: '50000000' },
      ],
    });

    // Recognise ₦50,000 warranty provision
    const prov = (
      await P.post(c.token, '/accounting/provisions', {
        kind: 'warranty',
        title: '2026 electronics warranty',
        provisionAccountId: warrantyProv,
        expenseAccountId: warrantyExp,
        amountKobo: '5000000',
        date: TODAY,
      }).expect(201)
    ).body;
    expect(await accBalance(c, warrantyProv)).toBe(-5_000_000n);
    expect(await accBalance(c, warrantyExp)).toBe(5_000_000n);

    // Increase estimate by ₦10,000 -> carrying ₦60,000
    await P.post(c.token, `/accounting/provisions/${prov.id}/movements`, {
      kind: 'increase',
      date: TODAY,
      amountKobo: '1000000',
      description: 'Revised defect rate estimate',
    }).expect(201);
    expect(await accBalance(c, warrantyProv)).toBe(-6_000_000n);

    // Utilise ₦40,000 to pay warranty claim -> carrying ₦20,000
    await P.post(c.token, `/accounting/provisions/${prov.id}/movements`, {
      kind: 'utilise',
      date: TODAY,
      amountKobo: '4000000',
      description: 'Paid customer replacement claims',
    }).expect(201);
    expect(await accBalance(c, warrantyProv)).toBe(-2_000_000n);
    expect(await accBalance(c, warrantyExp)).toBe(6_000_000n); // expense not duplicated on utilisation!

    // Over-release refused
    const tooMuch = await P.post(c.token, `/accounting/provisions/${prov.id}/movements`, {
      kind: 'release',
      date: TODAY,
      amountKobo: '2500000',
      description: 'Excess release',
    }).expect(409);
    expect(tooMuch.body.code).toBe('EXCEEDS_PROVISION_BALANCE');

    // Release unused ₦20,000 -> carrying 0, net expense ₦40,000
    const rel = (
      await P.post(c.token, `/accounting/provisions/${prov.id}/movements`, {
        kind: 'release',
        date: TODAY,
        amountKobo: '2000000',
        description: 'Warranty window expired',
      }).expect(201)
    ).body;
    expect(rel.carryingKobo).toBe('0');
    expect(rel.status).toBe('released');
    expect(await accBalance(c, warrantyProv)).toBe(0n);
    expect(await accBalance(c, warrantyExp)).toBe(4_000_000n);
    await agrees(c);
  });
});
