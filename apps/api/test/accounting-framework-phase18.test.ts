import { describe, expect, it } from 'vitest';
import {
  accBalance,
  accountId,
  agrees,
  bill,
  company,
  P,
  postJournal,
  sale,
  TODAY,
} from './framework-helpers.js';

// Accounting module v2.0, phase 18: Group Cash Flow & Equity-Method Associates (AT72-AT73),
// Cash-in-Transit clearing (TX041-TX042), and legally-permitted AR/AP set-off (TX028).

describe('group cash flow, associates & treasury controls (phase 18)', () => {
  it('AT72-AT73: produces Group Cash Flow and equity-method associate profit share', async () => {
    const parent = await company('P18-Parent');
    const sub = await company('P18-Sub80');
    const assoc = await company('P18-Assoc30');

    // Join 80% subsidiary and 30% associate
    const subCode = (await P.post(sub.token, '/accounting/group/code', {}).expect(201)).body.code;
    await P.post(parent.token, '/accounting/group/companies', {
      code: subCode,
      ownershipBp: 8000,
    }).expect(201);

    const assocCode = (await P.post(assoc.token, '/accounting/group/code', {}).expect(201)).body
      .code;
    await P.post(parent.token, '/accounting/group/companies', {
      code: assocCode,
      ownershipBp: 3000,
    }).expect(201);

    // Record cash sales in subsidiary (₦100,000) and associate (₦100,000)
    for (const c of [sub, assoc]) {
      const bank = await accountId(c, `code = '1103'`);
      const sales = await accountId(c, `code = '4101'`);
      await postJournal(c, {
        date: TODAY,
        memo: 'Cash sale',
        type: 'J03',
        lines: [
          { accountId: bank, debit: '10000000' },
          { accountId: sales, credit: '10000000' },
        ],
      });
    }

    const st = (
      await P.get(parent.token, '/accounting/group/statements?statement=cash-flow').expect(200)
    ).body;

    // Group Cash Flow includes Parent + 80% Sub (not Associate!)
    const closingRow = st.cashFlow.find((r: { key?: string }) => r.key === 'closingCash');
    expect(closingRow).toBeTruthy();
    expect(closingRow.amounts.at(-1)).toBe('10000000');

    // Associate appears with 30% share of profit = ₦30,000 (3,000,000 kobo)
    expect(st.associates).toHaveLength(1);
    expect(st.associates[0].ownershipBp).toBe(3000);
    expect(st.associates[0].shareOfProfitKobo).toBe('3000000');
  });

  it('TX041-TX042: clears bank transfer through 1107 Cash in transit without inflating revenue', async () => {
    const c = await company('P18-Transit');
    const transit = await accountId(c, `code = '1107'`);
    const capital = await accountId(c, `code = '3101'`);

    const bankA = (
      await P.post(c.token, '/accounting/bank-accounts', {
        name: 'GTBank Main',
        bankName: 'GTBank',
        accountNumber: '0123456789',
      }).expect(201)
    ).body;
    const bankB = (
      await P.post(c.token, '/accounting/bank-accounts', {
        name: 'Jaiz Reserve',
        bankName: 'Jaiz Bank',
        accountNumber: '9876543210',
      }).expect(201)
    ).body;

    const bankALedger = await P.asBusiness(
      c.id,
      async (tx) =>
        (await tx.query(`SELECT ledger_account_id FROM bank_accounts WHERE id = $1`, [bankA.id]))
          .rows[0].ledger_account_id as string,
    );
    const bankBLedger = await P.asBusiness(
      c.id,
      async (tx) =>
        (await tx.query(`SELECT ledger_account_id FROM bank_accounts WHERE id = $1`, [bankB.id]))
          .rows[0].ledger_account_id as string,
    );

    // Seed Bank A with ₦100,000
    await postJournal(c, {
      date: TODAY,
      memo: 'Owner capital',
      type: 'J26',
      lines: [
        { accountId: bankALedger, debit: '10000000' },
        { accountId: capital, credit: '10000000' },
      ],
    });

    // TX041: Dispatch ₦40,000
    const tr = (
      await P.post(c.token, '/accounting/treasury/transit-transfers', {
        sourceBankId: bankA.id,
        destinationBankId: bankB.id,
        date: TODAY,
        amountKobo: '4000000',
        reference: 'TRF-001',
      }).expect(201)
    ).body;
    expect(await accBalance(c, transit)).toBe(4_000_000n);
    expect(await accBalance(c, bankALedger)).toBe(6_000_000n);
    expect(await accBalance(c, bankBLedger)).toBe(0n);

    // TX042: Receive in Bank B -> transit clears to zero
    await P.post(c.token, `/accounting/treasury/transit-transfers/${tr.id}/receive`, {
      date: TODAY,
    }).expect(200);
    expect(await accBalance(c, transit)).toBe(0n);
    expect(await accBalance(c, bankBLedger)).toBe(4_000_000n);
    await agrees(c);
  });

  it('TX028: enforces mutual balance limit and written agreement on AR/AP offset', async () => {
    const c = await company('P18-Offset');
    const ar = await accountId(c, `code = '1201'`);
    const ap = await accountId(c, `code = '2101'`);
    const exp = await accountId(c, `code = '6205'`);

    // Create a dual customer + supplier contact
    const party = (
      await P.post(c.token, '/accounting/contacts', {
        name: 'Kano Dual Trading Ltd',
        isCustomer: true,
        isSupplier: true,
      }).expect(201)
    ).body;

    // Issue ₦100,000 sales invoice and ₦60,000 supplier bill
    await sale(c, party.id, '100000');
    await bill(c, party.id, { unitPrice: '6000000', accountId: exp });

    // Offset exceeding mutual balance (₦70,000 > ₦60,000 AP) is refused
    const tooMuch = await P.post(c.token, '/accounting/treasury/ar-ap-offsets', {
      contactId: party.id,
      date: TODAY,
      amountKobo: '7000000',
      agreementRef: 'SETOFF-2026-01',
    }).expect(409);
    expect(tooMuch.body.code).toBe('EXCEEDS_MUTUAL_BALANCE');

    // Valid ₦60,000 set-off clears AP to 0 and reduces AR to ₦40,000
    await P.post(c.token, '/accounting/treasury/ar-ap-offsets', {
      contactId: party.id,
      date: TODAY,
      amountKobo: '6000000',
      agreementRef: 'SETOFF-2026-01',
    }).expect(201);

    expect(await accBalance(c, ap)).toBe(0n);
    expect(await accBalance(c, ar)).toBe(4_000_000n);
    await agrees(c);
  });
});
