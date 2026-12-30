import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../src/app.module.js';
import { lagosDate } from '../src/accounting/sales.service.js';
import { EmailSender, MemoryEmailSender } from '../src/auth/email-sender.js';
import { DbService } from '../src/db/db.service.js';
import { testEnv } from './helpers.js';

const mail = new MemoryEmailSender();
let app: INestApplication;
let http: ReturnType<typeof request>;
let db: DbService;
let n = 0;
const PASSWORD = 'Harmattan-wind-2026';
const TODAY = lagosDate(new Date());

beforeAll(async () => {
  Object.assign(process.env, testEnv());
  const mod = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(EmailSender)
    .useValue(mail)
    .compile();
  app = mod.createNestApplication();
  await app.init();
  http = request(app.getHttpServer());
  db = app.get(DbService);
});
afterAll(async () => {
  await app.close();
});

/** An owner with a head office and a Kano branch, each with a warehouse, and rice in both. */
async function shop() {
  const email = `brs${Date.now()}${++n}@example.ng`;
  const r = await http
    .post('/auth/register')
    .send({
      state: 'Lagos',
      lga: 'Ikeja',
      businessName: 'Two Branches',
      ownerName: 'Owner One',
      email,
      phone: '+234 803 000 0000',
      planKey: 'enterprise-basic',
      password: PASSWORD,
    })
    .expect(201);
  await http
    .post('/auth/verify-email')
    .send({ token: mail.last('verify_email', email)!.token })
    .expect(204);
  const token = (await http.post('/auth/login').send({ email, password: PASSWORD }).expect(200))
    .body.accessToken as string;
  const tenantId = r.body.tenantId as string;
  const call = (method: 'get' | 'post' | 'patch', path: string, body?: object, branch?: string) => {
    const q = http[method](path).set({
      authorization: `Bearer ${token}`,
      ...(branch ? { 'x-branch-id': branch } : {}),
    });
    return body ? q.send(body) : q;
  };
  const main = (await call('get', '/org/branches').expect(200)).body.branches[0].id as string;
  const kano = (await call('post', '/org/branches', { code: 'KANO', name: 'Kano' }).expect(201))
    .body.id as string;
  const lagosStore = (await call('get', '/inventory/warehouses').expect(200)).body.warehouses[0]
    .id as string;
  const second = (
    await call('post', '/inventory/warehouses', {
      code: 'STORE2',
      name: 'Second store',
      branchId: main,
    }).expect(201)
  ).body.id as string;
  const kanoStore = (
    await call('post', '/inventory/warehouses', {
      code: 'KANO-1',
      name: 'Kano store',
      branchId: kano,
    }).expect(201)
  ).body.id as string;
  const item = (
    await call('post', '/accounting/items', {
      name: 'Bag of rice',
      unitPrice: '5000000',
      costPrice: '3000000',
      trackStock: true,
    }).expect(201)
  ).body.id as string;
  const capital = (
    await db.forTenant(tenantId, (tx) =>
      tx.query(`SELECT account_id AS id FROM account_mappings WHERE key='OWNER_CAPITAL'`),
    )
  ).rows[0].id as string;
  const opening = (warehouseId: string, quantity: string) =>
    call('post', '/inventory/stock-entries', {
      kind: 'opening',
      entryDate: TODAY,
      warehouseId,
      contraAccountId: capital,
      lines: [{ itemId: item, quantity, unitCost: '3000000' }],
    }).expect(201);
  const customer = (
    await call('post', '/accounting/contacts', {
      name: 'Musa Stores',
      isCustomer: true,
      isSupplier: true,
    }).expect(201)
  ).body.id as string;
  const held = async (warehouseId: string) =>
    Number(
      (
        await db.forTenant(tenantId, (tx) =>
          tx.query(
            `SELECT quantity_milli AS q FROM stock_balances WHERE item_id=$1 AND warehouse_id=$2`,
            [item, warehouseId],
          ),
        )
      ).rows[0]?.q ?? 0,
    ) / 1000;
  const lines = (quantity: string) => [
    { description: 'Bag of rice', itemId: item, quantity, unitPrice: '5000000' },
  ];
  return {
    tenantId,
    call,
    main,
    kano,
    lagosStore,
    second,
    kanoStore,
    item,
    opening,
    customer,
    held,
    lines,
    capital,
  };
}
const code = (r: { body: { error?: { code?: string }; code?: string } }) =>
  r.body.error?.code ?? r.body.code;

describe('choosing the warehouse of a sale', () => {
  it('takes an invoice from the warehouse chosen, and puts returns and cancelled goods back there', async () => {
    const s = await shop();
    await s.opening(s.lagosStore, '10');
    await s.opening(s.second, '6');
    const inv = async (warehouseId?: string) => {
      const d = await s
        .call('post', '/accounting/invoices', {
          contactId: s.customer,
          issueDate: TODAY,
          ...(warehouseId ? { warehouseId } : {}),
          lines: s.lines('2'),
        })
        .expect(201);
      return (await s.call('post', `/accounting/invoices/${d.body.id}/issue`, {})).body;
    };
    const a = await inv(s.second);
    expect(a.warehouse).toEqual({ id: s.second, name: 'Second store' });
    expect([await s.held(s.lagosStore), await s.held(s.second)]).toEqual([10, 4]);
    // left out: the default one, and the invoice says so
    expect((await inv()).warehouse.id).toBe(s.lagosStore);
    expect([await s.held(s.lagosStore), await s.held(s.second)]).toEqual([8, 4]);

    const cn = await s
      .call('post', '/accounting/credit-notes', {
        invoiceId: a.id,
        issueDate: TODAY,
        reason: 'One bag was torn',
        lines: [{ ...s.lines('1')[0], returned: true }],
      })
      .expect(201);
    await s.call('post', `/accounting/credit-notes/${cn.body.id}/issue`, {});
    expect([await s.held(s.lagosStore), await s.held(s.second)]).toEqual([8, 5]);

    const b = await inv(s.second);
    expect(await s.held(s.second)).toBe(3);
    await s.call('post', `/accounting/invoices/${b.id}/cancel`, { reason: 'Entered twice' });
    expect([await s.held(s.lagosStore), await s.held(s.second)]).toEqual([8, 5]);

    // the price list counts one warehouse when asked
    const list = await s.call('get', `/accounting/items?warehouseId=${s.second}`).expect(200);
    expect(list.body.items[0].stockMilli).toBe('5000');
  });

  it('a draft keeps its warehouse when edited, and can change or clear it', async () => {
    const s = await shop();
    const body = { contactId: s.customer, issueDate: TODAY, lines: s.lines('1') };
    const d = (
      await s.call('post', '/accounting/invoices', { ...body, warehouseId: s.second }).expect(201)
    ).body;
    const edit = async (over: object) =>
      (await s.call('patch', `/accounting/invoices/${d.id}`, { ...body, ...over }).expect(200))
        .body;
    expect((await edit({})).warehouse.id).toBe(s.second);
    expect((await edit({ warehouseId: s.lagosStore })).warehouse.id).toBe(s.lagosStore);
    expect((await edit({ warehouseId: null })).warehouse).toBeNull();
    // another branch's warehouse moves the invoice to that branch, and the old one does not follow it back
    expect(await edit({ warehouseId: s.kanoStore })).toMatchObject({ branchId: s.kano });
    expect(await edit({ branchId: s.main })).toMatchObject({ branchId: s.main, warehouse: null });
    expect(
      code(
        await s
          .call('patch', `/accounting/invoices/${d.id}`, {
            ...body,
            branchId: s.main,
            warehouseId: s.kanoStore,
          })
          .expect(422),
      ),
    ).toBe('WAREHOUSE_OTHER_BRANCH');
  });

  it('a quick sale leaves the warehouse chosen, and the money goes to its branch', async () => {
    const s = await shop();
    await s.opening(s.lagosStore, '10');
    await s.opening(s.kanoStore, '3');
    const sale = (warehouseId: string, quantity: string) =>
      s.call('post', '/accounting/quick-sales', {
        warehouseId,
        method: 'cash',
        lines: s.lines(quantity),
      });
    const r = (await sale(s.kanoStore, '2').expect(201)).body;
    expect(r.invoice).toMatchObject({ branchId: s.kano, warehouse: { id: s.kanoStore } });
    expect(r.receipt.branchId).toBe(s.kano);
    expect([await s.held(s.lagosStore), await s.held(s.kanoStore)]).toEqual([10, 1]);
    // what another warehouse holds does not count
    expect(code(await sale(s.kanoStore, '2').expect(409))).toBe('INSUFFICIENT_STOCK');
  });
});

describe('each branch on its own', () => {
  it('goods bought and sold for a branch use its own warehouse', async () => {
    const s = await shop();
    const stockAccount = (
      await db.forTenant(s.tenantId, (tx) =>
        tx.query(`SELECT account_id AS id FROM account_mappings WHERE key='INVENTORY'`),
      )
    ).rows[0].id as string;
    const bill = (
      await s
        .call('post', '/accounting/bills', {
          contactId: s.customer,
          billDate: TODAY,
          branchId: s.kano,
          lines: [
            {
              accountId: stockAccount,
              description: 'Bag of rice',
              itemId: s.item,
              quantity: '5',
              unitPrice: '3000000',
            },
          ],
        })
        .expect(201)
    ).body;
    const posted = (await s.call('post', `/accounting/bills/${bill.id}/post`, {})).body;
    expect(posted.warehouse).toEqual({ id: s.kanoStore, name: 'Kano store' });
    const d = (
      await s
        .call('post', '/accounting/invoices', {
          contactId: s.customer,
          issueDate: TODAY,
          branchId: s.kano,
          lines: s.lines('1'),
        })
        .expect(201)
    ).body;
    await s.call('post', `/accounting/invoices/${d.id}/issue`, {});
    expect([await s.held(s.lagosStore), await s.held(s.kanoStore)]).toEqual([0, 4]);
  });

  it('stock sent to a branch moves its value too, and each view shows only its own', async () => {
    const s = await shop();
    await s.opening(s.lagosStore, '10');
    await s
      .call('post', '/inventory/stock-entries', {
        kind: 'transfer',
        entryDate: TODAY,
        warehouseId: s.lagosStore,
        toWarehouseId: s.kanoStore,
        lines: [{ itemId: s.item, quantity: '4' }],
      })
      .expect(201);
    const view = async (branch?: string) => {
      const items = (await s.call('get', '/accounting/items', undefined, branch).expect(200)).body
        .items as Array<{ id: string; stockMilli: string }>;
      const w = (await s.call('get', '/inventory/warehouses', undefined, branch).expect(200)).body
        .warehouses as Array<{ id: string; totalValue: string }>;
      const options = (
        await s.call('get', '/accounting/warehouse-options', undefined, branch).expect(200)
      ).body.warehouses as Array<{ id: string }>;
      const books = await db.forTenant(
        s.tenantId,
        (tx) =>
          tx.query(
            `SELECT COALESCE(SUM(debit - credit),0)::text AS v FROM journal_lines
              WHERE account_id = (SELECT account_id FROM account_mappings WHERE key='INVENTORY')`,
          ),
        branch ? { branchIds: [branch] } : {},
      );
      return {
        rice: items.find((x) => x.id === s.item)?.stockMilli,
        warehouses: w.length,
        options: options.length,
        value: w.reduce((t, x) => t + Number(x.totalValue), 0),
        books: Number(books.rows[0].v),
      };
    };
    expect(await view()).toEqual({
      rice: '10000',
      warehouses: 3,
      options: 3,
      value: 30000000,
      books: 30000000,
    });
    expect(await view(s.main)).toEqual({
      rice: '6000',
      warehouses: 2,
      options: 2,
      value: 18000000,
      books: 18000000,
    });
    expect(await view(s.kano)).toEqual({
      rice: '4000',
      warehouses: 1,
      options: 1,
      value: 12000000,
      books: 12000000,
    });

    // selling while viewing Kano takes Kano's stock, and the sale shows only there
    await s
      .call('post', '/accounting/quick-sales', { method: 'cash', lines: s.lines('1') }, s.kano)
      .expect(201);
    expect([await s.held(s.lagosStore), await s.held(s.kanoStore)]).toEqual([6, 3]);
    const income = async (branch?: string) =>
      (
        await s
          .call(
            'get',
            `/accounting/reports/profit-and-loss?from=${TODAY}&to=${TODAY}`,
            undefined,
            branch,
          )
          .expect(200)
      ).body.income.total as string;
    expect(await income(s.kano)).toBe('5000000');
    expect(await income(s.main)).toBe('0');
    expect(await income()).toBe('5000000');
    const count = async (branch: string) =>
      (await s.call('get', '/accounting/invoices', undefined, branch).expect(200)).body.invoices
        .length as number;
    expect([await count(s.kano), await count(s.main)]).toEqual([1, 0]);

    // checks that compare the whole company are only for someone looking at all of it
    expect(
      code(await s.call('get', '/accounting/control-checks', undefined, s.kano).expect(403)),
    ).toBe('BRANCH_LIMITED');
    const all = (await s.call('get', '/accounting/control-checks').expect(200)).body;
    expect(all.differences).toBe(0);
  });

  it('a branch without a warehouse gets its own for its first goods, never the head office’s', async () => {
    const s = await shop();
    await s.opening(s.lagosStore, '10');
    const jos = (await s.call('post', '/org/branches', { code: 'JOS', name: 'Jos' }).expect(201))
      .body.id as string;
    // looking adds nothing
    expect(
      (await s.call('get', '/inventory/warehouses', undefined, jos).expect(200)).body.warehouses,
    ).toEqual([]);
    const tea = (
      await s
        .call(
          'post',
          '/accounting/items',
          { name: 'Tea', unitPrice: '100000', trackStock: true },
          jos,
        )
        .expect(201)
    ).body.id as string;
    await s
      .call(
        'post',
        '/inventory/stock-entries',
        {
          kind: 'opening',
          entryDate: TODAY,
          contraAccountId: s.capital,
          lines: [{ itemId: tea, quantity: '5', unitCost: '50000' }],
        },
        jos,
      )
      .expect(201);
    const w = (await s.call('get', '/inventory/warehouses', undefined, jos).expect(200)).body
      .warehouses;
    expect(w).toEqual([expect.objectContaining({ name: 'Jos warehouse', isDefault: false })]);
    expect(await s.held(s.lagosStore)).toBe(10);
  });

  it('cancelling in a branch view an old sale that left another branch’s warehouse puts the goods back there', async () => {
    const s = await shop();
    await s.opening(s.lagosStore, '10');
    const jos = (await s.call('post', '/org/branches', { code: 'JOS', name: 'Jos' }).expect(201))
      .body.id as string;
    // Jos has no warehouse, so its sale comes from the head office's when the owner sees every branch
    const d = (
      await s
        .call('post', '/accounting/invoices', {
          contactId: s.customer,
          issueDate: TODAY,
          branchId: jos,
          lines: s.lines('3'),
        })
        .expect(201)
    ).body;
    await s.call('post', `/accounting/invoices/${d.id}/issue`, {});
    expect(await s.held(s.lagosStore)).toBe(7);
    await db.forTenant(s.tenantId, (tx) =>
      tx.query(`UPDATE contacts SET branch_id=$1 WHERE id=$2`, [jos, s.customer]),
    );
    const r = await s.call(
      'post',
      `/accounting/invoices/${d.id}/cancel`,
      { reason: 'Customer changed their mind' },
      jos,
    );
    expect(r.status).toBe(200);
    expect(await s.held(s.lagosStore)).toBe(10);
  });
});
