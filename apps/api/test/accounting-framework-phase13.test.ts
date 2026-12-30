import { describe, expect, it } from 'vitest';
import {
  accountId,
  agrees,
  bill,
  type Co,
  company,
  customer,
  member,
  P,
  receive,
  sale,
  supplier,
  TODAY,
  YEAR,
} from './framework-helpers.js';

// The management accounting framework, phase 13: statements for several companies together.
const G = '/accounting/group';
const RANGE = `from=${YEAR}-01-01&to=${TODAY}`;
type Rows = Array<{ key?: string; label: string; amounts?: string[] }>;
const combined = async (c: Co) =>
  (await P.get(c.token, `${G}/statements?${RANGE}`).expect(200)).body as {
    columns: string[];
    profitAndLoss: Rows;
    balanceSheet: Rows;
    balanced: boolean;
    differences: Array<{ amount: string }>;
    internalGoods: string;
  };
const row = (rows: Rows, key: string) => rows.find((r) => r.key === key)?.amounts;
const makeCode = async (c: Co) =>
  (await P.post(c.token, `${G}/code`).expect(201)).body.code as string;
const join = (parent: Co, code: string, ownershipBp = 10_000) =>
  P.post(parent.token, `${G}/companies`, { code, ownershipBp });
const link = (c: Co, contactId: string, companyId: string) =>
  P.put(c.token, `${G}/contacts`, { contactId, companyId }).expect(200);

describe('a group of companies', () => {
  it('adds companies together and takes out what they sold and owe each other', async () => {
    const [parent, child] = [await company('Parent'), await company('Child')];
    await join(parent, await makeCode(child), 8000).expect(201);
    // outside sales: 5,000 and 2,000
    await sale(parent, await customer(parent), '5000');
    await sale(child, await customer(child), '2000');
    // the parent sells the child a service for 1,000; the child has paid 400 of it
    const buyer = await customer(parent);
    await sale(parent, buyer, '1000');
    const seller = await supplier(child);
    const b = await bill(child, seller, {
      accountId: await accountId(child, `type='expense' AND subtype='operating'`),
      unitPrice: '100000',
    });
    const paid = await P.post(child.token, '/accounting/supplier-payments', {
      contactId: seller,
      paymentDate: TODAY,
      method: 'bank_transfer',
      amount: '40000',
      allocations: [{ billId: b.id, amount: '40000' }],
    }).expect(201);
    const flow = `/workflow/instances/${paid.body.workflowId}`;
    await P.post(child.token, `${flow}/submit`, {}).expect(200);
    await P.post(await member(child, 'accountant'), `${flow}/approve`, {}).expect(200);
    await P.post(child.token, `/accounting/supplier-payments/${paid.body.id}/post`).expect(200);
    await receive(parent, buyer, '40000');

    // until the two sides are linked, they look like outsiders to each other
    expect(row((await combined(parent)).profitAndLoss, 'netRevenue')).toEqual([
      '600000',
      '200000',
      '0',
      '800000',
    ]);
    await link(parent, buyer, child.id);
    // one side alone does not agree, and is shown rather than hidden
    expect((await combined(parent)).differences).toEqual([
      expect.objectContaining({ amount: '60000' }),
    ]);
    await link(child, seller, parent.id);

    const g = await combined(parent);
    expect(g.balanced).toBe(true);
    expect(g.differences).toEqual([]);
    expect(g.internalGoods).toBe('0');
    expect(row(g.profitAndLoss, 'netRevenue')).toEqual(['600000', '200000', '-100000', '700000']);
    expect(row(g.profitAndLoss, 'netProfit')).toEqual(['600000', '100000', '0', '700000']);
    // a fifth of the child's profit belongs to others
    expect(row(g.profitAndLoss, 'profitOutside')!.at(-1)).toBe('20000');
    expect(row(g.balanceSheet, 'equityOutside')!.at(-1)).toBe('20000');
    // 600 is no longer owed by anyone in the group, or to them
    expect(row(g.balanceSheet, 'assets')![2]).toBe('-60000');
    expect(row(g.balanceSheet, 'liabilities')![2]).toBe('-60000');
    // nothing was written in either company's books
    await agrees(parent);
    await agrees(child);
  });

  it('lets only the owner share, once, and either side stop it', async () => {
    const [parent, child] = [await company('Main'), await company('Second')];
    await P.post(await member(child, 'accountant'), `${G}/code`).expect(403);
    const code = await makeCode(child);
    await join(child, code).expect(422);
    await join(parent, `${code.slice(0, -4)}AAAA`).expect(404);
    await join(parent, code, 1999).expect(422);
    await join(parent, code).expect(201);
    await join(await company('Third'), code).expect(404);
    await join(parent, await makeCode(child)).expect(409);

    const seen = (await P.get(child.token, G).expect(200)).body;
    expect(seen.parent.name).toMatch(/^Main/);
    // the child is told who reads its figures, and sees none of theirs
    await P.get(child.token, `${G}/statements?${RANGE}`).expect(409);
    await P.post(child.token, `${G}/companies/${seen.parent.linkId}/end`).expect(200);
    await P.get(parent.token, `${G}/statements?${RANGE}`).expect(409);
  });

  it('takes out amounts by hand only when balanced and approved by someone else', async () => {
    const [parent, child] = [await company('Holding'), await company('Shop')];
    await join(parent, await makeCode(child)).expect(201);
    await sale(child, await customer(child), '1000');
    const [mine, theirs] = [
      await accountId(parent, `type='income' AND subtype='revenue'`),
      await accountId(child, `subtype='cogs'`),
    ];
    const ask = (credit: string) =>
      P.post(parent.token, `${G}/eliminations`, {
        date: TODAY,
        reason: 'Profit still in stock',
        lines: [
          { companyId: child.id, accountId: theirs, debit: '3000', credit: '0' },
          { companyId: parent.id, accountId: mine, debit: '0', credit },
        ],
      });
    await ask('2999').expect(422);
    const e = (await ask('3000').expect(201)).body;
    const other = await member(parent, 'accountant');
    const decide = (t: string) =>
      P.post(t, `${G}/eliminations/${e.id}/decide`, { decision: 'approved' });
    expect(row((await combined(parent)).profitAndLoss, 'costOfSales')!.at(-1)).toBe('0');
    await decide(parent.token).expect(403);
    await decide(other).expect(200);
    const g = await combined(parent);
    expect(row(g.profitAndLoss, 'costOfSales')!.at(-1)).toBe('3000');
    expect(g.balanced).toBe(true);
    await P.post(other, `${G}/eliminations/${e.id}/reverse`, { reason: 'Sold since' }).expect(200);
    expect(row((await combined(parent)).profitAndLoss, 'costOfSales')!.at(-1)).toBe('0');
    await agrees(child);
  });
});
