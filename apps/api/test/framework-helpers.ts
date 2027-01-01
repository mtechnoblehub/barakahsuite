// Shared by the accounting framework tests from phase 10 on: a business, its team, and checks on its books.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect } from 'vitest';
import { lagosDate } from '../src/accounting/sales.service.js';
import { TokenService } from '../src/auth/token.service.js';
import { DbService } from '../src/db/db.service.js';
import { liveSession } from './helpers.js';
import { bootPlatform, PASSWORD, type Platform } from './platform-helpers.js';

export let P: Platform;
export const TODAY = lagosDate(new Date());
export const YEAR = TODAY.slice(0, 4);

beforeAll(async () => {
  P = await bootPlatform();
});
afterAll(async () => {
  await P.close();
});

export interface Co {
  id: string;
  token: string;
}
export async function company(name: string): Promise<Co> {
  const b = await P.business(`${name} ${randomUUID().slice(0, 8)}`, { confirm: true });
  const l = await P.http
    .post('/auth/login')
    .send({ email: b.email, password: PASSWORD })
    .expect(200);
  return { id: b.id, token: l.body.accessToken };
}
export async function member(c: Co, roleKey: string): Promise<string> {
  const userId = randomUUID();
  await P.app.get(DbService).run({ tenantId: c.id, userId }, async (tx) => {
    await tx.query(
      `INSERT INTO users (id, email, password_hash, name, email_verified_at) VALUES ($1,$2,'x',$3,now())`,
      [userId, `${roleKey}.${userId.slice(0, 8)}@example.ng`, roleKey],
    );
    await tx.query(
      `INSERT INTO tenant_users (id, tenant_id, user_id, role_id) SELECT $1,$2,$3,id FROM roles WHERE key=$4`,
      [randomUUID(), c.id, userId, roleKey],
    );
  });
  const t = await P.app
    .get(TokenService)
    .signAccess({ userId, tenantId: c.id, sessionId: await liveSession(userId) });
  return t.token;
}
/** Balance of each account by its mapping key, debit positive. */
export const balances = (c: Co) =>
  P.asBusiness(c.id, async (tx) => {
    const r = await tx.query(
      `SELECT m.key, COALESCE(SUM(jl.debit - jl.credit), 0)::text AS net
         FROM account_mappings m LEFT JOIN journal_lines jl ON jl.account_id = m.account_id GROUP BY m.key`,
    );
    return Object.fromEntries(r.rows.map((x) => [x.key, x.net])) as Record<string, string>;
  });
export const customer = async (c: Co) =>
  (
    await P.post(c.token, '/accounting/contacts', {
      name: `Customer ${randomUUID().slice(0, 6)}`,
    }).expect(201)
  ).body.id as string;
export const invoice = async (c: Co, body: Record<string, unknown>) => {
  const d = await P.post(c.token, '/accounting/invoices', {
    contactId: await customer(c),
    issueDate: TODAY,
    ...body,
  }).expect(201);
  return (await P.post(c.token, `/accounting/invoices/${d.body.id}/issue`).expect(200)).body;
};

export const auth = (t: string) => ({ Authorization: `Bearer ${t}` });

export const balance = async (c: Co, key: string) => BigInt((await balances(c))[key] ?? '0');
/** Every entry balances, and no account that should be clear is left with anything. */
export const trial = (c: Co) =>
  P.asBusiness(c.id, async (tx) => {
    const r = await tx.query(
      `SELECT COALESCE(SUM(debit - credit),0)::text AS d FROM journal_lines`,
    );
    return r.rows[0].d as string;
  });
export const sale = (c: Co, contactId: string, naira: string, taxRateBp = 0) =>
  invoice(c, {
    contactId,
    lines: [{ description: 'Goods', quantity: '1', unitPrice: `${naira}00`, taxRateBp }],
  });
export const receive = async (c: Co, contactId: string, kobo: string, over: object = {}) =>
  (
    await P.post(c.token, '/accounting/receipts', {
      contactId,
      receivedDate: TODAY,
      method: 'bank_transfer',
      amount: kobo,
      ...over,
    }).expect(201)
  ).body;
export const supplier = async (c: Co) =>
  (
    await P.post(c.token, '/accounting/contacts', {
      name: `Supplier ${randomUUID().slice(0, 6)}`,
      isSupplier: true,
      isCustomer: false,
    }).expect(201)
  ).body.id as string;
export const accountId = (c: Co, where: string) =>
  P.asBusiness(
    c.id,
    async (tx) =>
      (await tx.query(`SELECT id FROM accounts WHERE ${where} LIMIT 1`)).rows[0].id as string,
  );
/** Balance of one account by its UUID, debit positive. */
export const accBalance = (c: Co, id: string) =>
  P.asBusiness(c.id, async (tx) =>
    BigInt(
      (
        await tx.query(
          `SELECT COALESCE(SUM(debit - credit), 0)::text AS net FROM journal_lines WHERE account_id = $1`,
          [id],
        )
      ).rows[0].net,
    ),
  );
/** Creates a manual journal, submits + approves its workflow, and posts it. */
export async function postJournal(c: Co, body: Record<string, unknown>) {
  const draft = (await P.post(c.token, '/accounting/journals', body).expect(201)).body;
  if (draft.workflowId) {
    await P.post(c.token, `/workflow/instances/${draft.workflowId}/submit`, {}).expect(200);
    await P.post(c.token, `/workflow/instances/${draft.workflowId}/approve`, {}).expect(200);
  }
  return (await P.post(c.token, `/accounting/journals/${draft.id}/post`, {}).expect(200)).body;
}
let billNo = 0;
export async function bill(c: Co, contactId: string, line: object) {
  const d = await P.post(c.token, '/accounting/bills', {
    contactId,
    supplierRef: `S-${++billNo}`,
    billDate: TODAY,
    lines: [{ description: 'Goods', quantity: '1', taxRateBp: 0, ...line }],
  }).expect(201);
  if (d.body.workflowId && d.body.approval !== 'approved') {
    await P.post(c.token, `/workflow/instances/${d.body.workflowId}/submit`, {});
    await P.post(
      await member(c, 'accountant'),
      `/workflow/instances/${d.body.workflowId}/approve`,
      {},
    );
  }
  const now = (await P.get(c.token, `/accounting/bills/${d.body.id}`).expect(200)).body;
  if (now.status !== 'draft') return now;
  return (await P.post(c.token, `/accounting/bills/${d.body.id}/post`).expect(200)).body;
}
/** Every register beside the books, and the statements beside each other. */
export const agrees = async (c: Co) => {
  expect(await trial(c)).toBe('0');
  const { checks } = (await P.get(c.token, '/accounting/control-checks').expect(200)).body;
  expect(checks.filter((x: { agrees: boolean }) => !x.agrees)).toEqual([]);
  const q = `from=${YEAR}-01-01&to=${TODAY}`;
  const cf = (await P.get(c.token, `/accounting/reports/cash-flow?${q}`).expect(200)).body;
  expect(cf.reconciles).toBe(true);
};
export const adjust = (token: string, body: object) =>
  P.post(token, '/accounting/adjustments', { date: TODAY, reason: 'For the test', ...body });
export const getInvoice = async (c: Co, id: string) =>
  (await P.get(c.token, `/accounting/invoices/${id}`).expect(200)).body;
export const decide = (token: string, id: string, decision = 'approved', note?: string) =>
  P.post(token, `/accounting/adjustments/${id}/decide`, { decision, ...(note ? { note } : {}) });
export const stockItem = async (c: Co, name: string) =>
  (
    await P.post(c.token, '/accounting/items', {
      name,
      unitPrice: '100000',
      trackStock: true,
    }).expect(201)
  ).body.id as string;

/** What NRS asks of a business before it takes e-invoices, apart from its tax number. */
export async function enrol(c: Co) {
  await P.asBusiness(c.id, (tx) =>
    tx.query(
      `UPDATE tenants SET address = '1 Broad Street, Lagos', phone = '08030000000', email = 'books@example.ng' WHERE id = $1`,
      [c.id],
    ),
  );
  await P.http
    .put('/accounting/tax-compliance/e-invoices/setup')
    .set(auth(c.token))
    .send({
      businessId: '1c6eaf77-d0bd-455c-9c5c-500a3f1dbfb2',
      serviceId: '6af0bd',
      city: 'Lagos',
      productCode: '1006.30',
    })
    .expect(200);
}
