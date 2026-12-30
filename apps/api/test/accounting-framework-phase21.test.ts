import { describe, expect, it } from 'vitest';
import {
  accBalance,
  accountId,
  agrees,
  company,
  customer,
  P,
  postJournal,
  receive,
  sale,
  TODAY,
} from './framework-helpers.js';

// Accounting module v2.0, phase 21: remaining v2.0 regression scenarios (AT41, AT48, AT66, AT70, AT94, AT99).

describe('accounting module v2.0 regression suite (phase 21)', () => {
  it('AT41: one customer receipt allocates across multiple invoices with excess held as advance', async () => {
    const c = await company('AT41-MultiAlloc');
    const cust = await customer(c);
    const sales = await accountId(c, `code = '4101'`);
    const ar = await accountId(c, `code = '1201'`);
    const advances = await accountId(c, `code = '2108'`);
    const bank = await accountId(c, `code = '1103'`);

    const invA = (await sale(c, cust, '200000')).id as string;
    const invB = (await sale(c, cust, '80000')).id as string;

    // One ₦300,000 receipt: ₦200k to A, ₦80k to B, remaining ₦20k unapplied advance
    await receive(c, cust, '30000000', {
      allocations: [
        { invoiceId: invA, amount: '20000000' },
        { invoiceId: invB, amount: '8000000' },
      ],
    });

    expect(await accBalance(c, bank)).toBe(30_000_000n);
    expect(await accBalance(c, ar)).toBe(0n);
    expect(await accBalance(c, advances)).toBe(-2_000_000n);
    expect(await accBalance(c, sales)).toBe(-28_000_000n); // no extra revenue on collection
    await agrees(c);
  });

  it('AT48 & AT66: security deposit is not revenue, and non-cash owner contribution has zero cash flow', async () => {
    const c = await company('AT48-AT66');
    const bank = await accountId(c, `code = '1103'`);
    const depositLiab = await accountId(c, `code = '2602'`);
    const equipment = await accountId(c, `code = '1505'`);
    const capital = await accountId(c, `code = '3101'`);
    const sales = await accountId(c, `code = '4101'`);

    // AT48: Receive ₦50,000 refundable security deposit
    await postJournal(c, {
      date: TODAY,
      memo: 'Customer security deposit received',
      type: 'J09',
      lines: [
        { accountId: bank, debit: '5000000' },
        { accountId: depositLiab, credit: '5000000' },
      ],
    });
    expect(await accBalance(c, sales)).toBe(0n);
    expect(await accBalance(c, depositLiab)).toBe(-5_000_000n);

    // AT66: Non-cash owner asset contribution (J51) -> asset & capital up, bank untouched!
    await postJournal(c, {
      date: TODAY,
      memo: 'Owner contributed delivery van (non-cash)',
      type: 'J51',
      lines: [
        { accountId: equipment, debit: '15000000' },
        { accountId: capital, credit: '15000000' },
      ],
    });
    expect(await accBalance(c, equipment)).toBe(15_000_000n);
    expect(await accBalance(c, capital)).toBe(-15_000_000n);
    expect(await accBalance(c, bank)).toBe(5_000_000n); // zero cash flow from non-cash asset!
    await agrees(c);
  });

  it('AT70: distinguishes off-ledger non-adjusting subsequent event (M07) from adjusting J52 journal', async () => {
    const c = await company('AT70-Subsequent');
    const exp = await accountId(c, `code = '6704'`);
    const prov = await accountId(c, `code = '2608'`);

    // Non-adjusting post-reporting event recorded in M07 memorandum register (zero GL impact)
    const memo = (
      await P.post(c.token, '/accounting/memorandum', {
        registerCode: 'M07',
        title: 'Post-year-end warehouse expansion contract signed',
        recordDate: TODAY,
        currency: 'NGN',
        amountMinor: '25000000',
      }).expect(201)
    ).body;
    expect(memo.registerCode).toBe('M07');
    expect(await accBalance(c, prov)).toBe(0n);

    // Adjusting subsequent event (e.g. court settlement confirming year-end obligation) posted with J52
    await postJournal(c, {
      date: TODAY,
      memo: 'Adjusting post-reporting litigation settlement',
      type: 'J52',
      lines: [
        { accountId: exp, debit: '4000000' },
        { accountId: prov, credit: '4000000' },
      ],
    });
    expect(await accBalance(c, prov)).toBe(-4_000_000n);
    await agrees(c);
  });

  it('AT94: direct and indirect cash flow statements reconcile to identical closing cash', async () => {
    const c = await company('AT94-CashFlow');
    const bank = await accountId(c, `code = '1103'`);
    const capital = await accountId(c, `code = '3101'`);
    const sales = await accountId(c, `code = '4101'`);
    const rent = await accountId(c, `code = '6201'`);

    for (const [dr, cr, amt, type, memo] of [
      [bank, capital, '100000000', 'J26', 'Owner capital'],
      [bank, sales, '25000000', 'J03', 'Cash sales'],
      [rent, bank, '10000000', 'J10', 'Office rent'],
    ] as const) {
      await postJournal(c, {
        date: TODAY,
        memo,
        type,
        lines: [
          { accountId: dr, debit: amt },
          { accountId: cr, credit: amt },
        ],
      });
    }

    const direct = (
      await P.get(
        c.token,
        `/accounting/reports/cash-flow?method=direct&from=${TODAY}&to=${TODAY}`,
      ).expect(200)
    ).body;
    const indirect = (
      await P.get(
        c.token,
        `/accounting/reports/cash-flow?method=indirect&from=${TODAY}&to=${TODAY}`,
      ).expect(200)
    ).body;

    const closeDirect = direct.rows.find((r: { key?: string }) => r.key === 'closingCash')
      ?.amounts?.[0];
    const closeIndirect = indirect.rows.find((r: { key?: string }) => r.key === 'closingCash')
      ?.amounts?.[0];
    expect(closeDirect).toBe('115000000');
    expect(closeIndirect).toBe(closeDirect);
    await agrees(c);
  });

  it('AT99: conditional grant received and refunded when conditions fail recognises zero income', async () => {
    const c = await company('AT99-GrantRefund');
    const bank = await accountId(c, `code = '1103'`);
    const deferredGrant = await accountId(c, `code = '2611'`);
    const grantIncome = await accountId(c, `code = '4301'`);

    // Receive conditional grant into 2611 Deferred grant liability
    const sched = (
      await P.post(c.token, '/accounting/schedules', {
        kind: 'deferred_grant',
        title: 'Conditional export grant',
        balanceAccountId: deferredGrant,
        recognitionAccountId: grantIncome,
        totalKobo: '20000000',
        startDate: TODAY,
        periods: 4,
        postInitial: true,
      }).expect(201)
    ).body;
    expect(sched.id).toBeTruthy();
    expect(await accBalance(c, deferredGrant)).toBe(-20_000_000n);
    expect(await accBalance(c, grantIncome)).toBe(0n);

    // Conditions not met: refund full ₦200,000 from 2611 back to bank (TX082)
    await postJournal(c, {
      date: TODAY,
      memo: 'Conditional grant clawback refund',
      type: 'J49',
      lines: [
        { accountId: deferredGrant, debit: '20000000' },
        { accountId: bank, credit: '20000000' },
      ],
    });

    expect(await accBalance(c, deferredGrant)).toBe(0n);
    expect(await accBalance(c, grantIncome)).toBe(0n);
    expect(await accBalance(c, bank)).toBe(0n);
    await agrees(c);
  });
});
