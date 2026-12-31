import { describe, expect, it } from 'vitest';
import {
  balances,
  type Co,
  company,
  invoice,
  member,
  P,
  TODAY,
  trial,
  YEAR,
} from './framework-helpers.js';

// Money between the business and its owners, and tax the authority pays back.
const bodyOf = async (r: ReturnType<typeof P.get>, status: number) => (await r.expect(status)).body;
const own = (token: string, body: object) =>
  P.post(token, '/accounting/owner-money', { date: TODAY, method: 'bank_transfer', ...body });
const dividend = (token: string, amount: string, date = TODAY) =>
  P.post(token, '/accounting/owner-money', { kind: 'dividend', date, amount });
const overview = (c: Co) => bodyOf(P.get(c.token, '/accounting/owner-money'), 200);
const sell = (c: Co, kobo: string, taxRateBp = 0) =>
  invoice(c, { lines: [{ description: 'Goods', quantity: '1', unitPrice: kobo, taxRateBp }] });
const report = (c: Co, name: string) =>
  bodyOf(P.get(c.token, `/accounting/reports/${name}?from=${YEAR}-01-01&to=${YEAR}-12-31`), 200);

describe('money between the business and its owners', () => {
  it('money put in and taken out changes equity, and never profit', async () => {
    const c = await company('Owner');
    await own(c.token, { kind: 'money_in', amount: '50000000', person: 'Aisha' }).expect(201);
    const out = (await own(c.token, { kind: 'money_out', amount: '10000000' }).expect(201)).body;
    let n = await balances(c);
    expect([n.OWNER_CAPITAL, n.OWNER_DRAWINGS, n.BANK_DEFAULT]).toEqual([
      '-50000000',
      '10000000',
      '40000000',
    ]);
    const v = await overview(c);
    expect([v.capital, v.drawings, v.distributable]).toEqual(['50000000', '10000000', '0']);
    expect(v.entries).toHaveLength(2);
    expect((await report(c, 'profit-and-loss')).netProfit ?? '0').toBe('0');

    await P.post(c.token, `/accounting/owner-money/${out.id}/reverse`, {
      reason: 'Entered twice',
    }).expect(200);
    n = await balances(c);
    expect([n.OWNER_DRAWINGS, n.BANK_DEFAULT]).toEqual(['0', '50000000']);
    const again = await P.post(c.token, `/accounting/owner-money/${out.id}/reverse`, {
      reason: 'Entered twice',
    });
    expect(again.body.code).toBe('ALREADY_REVERSED');
    expect(await trial(c)).toBe('0');
  });

  it('puts share capital in the account chosen, and refuses one that is not capital', async () => {
    const c = await company('Shares');
    const { capitalAccounts } = await overview(c);
    const shares = capitalAccounts.find((a: { name: string }) => a.name.startsWith('3102'));
    await own(c.token, { kind: 'money_in', amount: '100000', accountId: shares.id }).expect(201);
    expect((await balances(c)).OWNER_CAPITAL).toBe('0');
    expect((await overview(c)).capital).toBe('100000');
    const bank = await P.asBusiness(
      c.id,
      async (tx) =>
        (await tx.query(`SELECT account_id FROM account_mappings WHERE key='BANK_DEFAULT'`)).rows[0]
          .account_id as string,
    );
    const bad = await own(c.token, { kind: 'money_in', amount: '100000', accountId: bank });
    expect(bad.body.code).toBe('ACCOUNT_NOT_FOUND');
  });

  it('a dividend comes out of profit only, and is paid in parts with tax kept back', async () => {
    const c = await company('Dividend');
    expect((await dividend(c.token, '1')).body.code).toBe('NOT_ENOUGH_PROFIT');
    await sell(c, '1000000');
    expect((await dividend(c.token, '1000001')).body.code).toBe('NOT_ENOUGH_PROFIT');
    // the profit was not there yet on an earlier date
    expect((await dividend(c.token, '1000', `${Number(YEAR) - 1}-12-31`)).body.code).toBe(
      'NOT_ENOUGH_PROFIT',
    );
    const d = (await dividend(c.token, '600000').expect(201)).body;
    // the same profit cannot be shared twice
    expect((await dividend(c.token, '400001')).body.code).toBe('NOT_ENOUGH_PROFIT');

    const pay = (amount: string, wht = '0') =>
      own(c.token, { kind: 'dividend_payment', dividendId: d.id, amount, wht });
    expect((await pay('600001')).body.code).toBe('MORE_THAN_OWED');
    expect((await pay('1000', '1000')).body.code).toBe('INVALID_WITHHOLDING');
    const p = (await pay('400000', '40000').expect(201)).body;
    const n = await balances(c);
    expect([n.DIVIDEND_PAYABLE, n.WHT_PAYABLE, n.BANK_DEFAULT]).toEqual([
      '-200000',
      '-40000',
      '-360000',
    ]);
    const v = await overview(c);
    expect([v.dividendsOwed, v.distributable]).toEqual(['200000', '400000']);
    expect(v.entries.find((e: { id: string }) => e.id === d.id).owed).toBe('200000');
    const taxes = await bodyOf(P.get(c.token, '/accounting/tax-compliance/registers'), 200);
    expect(taxes.whtPayable.totalKobo).toBe('40000');

    const undo = (id: string) =>
      P.post(c.token, `/accounting/owner-money/${id}/reverse`, { reason: 'Mistake' });
    expect((await undo(d.id)).body.code).toBe('DIVIDEND_PAID');
    await undo(p.id).expect(200);
    await undo(d.id).expect(200);
    expect((await overview(c)).distributable).toBe('1000000');
    expect(await trial(c)).toBe('0');
  });

  it('the cash flow statement shows owners and dividends under financing', async () => {
    const c = await company('Cash');
    await sell(c, '1000000');
    await own(c.token, { kind: 'money_in', amount: '500000' }).expect(201);
    const d = (await dividend(c.token, '100000').expect(201)).body;
    await own(c.token, {
      kind: 'dividend_payment',
      dividendId: d.id,
      amount: '100000',
      wht: '10000',
    }).expect(201);
    const r = await report(c, 'cash-flow');
    // 500,000 in, less the 90,000 that left the bank
    expect(JSON.stringify(r)).toContain('410000');
    const eq = await report(c, 'changes-in-equity');
    expect(eq.agrees).toBe(true);
  });

  it('money leaving waits for a second person when there is one', async () => {
    const c = await company('Two people');
    await own(c.token, { kind: 'money_in', amount: '500000' }).expect(201);
    const other = await member(c, 'owner');
    const asked = (await own(c.token, { kind: 'money_out', amount: '200000' }).expect(201)).body;
    expect(asked.approval).toBe('requested');
    expect((await balances(c)).BANK_DEFAULT).toBe('500000');
    const decide = (token: string) =>
      P.post(token, `/accounting/posting-requests/${asked.requestId}/decide`, {
        decision: 'approved',
      });
    expect((await decide(c.token)).body.code).toBe('SAME_PERSON');
    await decide(other).expect(200);
    expect((await balances(c)).BANK_DEFAULT).toBe('300000');
  });

  it('the Free plan reset clears it with the rest of the books', async () => {
    const c = await company('Reset');
    await own(c.token, { kind: 'money_in', amount: '500000' }).expect(201);
    await own(c.token, { kind: 'money_out', amount: '100000' }).expect(201);
    await P.asBusiness(c.id, async (tx) => {
      await tx.query(
        `UPDATE subscriptions SET plan_version_id = (SELECT pv.id FROM plan_versions pv JOIN plans p ON p.id = pv.plan_id WHERE p.tier = 'free' LIMIT 1)`,
      );
      await tx.query(`SELECT reset_free_tier_tenant_data($1)`, [c.id]);
    });
    const v = await overview(c);
    expect([v.entries, v.capital, v.drawings]).toEqual([[], '0', '0']);
  });

  it('someone who may not approve journals cannot record it, and another business cannot see it', async () => {
    const c = await company('Private');
    const e = (await own(c.token, { kind: 'money_in', amount: '1000' }).expect(201)).body;
    const staff = await member(c, 'staff');
    await own(staff, { kind: 'money_in', amount: '1000' }).expect(403);
    const o = await company('Other');
    expect((await overview(o)).entries).toEqual([]);
    await P.post(o.token, `/accounting/owner-money/${e.id}/reverse`, { reason: 'Mine' }).expect(
      404,
    );
  });
});

describe('tax the authority pays back', () => {
  it('uses up the credit it came from, and leaves the VAT report and profit alone', async () => {
    const c = await company('Refund');
    const s = (
      await P.post(c.token, '/accounting/contacts', {
        name: 'Supplier',
        isSupplier: true,
        isCustomer: false,
      }).expect(201)
    ).body.id as string;
    const cost = await P.asBusiness(
      c.id,
      async (tx) =>
        (
          await tx.query(
            `SELECT id FROM accounts WHERE type='expense' AND subtype='operating' LIMIT 1`,
          )
        ).rows[0].id as string,
    );
    const b = (
      await P.post(c.token, '/accounting/bills', {
        contactId: s,
        billDate: TODAY,
        lines: [
          {
            description: 'Fuel',
            quantity: '1',
            unitPrice: '40000',
            taxRateBp: 750,
            accountId: cost,
          },
        ],
      }).expect(201)
    ).body;
    await P.post(c.token, `/accounting/bills/${b.id}/post`, {}).expect(200);

    const refund = (amount: string, source = 'VAT_INPUT') =>
      P.post(c.token, '/accounting/tax-refunds', {
        source,
        amount,
        date: TODAY,
        method: 'bank_transfer',
      });
    const before = await report(c, 'vat-summary');
    const o = await bodyOf(P.get(c.token, '/accounting/tax-payments'), 200);
    expect(o.refundable).toEqual([
      { key: 'VAT_INPUT', label: 'VAT you paid suppliers', available: '3000' },
    ]);
    expect((await refund('3001')).body.code).toBe('MORE_THAN_REFUNDABLE');
    expect((await refund('1', 'WHT_RECEIVABLE')).body.code).toBe('MORE_THAN_REFUNDABLE');
    const r = (await refund('3000').expect(201)).body;
    let n = await balances(c);
    expect([n.VAT_INPUT, n.BANK_DEFAULT]).toEqual(['0', '3000']);
    expect((await report(c, 'vat-summary')).inputVat).toBe(before.inputVat);
    const reg = await bodyOf(P.get(c.token, '/accounting/tax-compliance/registers'), 200);
    expect(reg.vatReceived.totalKobo).toBe('3000');

    await P.post(c.token, `/accounting/tax-refunds/${r.id}/reverse`, { reason: 'Bounced' }).expect(
      200,
    );
    n = await balances(c);
    expect([n.VAT_INPUT, n.BANK_DEFAULT]).toEqual(['3000', '0']);
    expect(await trial(c)).toBe('0');
  });
});
