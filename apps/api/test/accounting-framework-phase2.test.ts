import { randomUUID } from 'node:crypto';
import { ACCOUNT_MAPPING_KEYS } from '@barakah/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { lagosDate } from '../src/accounting/sales.service.js';
import { TokenService } from '../src/auth/token.service.js';
import { DbService } from '../src/db/db.service.js';
import { insertAccounts, insertMappings } from '../src/platform/provisioning/chart-setup.js';
import { CLASSIC_CHART, CLASSIC_MAPPINGS } from '../src/platform/provisioning/classic-chart.js';
import { DEFAULT_CHART } from '../src/platform/provisioning/default-chart.js';
import { liveSession } from './helpers.js';
import { bootPlatform, PASSWORD, type Platform } from './platform-helpers.js';

// The management accounting framework, phase 2: the chart, posting accounts and journal types.
let P: Platform;
const TODAY = lagosDate(new Date());
const YEAR = TODAY.slice(0, 4);

beforeAll(async () => {
  P = await bootPlatform();
});
afterAll(async () => {
  await P.close();
});

interface Co {
  id: string;
  token: string;
}
async function company(name: string): Promise<Co> {
  const b = await P.business(`${name} ${randomUUID().slice(0, 8)}`, { confirm: true });
  const l = await P.http
    .post('/auth/login')
    .send({ email: b.email, password: PASSWORD })
    .expect(200);
  return { id: b.id, token: l.body.accessToken };
}
async function member(c: Co, roleKey: string): Promise<string> {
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
const balances = (c: Co) =>
  P.asBusiness(c.id, async (tx) => {
    const r = await tx.query(
      `SELECT m.key, COALESCE(SUM(jl.debit - jl.credit), 0)::text AS net
         FROM account_mappings m LEFT JOIN journal_lines jl ON jl.account_id = m.account_id GROUP BY m.key`,
    );
    return Object.fromEntries(r.rows.map((x) => [x.key, x.net])) as Record<string, string>;
  });
const customer = async (c: Co) =>
  (
    await P.post(c.token, '/accounting/contacts', {
      name: `Customer ${randomUUID().slice(0, 6)}`,
    }).expect(201)
  ).body.id as string;
const invoice = async (c: Co, body: Record<string, unknown>) => {
  const d = await P.post(c.token, '/accounting/invoices', {
    contactId: await customer(c),
    issueDate: TODAY,
    ...body,
  }).expect(201);
  return (await P.post(c.token, `/accounting/invoices/${d.body.id}/issue`).expect(200)).body;
};

const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
interface Row {
  id: string;
  code: string;
  name: string;
  parentId: string | null;
  isGroup: boolean;
  isControl: boolean;
  accountClass: string;
  formerCode: string | null;
  normalBalance: string;
  balance: string;
}
const chart = async (c: Co) =>
  (await P.get(c.token, '/accounting/chart').expect(200)).body as {
    version: string;
    accounts: Row[];
  };
const account = async (c: Co, code: string) =>
  (await chart(c)).accounts.find((a) => a.code === code)!;
const journal = (c: Co, type: string | undefined, dr: string, cr: string, amount = '100000') =>
  P.post(c.token, '/accounting/journals', {
    date: TODAY,
    memo: 'Framework test',
    ...(type ? { type } : {}),
    lines: [
      { accountId: dr, debit: amount },
      { accountId: cr, credit: amount },
    ],
  });
async function post(c: Co, j: { id: string; workflowId: string }) {
  const boss = await member(c, 'accountant');
  await P.post(c.token, `/workflow/instances/${j.workflowId}/submit`, {}).expect(200);
  await P.post(boss, `/workflow/instances/${j.workflowId}/approve`, {}).expect(200);
  return (await P.post(c.token, `/accounting/journals/${j.id}/post`).expect(200)).body;
}
const setMapping = (c: Co, key: string, accountId: string) =>
  P.http.put(`/accounting/account-mappings/${key}`).set(auth(c.token)).send({ accountId });

/** A business as it was before the framework: the classic chart, nothing else changed. */
async function classic(name: string): Promise<Co> {
  const c = await company(name);
  await P.asBusiness(c.id, async (tx) => {
    const t = tx as unknown as Parameters<typeof insertAccounts>[0];
    await tx.query(`DELETE FROM account_mappings`);
    await tx.query(`UPDATE accounts SET code = 'x' || code`);
    await insertAccounts(t, c.id, CLASSIC_CHART);
    await insertMappings(t, c.id, CLASSIC_MAPPINGS);
    await tx.query(
      `UPDATE bank_accounts SET ledger_account_id = (SELECT id FROM accounts WHERE code='1110')`,
    );
    await tx.query(`UPDATE accounts SET parent_id = NULL WHERE code LIKE 'x%'`);
    await tx.query(`DELETE FROM accounts WHERE code LIKE 'x%'`);
    await tx.query(`UPDATE tenant_settings SET chart_version = 'classic'`);
  });
  return c;
}

describe('1. the chart a new business starts with', () => {
  it('is the framework chart, with a posting account for every automatic posting', async () => {
    const c = await company('Chart');
    const { version, accounts } = await chart(c);
    expect(version).toBe('framework_v1');
    expect(accounts).toHaveLength(DEFAULT_CHART.length);
    expect(accounts.find((a) => a.code === '1201')).toMatchObject({
      name: 'Trade receivables',
      isControl: true,
      normalBalance: 'debit',
    });
    expect(accounts.find((a) => a.code === '1512')).toMatchObject({ normalBalance: 'credit' });
    const group = accounts.find((a) => a.code === '1100')!;
    expect(accounts.find((a) => a.code === '1101')!.parentId).toBe(group.id);
    const maps = (await P.get(c.token, '/accounting/account-mappings').expect(200)).body.mappings;
    expect(maps).toHaveLength(Object.keys(ACCOUNT_MAPPING_KEYS).length);
    expect(maps.filter((m: { account: unknown }) => !m.account)).toEqual([]);
  });

  it('classes a new account, and refuses a class of another kind or one the system keeps', async () => {
    const c = await company('Classes');
    const add = (body: object) => P.post(c.token, '/accounting/accounts', body);
    await add({
      code: '6290',
      name: 'Warehouse rent',
      type: 'expense',
      accountClass: 'operating',
      description: 'Rent for the store',
    }).expect(201);
    expect(await account(c, '6290')).toMatchObject({
      accountClass: 'operating',
      description: 'Rent for the store',
    });
    const wrong = await add({
      code: '6291',
      name: 'Wrong',
      type: 'expense',
      accountClass: 'capital',
    });
    expect(wrong.body.code).toBe('CLASS_TYPE_MISMATCH');
    const kept = await add({
      code: '1290',
      name: 'Second debtors',
      type: 'asset',
      accountClass: 'receivable',
    });
    expect(kept.body.code).toBe('CLASS_RESERVED');
    const sys = await account(c, '1201');
    const r = await P.http
      .patch(`/accounting/accounts/${sys.id}`)
      .set(auth(c.token))
      .send({ accountClass: 'investment' });
    expect(r.body.code).toBe('CLASS_LOCKED');
  });
});

describe('2. manual journals', () => {
  it('may not touch a control account, except to set an opening balance', async () => {
    const c = await company('Control');
    const ar = (await account(c, '1201')).id;
    const capital = (await account(c, '3101')).id;
    const r = await journal(c, undefined, ar, capital);
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('CONTROL_ACCOUNT');
    const j = await journal(c, 'J02', ar, capital).expect(201);
    // turning the draft into another type does not get round it
    const e = await P.http
      .patch(`/accounting/journals/${j.body.id}`)
      .set(auth(c.token))
      .send({
        date: TODAY,
        memo: 'Framework test',
        type: 'J01',
        lines: [
          { accountId: ar, debit: '100000' },
          { accountId: capital, credit: '100000' },
        ],
      });
    expect(e.body.code).toBe('CONTROL_ACCOUNT');
  });

  it('keep their type into the register, which filters by it; types only the system uses are refused', async () => {
    const c = await company('Types');
    const cash = (await account(c, '1101')).id;
    const capital = (await account(c, '3101')).id;
    expect((await journal(c, 'J22', cash, capital)).status).toBe(422);
    const j = (await journal(c, 'J02', cash, capital).expect(201)).body;
    await post(c, j);
    await invoice(c, {
      lines: [{ description: 'Work', quantity: '1', unitPrice: '50000', taxRateBp: 0 }],
    });
    const list = async (type: string) =>
      (await P.get(c.token, `/accounting/journal-entries?type=${type}`).expect(200)).body.entries;
    expect(await list('J02')).toEqual([
      expect.objectContaining({ type: 'J02', typeName: expect.any(String), total: '100000' }),
    ]);
    expect(await list('J03')).toEqual([expect.objectContaining({ source: 'sales_invoice' })]);
    await P.get(c.token, '/accounting/journal-entries?type=J99').expect(422);
  });

  it('a Qard Hasan received is financing in the cash flow, by the class of the account', async () => {
    const c = await company('Loan');
    const { accounts } = await chart(c);
    const loan = accounts.find((a) => a.accountClass === 'loan' && !a.isGroup)!;
    const cash = accounts.find((a) => a.code === '1101')!;
    await post(c, (await journal(c, undefined, cash.id, loan.id).expect(201)).body);
    const f = (
      await P.get(c.token, `/accounting/reports/cash-flow?from=${YEAR}-01-01&to=${TODAY}`).expect(
        200,
      )
    ).body;
    expect(f.financing.total).toBe('100000');
    expect(f.operating.total).toBe('0');
    expect(f.reconciles).toBe(true);
  });
});

describe('3. posting accounts', () => {
  it('can be pointed elsewhere, and only new entries follow', async () => {
    const c = await company('Mapping');
    const sell = () =>
      invoice(c, {
        lines: [{ description: 'Work', quantity: '1', unitPrice: '70000', taxRateBp: 0 }],
      });
    await sell();
    const service = await account(c, '4102');
    await setMapping(c, 'SALES_REVENUE', service.id).expect(204);
    await sell();
    expect((await account(c, '4101')).balance).toBe('70000');
    expect((await account(c, '4102')).balance).toBe('70000');
    const log = await P.asBusiness(c.id, (tx) =>
      tx.query(`SELECT key, to_account_id FROM account_mapping_changes`),
    );
    expect(log.rows).toEqual([{ key: 'SALES_REVENUE', to_account_id: service.id }]);
  });

  it('refuses the wrong kind, a group, an unknown name, and moving a balance out from under a register', async () => {
    const c = await company('Mapping rules');
    const code = async (key: string, id: string) => (await setMapping(c, key, id)).body.code;
    expect(await code('SALES_REVENUE', (await account(c, '6201')).id)).toBe(
      'ACCOUNT_TYPE_MISMATCH',
    );
    expect(await code('SALES_REVENUE', (await account(c, '4100')).id)).toBe('ACCOUNT_NOT_POSTABLE');
    expect(await code('toString', (await account(c, '4101')).id)).toBe('MAPPING_NOT_FOUND');
    expect(await code('CASH', (await account(c, '1202')).id)).toBe('ACCOUNT_TYPE_MISMATCH');
    await invoice(c, {
      lines: [{ description: 'Work', quantity: '1', unitPrice: '70000', taxRateBp: 0 }],
    });
    expect(await code('AR_CONTROL', (await account(c, '1202')).id)).toBe('MAPPING_IN_USE');
  });

  it('carries the control rule to the new account when a register moves before it is used', async () => {
    const c = await company('Mapping control');
    const next = await account(c, '1202');
    await setMapping(c, 'AR_CONTROL', next.id).expect(204);
    expect(await account(c, '1202')).toMatchObject({ isControl: true, accountClass: 'receivable' });
    expect((await account(c, '1201')).isControl).toBe(false);
  });

  it('is changed only by someone who may edit accounts', async () => {
    const c = await company('Mapping rights');
    const sales = await member(c, 'sales');
    const r = await P.http
      .put('/accounting/account-mappings/SALES_REVENUE')
      .set(auth(sales))
      .send({ accountId: (await account(c, '4102')).id });
    expect(r.status).toBe(403);
    expect((await P.post(sales, '/accounting/chart/framework-move')).status).toBe(403);
  });
});

describe('4. moving an existing business to the framework chart', () => {
  const trial = (c: Co) =>
    P.asBusiness(c.id, async (tx) => {
      const r = await tx.query(
        `SELECT a.id, SUM(l.debit - l.credit)::text AS net FROM accounts a JOIN journal_lines l ON l.account_id = a.id
          GROUP BY a.id ORDER BY a.id`,
      );
      return r.rows;
    });

  it('renumbers in place: every balance and entry stays, and the business can carry on', async () => {
    const c = await classic('Move');
    const add = async (body: object) =>
      (await P.post(c.token, '/accounting/accounts', body).expect(201)).body.id as string;
    // the framework needs 1101 and 6201, which this business gave to accounts of its own
    const till = await add({
      code: '1101',
      name: 'Shop till',
      type: 'asset',
      parentId: (await account(c, '1000')).id,
    });
    const own = await add({ code: '6201', name: 'Kiosk rent', type: 'expense' });
    const free = await add({ code: '6990', name: 'Misc', type: 'expense' });
    await P.http
      .patch(`/accounting/accounts/${(await account(c, '6300')).id}`)
      .set(auth(c.token))
      .send({ name: 'Light and water' })
      .expect(204);
    const second = (
      await P.post(c.token, '/accounting/bank-accounts', {
        name: 'Second bank',
        bankName: 'Taj Bank',
        accountNumber: '0123456789',
      }).expect(201)
    ).body;
    expect(second.ledgerAccount.code).toBe('1111');
    await invoice(c, {
      lines: [
        { description: 'Work', quantity: '1', unitPrice: '90000', taxRateBp: 750, whtRateBp: 500 },
      ],
    });
    await post(
      c,
      (await journal(c, undefined, own, (await account(c, '3100')).id).expect(201)).body,
    );
    const before = await trial(c);
    expect(before.length).toBeGreaterThan(4);

    const plan = (await P.get(c.token, '/accounting/chart/framework-move').expect(200)).body;
    expect((await chart(c)).version).toBe('classic'); // looking changes nothing
    const to = (from: string) =>
      plan.accounts.find((a: { from: string }) => a.from === from).to as string;
    expect(to('1200')).toBe('1201');
    expect(to('1400')).toBe('1301');

    await P.post(c.token, '/accounting/chart/framework-move').expect(200);
    expect(await trial(c)).toEqual(before);
    const { version, accounts } = await chart(c);
    expect(version).toBe('framework_v1');
    const by = (code: string) => accounts.find((a) => a.code === code)!;
    for (const a of plan.accounts as Array<{ id: string; to: string }>)
      expect(accounts.find((x) => x.id === a.id)!.code).toBe(a.to);
    expect(by('1201')).toMatchObject({ formerCode: '1200', isControl: true });
    expect(by('1209.2')).toBeTruthy();
    expect(by('1101').name).toBe('Cash in hand');
    expect(accounts.find((a) => a.id === till)).toMatchObject({
      name: 'Shop till',
      code: '1903.01',
      formerCode: '1101',
    });
    expect(accounts.find((a) => a.id === own)).toMatchObject({
      code: '6703.01',
      name: 'Kiosk rent',
    });
    expect(accounts.find((a) => a.id === free)).toMatchObject({ code: '6990', formerCode: null });
    expect(by('6202.1').name).toBe('Light and water');
    expect(by('1103.01').parentId).toBe(by('1100').id);
    // every framework account is there, once, and none is a leaf holding others
    expect(DEFAULT_CHART.filter((a) => !by(a.code))).toEqual([]);
    expect(
      accounts.filter((a) => a.parentId && !accounts.find((x) => x.id === a.parentId)?.isGroup),
    ).toEqual([]);

    // it posts, takes a new bank, and cannot be moved again
    await invoice(c, {
      lines: [{ description: 'Work', quantity: '1', unitPrice: '10000', taxRateBp: 0 }],
    });
    const b = await balances(c);
    expect(b.SALES_REVENUE).toBe('-100000');
    const third = await P.post(c.token, '/accounting/bank-accounts', {
      name: 'Third bank',
      bankName: 'Jaiz Bank',
      accountNumber: '0123456780',
    });
    expect(third.body.ledgerAccount.code).toBe('1103.02');
    expect((await P.post(c.token, '/accounting/chart/framework-move')).body.code).toBe(
      'ALREADY_MOVED',
    );
  });

  it('is not for an admin, only for whoever may close the books', async () => {
    const c = await classic('Move rights');
    const admin = await member(c, 'admin');
    await P.post(admin, '/accounting/chart/framework-move').expect(403);
    const accountant = await member(c, 'accountant');
    await P.post(accountant, '/accounting/chart/framework-move').expect(200);
  });
});
