import { describe, expect, it } from 'vitest';
import {
  accBalance,
  accountId,
  company,
  customer,
  P,
  postJournal,
  sale,
  TODAY,
} from './framework-helpers.js';

describe('Wave 2 core accounting screens API', () => {
  it('Unidentified Receipts (2604): records TX013 suspense inflow and TX014 reclassifies to Customer AR + invoice without duplicate bank entry', async () => {
    const c = await company('W2-Unidentified');
    const cust = await customer(c);
    const inv = await sale(c, cust, '50000');

    // TX013: Record unidentified ₦50,000 receipt -> DR Bank / CR 2604
    const rec = (
      await P.post(c.token, '/accounting/treasury/unidentified-receipts', {
        date: TODAY,
        amountKobo: '5000000',
        reference: 'NIP-UNKNOWN-991',
        description: 'Unlabelled bank transfer from GTB',
      }).expect(201)
    ).body;

    const id2604 = await accountId(c, `code = '2604'`);
    const idBank = await accountId(c, `code = '1103'`);
    expect(await accBalance(c, id2604)).toBe(-5000000n);
    const bankBefore = await accBalance(c, idBank);

    // List shows 1 open item
    const list1 = (await P.get(c.token, '/accounting/treasury/unidentified-receipts').expect(200))
      .body;
    expect(list1.openTotalKobo).toBe('5000000');
    expect(list1.receipts).toHaveLength(1);

    // TX014: Reclassify to customer AR & allocate to invoice -> DR 2604 / CR 1201, bank unchanged!
    await P.post(c.token, `/accounting/treasury/unidentified-receipts/${rec.id}/reclassify`, {
      date: TODAY,
      targetType: 'customer_ar',
      contactId: cust,
      invoiceId: inv.id,
      note: 'Customer sent transfer receipt proving ownership',
    }).expect(200);

    expect(await accBalance(c, id2604)).toBe(0n);
    expect(await accBalance(c, idBank)).toBe(bankBefore);

    // Invoice is now paid (0 outstanding)
    const invAfter = (await P.get(c.token, `/accounting/invoices/${inv.id}`).expect(200)).body;
    expect(invAfter.outstanding).toBe('0');
    expect(invAfter.status).toBe('paid');
  });

  it('GL Health detects abnormal balance & open suspense; Accounting Dashboard & GRNI return valid summaries; Vouchers supports petty_cash category', async () => {
    const c = await company('W2-Health');
    const idBank = await accountId(c, `code = '1103'`);
    const id2604 = await accountId(c, `code = '2604'`);

    // Create an abnormal credit balance on Cash/Bank (debit-normal) + open suspense on 2604
    await postJournal(c, {
      date: TODAY,
      memo: 'Force bank overdraft test',
      type: 'J01',
      lines: [
        { accountId: id2604, debit: '100000' },
        { accountId: idBank, credit: '100000' },
      ],
    });

    const health = (await P.get(c.token, '/accounting/reports/gl-health').expect(200)).body;
    expect(health.abnormalBalances.some((a: { code: string }) => a.code === '1103')).toBe(true);
    expect(health.suspenseAccounts.some((a: { code: string }) => a.code === '2604')).toBe(true);

    const dash = (await P.get(c.token, '/accounting/reports/accounting-dashboard').expect(200))
      .body;
    expect(dash.entity.name).toContain('W2-Health');
    expect(dash.controls).toHaveProperty('openExceptions');
    expect(dash.controls).toHaveProperty('unidentifiedReceiptsCount');

    const grni = (await P.get(c.token, '/accounting/reports/grni').expect(200)).body;
    expect(grni.agrees).toBe(true);

    const vouchers = (await P.get(c.token, '/accounting/vouchers?category=petty_cash').expect(200))
      .body;
    expect(vouchers.categories).toHaveProperty('petty_cash');
  });
});
