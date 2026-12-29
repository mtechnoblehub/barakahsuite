import { describe, expect, it } from 'vitest';
import {
  agrees,
  balance,
  company,
  customer,
  invoice,
  member,
  P,
  receive,
  supplier,
  TODAY,
  YEAR,
} from './framework-helpers.js';

// The management accounting framework, phase 10: sales commission and marketplace sales.
type Co = Awaited<ReturnType<typeof company>>;
const START = `${YEAR}-01-01`;
const me = async (c: Co) =>
  (await P.get(c.token, '/accounting/sales-people').expect(200)).body.people[0].id as string;
const line = (naira: string, over: object = {}) => ({
  description: 'Goods',
  quantity: '1',
  unitPrice: `${naira}00`,
  taxRateBp: 0,
  ...over,
});
const rate = (c: Co, body: object) =>
  P.post(c.token, '/accounting/commission/rates', {
    rateBp: 500,
    basis: 'invoiced',
    startsOn: START,
    ...body,
  });
const run = (c: Co, upTo = TODAY) => P.post(c.token, '/accounting/commission/runs', { upTo });
const approve = (token: string, id: string) =>
  P.post(token, `/accounting/commission/runs/${id}/decide`, { decision: 'approved' });
const view = async (c: Co) => (await P.get(c.token, '/accounting/commission').expect(200)).body;

describe('sales commission', () => {
  it('is worked out, agreed by someone else, and paid', async () => {
    const c = await company('Commission');
    const other = await member(c, 'accountant');
    const person = await me(c);
    await rate(c, {}).expect(201);
    // VAT is not the seller's sale: 5% of 100,000, not of 107,500
    await invoice(c, { salesPersonId: person, lines: [line('100000', { taxRateBp: 750 })] });
    await invoice(c, { lines: [line('70000')] }); // nobody sold it
    expect((await view(c)).waiting).toBe('500000');
    const r = (await run(c).expect(201)).body;
    expect(r.total).toBe('500000');
    expect(await balance(c, 'COMMISSION_PAYABLE')).toBe(0n);
    await run(c).expect(409); // one at a time
    await approve(c.token, r.id).expect(403);
    await approve(other, r.id).expect(200);
    expect(await balance(c, 'SALES_COMMISSION')).toBe(500000n);
    expect(await balance(c, 'COMMISSION_PAYABLE')).toBe(-500000n);
    await run(c).expect(409); // nothing new

    const pay = (amount: string) =>
      P.post(c.token, '/accounting/commission/payments', {
        userId: person,
        date: TODAY,
        amount,
        method: 'bank_transfer',
      });
    await pay('500001').expect(409);
    const p = (await pay('300000').expect(201)).body;
    expect((await view(c)).balances[0].due).toBe('200000');
    // it cannot be taken back once someone was paid from it
    await P.post(other, `/accounting/commission/runs/${r.id}/reverse`, {
      reason: 'Wrong rate',
    }).expect(409);
    await agrees(c);
    await P.post(other, `/accounting/commission/payments/${p.id}/reverse`, {
      reason: 'Paid twice',
    }).expect(200);
    await P.post(other, `/accounting/commission/runs/${r.id}/reverse`, {
      reason: 'Wrong rate',
    }).expect(200);
    expect(await balance(c, 'COMMISSION_PAYABLE')).toBe(0n);
    expect((await view(c)).waiting).toBe('500000');
    await agrees(c);
  });

  it('takes commission back when the sale is credited', async () => {
    const c = await company('Clawback');
    const other = await member(c, 'accountant');
    const inv = await (async () => {
      await rate(c, { rateBp: 1000 }).expect(201);
      return invoice(c, { salesPersonId: await me(c), lines: [line('10000')] });
    })();
    await approve(other, (await run(c).expect(201)).body.id).expect(200);
    const cn = await P.post(c.token, '/accounting/credit-notes', {
      invoiceId: inv.id,
      issueDate: TODAY,
      reason: 'Part returned',
      lines: [line('4000')],
    }).expect(201);
    await P.post(c.token, `/accounting/credit-notes/${cn.body.id}/issue`).expect(200);
    const back = (await run(c).expect(201)).body;
    expect(back.total).toBe('-40000');
    await approve(other, back.id).expect(200);
    expect(await balance(c, 'SALES_COMMISSION')).toBe(60000n);
    await agrees(c);
  });

  it('can wait until the customer pays, and pays an outside agent less tax', async () => {
    const c = await company('Agents');
    const other = await member(c, 'accountant');
    const agent = await supplier(c);
    const who = await customer(c);
    await rate(c, { agentId: agent, basis: 'collected', rateBp: 1000 }).expect(201);
    await P.put(c.token, `/accounting/commission/agents/${agent}/customers`, {
      customerIds: [who],
    }).expect(200);
    const inv = await invoice(c, { contactId: who, lines: [line('10000', { taxRateBp: 750 })] });
    expect((await view(c)).waiting).toBe('0');
    // half of 10,750 is paid, so half of the 10,000 sale has earned
    const r1 = await receive(c, who, '537500', {
      allocations: [{ invoiceId: inv.id, amount: '537500' }],
    });
    const r = (await run(c).expect(201)).body;
    expect(r.total).toBe('50000');
    await approve(other, r.id).expect(200);
    expect(await balance(c, 'AGENT_COMMISSION')).toBe(50000n);
    await P.post(c.token, '/accounting/commission/payments', {
      agentId: agent,
      date: TODAY,
      amount: '50000',
      wht: '2500',
      method: 'bank_transfer',
    }).expect(201);
    expect(await balance(c, 'WHT_PAYABLE')).toBe(-2500n);
    expect(await balance(c, 'COMMISSION_PAYABLE')).toBe(0n);
    // the payment bounces, so the commission is owed back
    await P.post(other, `/accounting/receipts/${r1.id}/reverse`, { reason: 'Bounced' }).expect(200);
    expect((await view(c)).waiting).toBe('-50000');
    await agrees(c);
  });

  it('uses a person’s own rate before the one for everyone, and never changes the past', async () => {
    const c = await company('Rates');
    const other = await member(c, 'accountant');
    const person = await me(c);
    await rate(c, {}).expect(201);
    await rate(c, { userId: person, rateBp: 800 }).expect(201);
    await rate(c, { userId: person, rateBp: 900 }).expect(409);
    await invoice(c, { salesPersonId: person, lines: [line('1000')] });
    const r = (await run(c).expect(201)).body;
    expect(r.total).toBe('8000');
    await approve(other, r.id).expect(200);
    await rate(c, { rateBp: 100, startsOn: TODAY }).expect(422);
    await P.post(await member(c, 'staff'), '/accounting/commission/rates', {}).expect(403);
  });
});

const place = async (c: Co, name = 'Jumia') =>
  (await P.post(c.token, '/accounting/marketplaces', { name }).expect(201)).body.marketplaces.find(
    (m: { name: string }) => m.name === name,
  ).id as string;
const places = async (c: Co) => (await P.get(c.token, '/accounting/marketplaces').expect(200)).body;
const order = (c: Co, body: object) =>
  P.post(c.token, '/accounting/marketplaces/orders', { date: TODAY, ...body });

describe('marketplace sales', () => {
  it('counts our own goods as sales in full, and what the marketplace keeps as a cost', async () => {
    const c = await company('Marketplace');
    const other = await member(c, 'accountant');
    const m = await place(c);
    const o = (
      await order(c, {
        role: 'principal',
        marketplaceId: m,
        orderRef: 'J-1',
        lines: [line('10000')],
      }).expect(201)
    ).body;
    expect(o.gross).toBe('1000000');
    expect(await balance(c, 'MARKETPLACE_SETTLEMENT')).toBe(1000000n);
    expect(await balance(c, 'SALES_REVENUE')).toBe(-1000000n);
    expect(await balance(c, 'AR_CONTROL')).toBe(0n);
    // the same order again, however it is typed
    await order(c, {
      role: 'principal',
      marketplaceId: m,
      orderRef: 'j-1',
      lines: [line('10000')],
    }).expect(409);
    await agrees(c);

    const w = (await places(c)).waiting;
    const pay = (received: string, over: object = {}) =>
      P.post(c.token, '/accounting/marketplaces/payouts', {
        marketplaceId: m,
        movementIds: w.map((x: { id: string }) => x.id),
        date: TODAY,
        received,
        ...over,
      });
    await pay('1000001').expect(422);
    await pay('850000', { delivery: '160000' }).expect(422);
    const p = (await pay('850000', { delivery: '50000' }).expect(201)).body;
    expect(p.commission).toBe('100000');
    expect(await balance(c, 'MARKETPLACE_FEES')).toBe(100000n);
    expect(await balance(c, 'MARKETPLACE_DELIVERY')).toBe(50000n);
    expect(await balance(c, 'MARKETPLACE_SETTLEMENT')).toBe(0n);
    await pay('850000').expect(409);
    await agrees(c);

    // returned after it was paid out: it comes off the next payout
    await P.post(other, `/accounting/marketplaces/orders/${o.id}/return`, {
      date: TODAY,
      reason: 'Broken',
      restock: false,
    }).expect(200);
    expect(await balance(c, 'MARKETPLACE_SETTLEMENT')).toBe(-1000000n);
    await P.post(other, `/accounting/marketplaces/orders/${o.id}/return`, {
      date: TODAY,
      reason: 'Broken',
      restock: false,
    }).expect(409);
    await agrees(c);
    await P.post(other, `/accounting/marketplaces/payouts/${p.id}/reverse`, {
      reason: 'Wrong bank',
    }).expect(200);
    expect(await balance(c, 'MARKETPLACE_SETTLEMENT')).toBe(0n);
    await agrees(c);
  });

  it('counts only the commission when the goods belong to someone else', async () => {
    const c = await company('Agent seller');
    const other = await member(c, 'accountant');
    const m = await place(c, 'Konga');
    const owner = await supplier(c);
    const o = (
      await order(c, {
        role: 'agent',
        marketplaceId: m,
        orderRef: 'K-1',
        ownerId: owner,
        description: 'Shoes',
        gross: '1000000',
        commission: '100000',
        commissionVat: '7500',
      }).expect(201)
    ).body;
    expect(await balance(c, 'SALES_REVENUE')).toBe(0n);
    expect(await balance(c, 'COMMISSION_INCOME')).toBe(-100000n);
    expect(await balance(c, 'VAT_OUTPUT')).toBe(-7500n);
    expect(await balance(c, 'AGENT_SALES_OWED')).toBe(-892500n);
    const pay = (amount: string) =>
      P.post(c.token, '/accounting/marketplaces/owner-payments', {
        ownerId: owner,
        date: TODAY,
        amount,
        method: 'bank_transfer',
      });
    await pay('892501').expect(409);
    const p = (await pay('892500').expect(201)).body;
    await agrees(c);
    await P.post(other, `/accounting/marketplaces/owner-payments/${p.id}/reverse`, {
      reason: 'Wrong account',
    }).expect(200);
    await P.post(other, `/accounting/marketplaces/orders/${o.id}/return`, {
      date: TODAY,
      reason: 'Wrong size',
      restock: false,
    }).expect(200);
    for (const k of [
      'COMMISSION_INCOME',
      'VAT_OUTPUT',
      'AGENT_SALES_OWED',
      'MARKETPLACE_SETTLEMENT',
    ])
      expect(await balance(c, k)).toBe(0n);
    await agrees(c);
  });

  it('catches one sale recorded at the till and from the marketplace', async () => {
    const c = await company('Twice');
    const m = await place(c);
    await P.post(c.token, '/accounting/quick-sales', {
      lines: [line('2500')],
      method: 'cash',
    }).expect(201);
    const same = { role: 'principal', marketplaceId: m, orderRef: 'J-9', lines: [line('2500')] };
    const no = await order(c, same).expect(409);
    expect(no.body.error?.code ?? no.body.code).toBe('POSSIBLE_DUPLICATE');
    expect(await balance(c, 'SALES_REVENUE')).toBe(-250000n);
    await order(c, { ...same, notDuplicate: true }).expect(201);
    expect(await balance(c, 'SALES_REVENUE')).toBe(-500000n);
    await agrees(c);
  });

  it('leaves its receipts and refunds to the marketplace', async () => {
    const c = await company('Guarded');
    const m = await place(c);
    const o = (
      await order(c, {
        role: 'principal',
        marketplaceId: m,
        orderRef: 'J-1',
        lines: [line('100')],
      }).expect(201)
    ).body;
    const receipt = await P.asBusiness(
      c.id,
      async (tx) =>
        (await tx.query(`SELECT receipt_id FROM marketplace_orders WHERE id=$1`, [o.id])).rows[0]
          .receipt_id,
    );
    await P.post(await member(c, 'accountant'), `/accounting/receipts/${receipt}/reverse`, {
      reason: 'Mistake',
    }).expect(409);
  });
});
