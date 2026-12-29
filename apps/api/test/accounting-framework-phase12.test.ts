import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { PostingEngine } from '../src/core/ledger/posting.engine.js';
import {
  agrees,
  balance,
  type Co,
  company,
  customer,
  getInvoice,
  member as staff,
  P,
  TODAY,
} from './framework-helpers.js';

// The management accounting framework, phase 12: cooperative members and their money.
const C = '/accounting/cooperative';
const join = async (c: Co, contactId?: string) =>
  (
    await P.post(c.token, `${C}/members`, {
      contactId: contactId ?? (await customer(c)),
      joinedOn: TODAY,
    }).expect(201)
  ).body.id as string;
const pay = (c: Co, memberId: string, kind: string, amount: string, over: object = {}) =>
  P.post(c.token, `${C}/payments`, {
    memberId,
    kind,
    amount,
    date: TODAY,
    method: 'cash',
    ...over,
  });
const rules = (c: Co, sharesRefundable: boolean) =>
  P.put(c.token, `${C}/settings`, { sharesRefundable, sharePrice: '10000' });
const coop = async (c: Co) => (await P.get(c.token, C).expect(200)).body;
const code = (r: { body: { error?: { code: string }; code?: string } }) =>
  r.body.error?.code ?? r.body.code;

describe('cooperative members', () => {
  it('keeps members’ money out of sales and gives back only what is held', async () => {
    const c = await company('Coop');
    const m = await join(c);
    expect(code(await pay(c, m, 'shares', '20000').expect(409))).toBe('NO_SHARE_RULES');
    await rules(c, false).expect(200);
    await pay(c, m, 'fee', '5000').expect(201);
    expect(code(await pay(c, m, 'shares', '15000').expect(422))).toBe('PART_SHARE');
    await pay(c, m, 'shares', '20000').expect(201);
    await pay(c, m, 'contribution', '30000').expect(201);
    await pay(c, m, 'savings', '100000').expect(201);
    await pay(c, m, 'welfare', '4000').expect(201);

    expect(await balance(c, 'SALES_REVENUE')).toBe(0n);
    expect(await balance(c, 'COOP_FEES')).toBe(-5000n);
    expect(await balance(c, 'COOP_SHARES')).toBe(-20000n);
    expect(await balance(c, 'COOP_REFUNDABLE')).toBe(-30000n);
    expect(await balance(c, 'COOP_SAVINGS')).toBe(-100000n);
    await agrees(c);

    // a goal is a note: it moves no money, but what is set aside cannot be withdrawn
    const goals = await P.post(c.token, `${C}/members/${m}/goals`, {
      name: 'School fees',
      target: '80000',
      setAside: '60000',
      byDate: null,
    }).expect(201);
    expect(await balance(c, 'COOP_SAVINGS')).toBe(-100000n);
    expect(code(await pay(c, m, 'savings_out', '50000').expect(409))).toBe('SET_ASIDE');
    await P.put(c.token, `${C}/goals/${goals.body.goals[0].id}`, { isOpen: false }).expect(200);
    expect(code(await pay(c, m, 'savings_out', '100001').expect(409))).toBe('MORE_THAN_HELD');
    const out = (await pay(c, m, 'savings_out', '100000').expect(201)).body;
    await pay(c, m, 'welfare_benefit', '4001').expect(409);
    await agrees(c);

    // the savings cannot be un-paid while they are already withdrawn
    const paidIn = (await coop(c)).recent.find((x: { kind: string }) => x.kind === 'savings');
    const reverse = (id: string) =>
      P.post(c.token, `${C}/payments/${id}/reverse`, { reason: 'Mistake' });
    await reverse(paidIn.id).expect(409);
    await reverse(out.id).expect(200);
    await reverse(paidIn.id).expect(200);

    const leave = () => P.post(c.token, `${C}/members/${m}/leave`, { leftOn: TODAY });
    expect(code(await leave().expect(409))).toBe('MONEY_HELD');
    await pay(c, m, 'shares_back', '20000').expect(201);
    await pay(c, m, 'contribution_back', '30000').expect(201);
    await leave().expect(200);
    await pay(c, m, 'savings', '1000').expect(409);
    await agrees(c);
  });

  it('treats shares given back on request as a debt, and will not change that later', async () => {
    const c = await company('Refundable');
    await rules(c, true).expect(200);
    const m = await join(c);
    await pay(c, m, 'shares', '10000').expect(201);
    expect(await balance(c, 'COOP_REFUNDABLE')).toBe(-10000n);
    expect(await balance(c, 'COOP_SHARES')).toBe(0n);
    expect(code(await rules(c, false).expect(409))).toBe('SHARES_RECORDED');
    await agrees(c);
  });

  it('collects an Ajo in turns, shows arrears, and pays out only what came in', async () => {
    const c = await company('Ajo');
    const [a, b] = [await join(c), await join(c)];
    const start = new Date(`${TODAY}T00:00:00Z`);
    start.setUTCDate(start.getUTCDate() - 8);
    const g = (
      await P.post(c.token, `${C}/groups`, {
        name: 'Market women',
        amount: '50000',
        every: 'week',
        startsOn: start.toISOString().slice(0, 10),
        memberIds: [a, b],
      }).expect(201)
    ).body;
    expect(g.pot).toBe('100000');
    // both rounds have fallen due and nobody has paid
    expect(g.arrears.map((x: { amount: string }) => x.amount)).toEqual(['100000', '100000']);
    const turn = { groupId: g.id, round: 1 };
    await pay(c, a, 'ajo', '50000', turn).expect(201);
    await pay(c, a, 'ajo', '1', turn).expect(409);
    expect(code(await pay(c, b, 'ajo_payout', '50000', turn).expect(409))).toBe('NOT_THEIR_TURN');
    await pay(c, a, 'ajo_payout', '100000', turn).expect(409);
    await pay(c, b, 'ajo', '50000', turn).expect(201);
    await pay(c, a, 'ajo_payout', '100000', turn).expect(201);
    expect(await balance(c, 'COOP_AJO')).toBe(0n);
    expect((await coop(c)).groups[0].arrears.map((x: { amount: string }) => x.amount)).toEqual([
      '50000',
      '50000',
    ]);
    expect(
      code(await P.post(c.token, `${C}/members/${a}/leave`, { leftOn: TODAY }).expect(409)),
    ).toBe('AJO_RUNNING');
    await agrees(c);
  });

  it('shares out only surplus already earned, after a second person agrees', async () => {
    const c = await company('Surplus');
    const other = await staff(c, 'accountant');
    await rules(c, false).expect(200);
    const [a, b] = [await join(c), await join(c)];
    await pay(c, a, 'shares', '30000').expect(201);
    await pay(c, b, 'shares', '10000').expect(201);
    const ask = (total: string) =>
      P.post(c.token, `${C}/distributions`, { asOf: TODAY, basis: 'shares', total });
    expect(code(await ask('1000').expect(409))).toBe('NOT_ENOUGH_SURPLUS');
    // profit an earlier year closed with
    await P.asBusiness(c.id, (tx) =>
      P.app.get(PostingEngine).post(tx, c.id, {
        entryDate: TODAY,
        sourceType: 'test_profit',
        sourceId: randomUUID(),
        currency: 'NGN',
        memo: 'Brought forward',
        journalType: 'J02',
        lines: [
          { accountKey: 'CASH', debit: 100000n },
          { accountKey: 'RETAINED_EARNINGS', credit: 100000n },
        ],
      }),
    );
    const d = (await ask('40001').expect(201)).body;
    const decide = (token: string) =>
      P.post(token, `${C}/distributions/${d.id}/decide`, { decision: 'approved' });
    await decide(c.token).expect(403);
    await decide(other).expect(200);
    expect(await balance(c, 'COOP_SURPLUS_DUE')).toBe(-40001n);
    expect(await balance(c, 'RETAINED_EARNINGS')).toBe(-59999n);
    const now = (await coop(c)).members as Array<{ id: string; balances: { surplus: string } }>;
    expect(now.find((x) => x.id === a)!.balances.surplus).toBe('30000');
    expect(now.find((x) => x.id === b)!.balances.surplus).toBe('10001');
    const p = (await pay(c, b, 'surplus_paid', '10001').expect(201)).body;
    const undo = () =>
      P.post(other, `${C}/distributions/${d.id}/reverse`, { reason: 'Wrong amount' });
    await undo().expect(409);
    await P.post(other, `${C}/payments/${p.id}/reverse`, { reason: 'Wrong member' }).expect(200);
    await undo().expect(200);
    await agrees(c);
  });

  it('orders together and drafts an invoice for each member', async () => {
    const c = await company('Group buying');
    const [a, b] = [await join(c), await join(c)];
    const o = (
      await P.post(c.token, `${C}/orders`, {
        title: 'Rice, 50kg bag',
        unitPrice: '7500000',
        closesOn: TODAY,
      }).expect(201)
    ).body;
    const invoiceAll = () => P.post(c.token, `${C}/orders/${o.id}/invoice`);
    await invoiceAll().expect(409);
    await P.put(c.token, `${C}/orders/${o.id}/lines`, {
      lines: [
        { memberId: a, quantity: '2' },
        { memberId: b, quantity: '0.5' },
      ],
    }).expect(200);
    const done = (await invoiceAll().expect(200)).body;
    expect([done.status, done.quantity, done.value]).toEqual(['invoiced', '2.5', '18750000']);
    const inv = await getInvoice(
      c,
      done.lines.find((l: { memberId: string }) => l.memberId === a).invoiceId,
    );
    expect([inv.status, inv.totals.total]).toEqual(['draft', '15000000']);
    await invoiceAll().expect(409);
  });

  it('records savings the books already hold without posting them again', async () => {
    const c = await company('Moved over');
    const m = await join(c);
    const p = await pay(c, m, 'savings', '70000', { alreadyInBooks: true }).expect(201);
    expect(p.body.entryId).toBeNull();
    expect(await balance(c, 'COOP_SAVINGS')).toBe(0n);
    const stranger = await company('Next door');
    await P.get(stranger.token, `${C}/members/${m}`).expect(404);
  });
});
