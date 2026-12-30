import { describe, expect, it } from 'vitest';
import {
  agrees,
  balance,
  bill,
  company,
  customer,
  getInvoice,
  invoice,
  member,
  P,
  supplier,
  TODAY,
  YEAR,
} from './framework-helpers.js';

// The management accounting framework, phase 11: money in other currencies.
type Co = Awaited<ReturnType<typeof company>>;
const usd = (rate: string) => ({ currency: 'USD', exchangeRate: rate });
const line = (price: string) => ({
  description: 'Consulting',
  quantity: '1',
  unitPrice: price,
  taxRateBp: 0,
});
const dollarBank = async (c: Co, over: object = {}) =>
  (
    await P.post(c.token, '/accounting/bank-accounts', {
      name: 'Dollar account',
      currency: 'USD',
      ...over,
    }).expect(201)
  ).body;
const receipt = (c: Co, body: object) =>
  P.post(c.token, '/accounting/receipts', {
    receivedDate: TODAY,
    method: 'bank_transfer',
    ...body,
  });
const account = async (c: Co, id: string) =>
  (await P.get(c.token, `/accounting/bank-accounts/${id}`).expect(200)).body;
const cashFlow = async (c: Co) =>
  (await P.get(c.token, `/accounting/reports/cash-flow?from=${YEAR}-01-01&to=${TODAY}`).expect(200))
    .body;

describe('money in other currencies', () => {
  it('sells in dollars, is paid in parts, and records what the rate made', async () => {
    const c = await company('Exporter');
    const buyer = await customer(c);
    const bank = await dollarBank(c);
    const inv = await invoice(c, { contactId: buyer, ...usd('1500'), lines: [line('100000')] });
    expect(inv.totals.total).toBe('150000000');
    expect(inv.foreign).toEqual({
      currency: 'USD',
      rate: '1500',
      total: '100000',
      outstanding: '100000',
    });
    // naira would lose the rate of the day
    await receipt(c, {
      contactId: buyer,
      amount: '1000000',
      allocations: [{ invoiceId: inv.id, amount: '1000000' }],
    }).expect(422);
    // $400 at 1,600 clears ₦600,000 of the invoice and makes ₦40,000
    const r = (
      await receipt(c, {
        contactId: buyer,
        amount: '40000',
        bankAccountId: bank.id,
        ...usd('1600'),
      }).expect(201)
    ).body;
    expect(r.amount).toBe('60000000');
    expect(r.foreign).toEqual({
      currency: 'USD',
      amount: '40000',
      rate: '1600',
      difference: '4000000',
    });
    expect((await getInvoice(c, inv.id)).foreign.outstanding).toBe('60000');
    // the bank turns the rest into naira at 1,450: a loss of ₦30,000
    await receipt(c, { contactId: buyer, amount: '60000', ...usd('1450') }).expect(201);
    expect((await getInvoice(c, inv.id)).status).toBe('paid');
    expect(await balance(c, 'AR_CONTROL')).toBe(0n);
    expect(await balance(c, 'FX_GAIN')).toBe(-4000000n);
    expect(await balance(c, 'FX_LOSS')).toBe(3000000n);
    const now = await account(c, bank.id);
    expect([now.balance, now.ledgerBalance]).toEqual(['40000', '64000000']);
    await agrees(c);
  });

  it('buys in dollars and pays from the dollar account, keeping back tax', async () => {
    const c = await company('Importer');
    const maker = await supplier(c);
    const bank = await dollarBank(c, { openingBalance: '500000', openingRate: '1500' });
    const accounts = (await P.get(c.token, '/accounting/accounts').expect(200)).body.accounts;
    const cost =
      accounts.find((a: { type: string; code: string }) => a.code === '6101') ??
      accounts.find((a: { type: string }) => a.type === 'expense');
    const b = await bill(c, maker, { unitPrice: '100000', accountId: cost.id, ...{} });
    expect(b.foreign).toBeNull();
    const d = (
      await P.post(c.token, '/accounting/bills', {
        contactId: maker,
        billDate: TODAY,
        ...usd('1500'),
        lines: [{ ...line('100000'), accountId: cost.id }],
      }).expect(201)
    ).body;
    const checker = await member(c, 'accountant');
    if (d.workflowId) {
      await P.post(c.token, `/workflow/instances/${d.workflowId}/submit`, {});
      await P.post(checker, `/workflow/instances/${d.workflowId}/approve`, {});
    }
    const posted = (await P.get(c.token, `/accounting/bills/${d.id}`).expect(200)).body;
    if (posted.status === 'draft')
      await P.post(c.token, `/accounting/bills/${d.id}/post`).expect(200);
    const pay = (
      await P.post(c.token, '/accounting/supplier-payments', {
        contactId: maker,
        paymentDate: TODAY,
        method: 'bank_transfer',
        bankAccountId: bank.id,
        amount: '100000',
        whtAmount: '10000',
        ...usd('1600'),
        allocations: [{ billId: d.id, amount: '100000' }],
      }).expect(201)
    ).body;
    await P.post(c.token, `/workflow/instances/${pay.workflowId}/submit`, {}).expect(200);
    await P.post(checker, `/workflow/instances/${pay.workflowId}/approve`, {}).expect(200);
    const done = (await P.post(c.token, `/accounting/supplier-payments/${pay.id}/post`).expect(200))
      .body;
    // ₦1,600,000 paid for a bill of ₦1,500,000
    expect([done.amount, done.foreign.difference]).toEqual(['150000000', '-10000000']);
    expect(await balance(c, 'WHT_PAYABLE')).toBe(-16000000n);
    expect(await balance(c, 'FX_LOSS')).toBe(10000000n);
    expect((await account(c, bank.id)).balance).toBe('410000');
    await agrees(c);

    // the bank returns it: the dollars, the bill and the exchange loss are all as they were before
    await P.post(c.token, `/accounting/supplier-payments/${pay.id}/reverse`, {
      reason: 'Returned by the bank',
    }).expect(200);
    expect(await balance(c, 'FX_LOSS')).toBe(0n);
    expect((await account(c, bank.id)).balance).toBe('500000');
    const owed = (await P.get(c.token, `/accounting/bills/${d.id}`).expect(200)).body;
    expect(owed.foreign.outstanding).toBe('100000');
    await agrees(c);
  });

  it('brings open balances to the rate of the day, once, and gives it back when they are paid', async () => {
    const c = await company('Revalued');
    const buyer = await customer(c);
    const bank = await dollarBank(c, { openingBalance: '100000', openingRate: '1500' });
    const inv = await invoice(c, { contactId: buyer, ...usd('1500'), lines: [line('200000')] });
    const run = (rate: string) =>
      P.post(c.token, '/accounting/currencies/revaluations', {
        asOf: TODAY,
        rates: { USD: rate },
      });
    const first = (await run('1600').expect(201)).body;
    // ₦100 on each of $1,000 held and $2,000 owed
    expect(first.runs[0].difference).toBe('30000000');
    expect(await balance(c, 'FX_OPEN_BALANCES')).toBe(20000000n);
    const held = await account(c, bank.id);
    expect([held.balance, held.ledgerBalance]).toEqual(['100000', '160000000']);
    const cf = await cashFlow(c);
    expect(cf.reconciles).toBe(true);
    expect(cf.exchange).toBe('10000000');
    await agrees(c);
    await run('1700').expect(409);
    // undone and run again: not added on top
    await P.post(c.token, `/accounting/currencies/revaluations/${first.runs[0].id}/reverse`, {
      reason: 'Wrong rate',
    }).expect(200);
    expect(await balance(c, 'FX_OPEN_BALANCES')).toBe(0n);
    await receipt(c, {
      contactId: buyer,
      amount: '200000',
      bankAccountId: bank.id,
      allocations: [{ invoiceId: inv.id, amount: '200000' }],
      ...usd('1600'),
    }).expect(201);
    const second = (await run('1600').expect(201)).body;
    // the ₦200,000 on the invoice is realised now; only the money first held changes
    expect(second.runs[0].difference).toBe('10000000');
    expect(await balance(c, 'FX_OPEN_BALANCES')).toBe(0n);
    expect(await balance(c, 'FX_GAIN')).toBe(-30000000n);
    await agrees(c);
  });

  it('changes money between accounts at the rate the bank gave, and keeps its book in dollars', async () => {
    const c = await company('Changer');
    const bank = await dollarBank(c, { openingBalance: '100000', openingRate: '1500' });
    const { bankAccounts } = (await P.get(c.token, '/accounting/bank-accounts').expect(200)).body;
    const naira = bankAccounts.find((b: { isDefault: boolean }) => b.isDefault);
    const move = (over: object) =>
      P.post(c.token, '/accounting/transfers', {
        fromAccountId: bank.ledgerAccount.id,
        toAccountId: naira.ledgerAccount.id,
        amount: '50000',
        date: TODAY,
        ...over,
      });
    await move({}).expect(422); // what arrived is not known
    const t = (await move({ toAmount: '77500000' }).expect(201)).body;
    expect([t.from.amount, t.to.amount]).toEqual(['50000', '77500000']);
    expect((await account(c, bank.id)).balance).toBe('50000');
    const book = (
      await P.get(c.token, `/accounting/cash-and-bank/${bank.ledgerAccount.id}/book`).expect(200)
    ).body;
    expect(book.closingBalance).toBe('50000');
    // naira cannot go into it by mistake
    await receipt(c, {
      contactId: await customer(c),
      amount: '100000',
      bankAccountId: bank.id,
    }).expect(422);
    await agrees(c);
  });
});
