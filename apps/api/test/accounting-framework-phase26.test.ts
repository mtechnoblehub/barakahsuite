import { describe, expect, it } from 'vitest';
import {
  accountId,
  agrees,
  balance,
  company,
  type Co,
  customer,
  decide,
  getInvoice,
  member,
  P,
  receive,
  sale,
  supplier,
  TODAY,
} from './framework-helpers.js';

// Phase 26: bank lines matched in parts, ageing by branch, currency and band, bad debts from the ageing, a receipt
// moved between invoices, and refundable security deposits.

const daysFrom = (n: number) =>
  new Date(Date.parse(TODAY) + n * 86_400_000).toISOString().slice(0, 10);
const errorCode = (r: { body: { error?: { code?: string }; code?: string } }) =>
  r.body.error?.code ?? r.body.code;
const mainBank = async (c: Co) =>
  (await P.get(c.token, '/accounting/bank-accounts').expect(200)).body.bankAccounts.find(
    (x: { isDefault: boolean }) => x.isDefault,
  ).id as string;
const reverse = (c: Co, entryId: string) =>
  P.post(c.token, `/accounting/journal-entries/${entryId}/reverse`, { reason: 'For the test' });

describe('matching a bank statement in parts', () => {
  async function setup(amounts: string[], statement: number[]) {
    const c = await company('Parts');
    const who = await customer(c);
    for (const a of amounts) await receive(c, who, a);
    const bank = await mainBank(c);
    await P.post(c.token, `/accounting/bank-accounts/${bank}/statements`, {
      rows: statement.map((a, n) => ({
        date: TODAY,
        description: `Deposit ${n + 1}`,
        amount: String(a),
      })),
    }).expect(201);
    const at = `/accounting/bank-accounts/${bank}`;
    const lines = async (status = '') =>
      (await P.get(c.token, `${at}/statement-lines${status && `?status=${status}`}`).expect(200))
        .body.lines as Array<{
        id: string;
        amount: string;
        open: string;
        parts: Array<{ amount: string }>;
        match: object | null;
      }>;
    const book = async () =>
      (await P.get(c.token, `${at}/ledger-lines`).expect(200)).body.lines as Array<{
        id: string;
        amount: string;
        partly: boolean;
      }>;
    const several = (s: string[], j: string[], partial?: boolean) =>
      P.post(c.token, `${at}/match-several`, {
        statementLineIds: s,
        journalLineIds: j,
        ...(partial === undefined ? {} : { partial }),
      });
    return { c, lines, book, several };
  }

  it('sets one deposit against several receipts, and undoes them together', async () => {
    const { c, lines, book, several } = await setup(['300000', '200000', '50000'], [500000]);
    const [s] = await lines();
    const j = await book();
    const id = (a: string) => j.find((x) => x.amount === a)!.id;
    expect(
      errorCode(await several([s!.id], [id('300000'), id('200000'), id('50000')]).expect(422)),
    ).toBe('AMOUNT_MISMATCH');
    await several([s!.id], [id('300000'), id('200000')]).expect(200);
    const [done] = await lines('matched');
    expect(done).toMatchObject({ open: '0' });
    expect(done!.parts).toHaveLength(2);
    expect((await book()).map((x) => x.amount)).toEqual(['50000']);
    await several([s!.id], [id('50000')]).expect(409);

    await P.post(c.token, `/accounting/statement-lines/${s!.id}/unmatch`).expect(200);
    expect(await lines('matched')).toHaveLength(0);
    expect(await book()).toHaveLength(3);
  });

  it('sets several statement lines against one receipt, and part of a line', async () => {
    const { lines, book, several } = await setup(['500000'], [300000, 150000]);
    const s = await lines();
    const [j] = await book();
    const ids = s.map((x) => x.id);
    await several(ids, [j!.id]).expect(422);
    await several(ids, [j!.id], true).expect(200);
    expect(await lines('unmatched')).toHaveLength(0);
    expect(await book()).toMatchObject([{ amount: '50000', partly: true }]);
  });

  it('leaves the rest of a larger statement line open, and will not record it whole', async () => {
    const { c, lines, book, several } = await setup(['200000'], [500000]);
    const [s] = await lines();
    const [j] = await book();
    await several([s!.id], [j!.id], true).expect(200);
    expect(await lines('unmatched')).toMatchObject([{ open: '300000' }]);
    const income = await accountId(c, `code = '4101'`);
    expect(
      errorCode(
        await P.post(c.token, `/accounting/statement-lines/${s!.id}/book`, {
          accountId: income,
        }).expect(409),
      ),
    ).toBe('PARTLY_MATCHED');
  });
});

describe('ageing and bad debts', () => {
  // a new business only has the current year, and early in January a late invoice belongs to the year before
  const yearOf = async (c: Co, day: string) => {
    const y = day.slice(0, 4);
    if (y === TODAY.slice(0, 4)) return;
    const r = await P.post(c.token, '/accounting/fiscal-years', {
      name: `Year ${y}`,
      startDate: `${y}-01-01`,
      endDate: `${y}-12-31`,
    });
    if (r.status !== 201) expect(r.status, JSON.stringify(r.body)).toBe(409);
  };
  async function late(c: Co, days: number, naira: string) {
    await yearOf(c, daysFrom(-days));
    const contactId = await customer(c);
    const d = await P.post(c.token, '/accounting/invoices', {
      contactId,
      issueDate: daysFrom(-days),
      dueDate: daysFrom(-days),
      lines: [{ description: 'Goods', quantity: '1', unitPrice: `${naira}00`, taxRateBp: 0 }],
    }).expect(201);
    return (await P.post(c.token, `/accounting/invoices/${d.body.id}/issue`).expect(200)).body;
  }
  const ageing = async (c: Co, q = '') =>
    (await P.get(c.token, `/accounting/reports/receivables-ageing${q}`).expect(200)).body;

  it('uses the bands, currency and branch asked for', async () => {
    const c = await company('Bands');
    await late(c, 20, '1000');
    const usual = await ageing(c);
    const own = await ageing(c, '?bands=10,15,45');
    expect(usual.totals.total).toBe('100000');
    expect(own.totals.total).toBe('100000');
    expect(own.bandLabels).not.toEqual(usual.bandLabels);
    expect((await ageing(c, '?currency=USD')).totals.total).toBe('0');
    expect((await ageing(c, '?currency=NGN')).totals.total).toBe('100000');
    const branches = await P.asBusiness(
      c.id,
      async (tx) => (await tx.query(`SELECT id FROM branches LIMIT 1`)).rows,
    );
    if (branches[0]) await ageing(c, `?branchId=${branches[0].id}`);
    await P.get(c.token, '/accounting/reports/receivables-ageing?bands=30,20,90').expect(422);
    await P.get(c.token, '/accounting/reports/payables-ageing?bands=10,20,30').expect(200);
  });

  it('works out what to set aside, and brings the allowance to it', async () => {
    const c = await company('Losses');
    await late(c, 5, '1000');
    await late(c, 100, '2000');
    const apply = () =>
      P.post(c.token, '/accounting/bad-debts/apply-estimate', {
        date: TODAY,
        reason: 'Year end review',
      });
    expect(errorCode(await apply().expect(409))).toBe('RATES_NOT_SET');
    const set = (rates: number[]) =>
      P.put(c.token, '/accounting/bad-debts/rates', { bands: [30, 60, 90], rates }).expect(200);
    const e = (await set([0, 100, 500, 1000, 5000])).body;
    expect(e).toMatchObject({ needed: '101000', held: '0', change: '101000' });
    const asked = (await apply().expect(201)).body;
    if (asked.status === 'requested') {
      expect(errorCode(await apply().expect(409))).toBe('ALREADY_WAITING');
      await decide(await member(c, 'accountant'), asked.id).expect(200);
    }
    expect(errorCode(await apply().expect(409))).toBe('NOTHING_TO_CHANGE');
    expect((await set([0, 0, 0, 0, 1000])).body).toMatchObject({
      needed: '20000',
      held: '101000',
      change: '-81000',
    });
    await agrees(c);
  });
});

describe('moving a receipt', () => {
  it('goes to another invoice, or back to credit, and can still be reversed', async () => {
    const c = await company('Moved');
    const who = await customer(c);
    const a = await sale(c, who, '3000');
    const b = await sale(c, who, '2000');
    const r = await receive(c, who, '300000', {
      allocations: [{ invoiceId: a.id, amount: '300000' }],
    });
    const move = (body: object) =>
      P.post(c.token, `/accounting/receipts/${r.id}/move`, {
        fromInvoiceId: a.id,
        reason: 'Put on the wrong invoice',
        ...body,
      });
    const clerk = await member(c, 'viewer');
    await P.post(clerk, `/accounting/receipts/${r.id}/move`, {}).expect(403);
    expect(errorCode(await move({ toInvoiceId: b.id, amount: '300001' }).expect(409))).toBe(
      'MORE_THAN_APPLIED',
    );
    expect(errorCode(await move({ toInvoiceId: b.id, amount: '250000' }).expect(409))).toBe(
      'OVER_ALLOCATION',
    );
    const moved = (await move({ toInvoiceId: b.id, amount: '200000' }).expect(200)).body;
    expect(moved.allocations).toHaveLength(2);
    expect((await getInvoice(c, a.id)).outstanding).toBe('200000');
    expect((await getInvoice(c, b.id)).outstanding).toBe('0');
    await agrees(c);

    const off = (await move({ amount: '100000' }).expect(200)).body;
    expect(off.allocations).toHaveLength(1);
    expect(await balance(c, 'CUSTOMER_ADVANCES')).toBe(-100_000n);
    await agrees(c);
    await P.post(c.token, `/accounting/receipts/${r.id}/apply`, {
      allocations: [{ invoiceId: a.id, amount: '50000' }],
    }).expect(200);
    expect(await balance(c, 'CUSTOMER_ADVANCES')).toBe(-50_000n);
    await agrees(c);

    await P.post(c.token, `/accounting/receipts/${r.id}/reverse`, {
      reason: 'The bank returned it',
    }).expect(200);
    expect(await balance(c, 'CUSTOMER_ADVANCES')).toBe(0n);
    expect(await balance(c, 'AR_CONTROL')).toBe(500_000n);
    await agrees(c);
  });
});

describe('security deposits', () => {
  const add = (c: Co, body: object) =>
    P.post(c.token, '/accounting/security-deposits', {
      date: TODAY,
      amount: '500000',
      method: 'bank_transfer',
      description: 'Shop rent',
      ...body,
    });
  const settle = (c: Co, id: string, body: object) =>
    P.post(c.token, `/accounting/security-deposits/${id}/settle`, {
      date: TODAY,
      note: 'Lease ended',
      ...body,
    });

  it('held for a customer: part kept, the rest returned, and each step undone in order', async () => {
    const c = await company('Held');
    const d = (await add(c, { direction: 'received', contactId: await customer(c) }).expect(201))
      .body;
    expect(await balance(c, 'SECURITY_DEPOSIT_RECEIVED')).toBe(-500_000n);
    const income = await accountId(c, `code = '4101'`);
    const cost = await accountId(c, `code = '6201'`);
    expect(
      errorCode(await settle(c, d.id, { kind: 'kept', amount: '1', accountId: cost }).expect(422)),
    ).toBe('INVALID_ACCOUNT');
    await settle(c, d.id, { kind: 'kept', amount: '100000', accountId: income }).expect(200);
    expect(
      errorCode(
        await settle(c, d.id, {
          kind: 'returned',
          amount: '400001',
          method: 'bank_transfer',
        }).expect(409),
      ),
    ).toBe('MORE_THAN_HELD');
    const end = (
      await settle(c, d.id, { kind: 'returned', amount: '400000', method: 'bank_transfer' }).expect(
        200,
      )
    ).body;
    expect(end.left).toBe('0');
    expect(await balance(c, 'SECURITY_DEPOSIT_RECEIVED')).toBe(0n);
    await agrees(c);

    await reverse(c, d.entryId).expect(409);
    for (const e of end.events) await reverse(c, e.entryId).expect(201);
    await reverse(c, d.entryId).expect(201);
    const list = (await P.get(c.token, '/accounting/security-deposits').expect(200)).body;
    expect(list.deposits[0]).toMatchObject({ status: 'reversed', left: '0' });
    expect(await balance(c, 'SECURITY_DEPOSIT_RECEIVED')).toBe(0n);
    await agrees(c);
  });

  it('paid to a supplier: money to come back, or a cost', async () => {
    const c = await company('Paid');
    const d = (await add(c, { direction: 'paid', contactId: await supplier(c) }).expect(201)).body;
    expect(await balance(c, 'SECURITY_DEPOSIT_PAID')).toBe(500_000n);
    const cost = await accountId(c, `code = '6201'`);
    await settle(c, d.id, { kind: 'kept', amount: '200000', accountId: cost }).expect(200);
    const list = (await P.get(c.token, '/accounting/security-deposits').expect(200)).body;
    expect(list.held).toEqual({ paid: '300000', received: '0' });
    await agrees(c);
  });
});
