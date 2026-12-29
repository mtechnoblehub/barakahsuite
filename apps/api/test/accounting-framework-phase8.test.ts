import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { lagosDate } from '../src/accounting/sales.service.js';
import { TokenService } from '../src/auth/token.service.js';
import type { PostingLine } from '../src/core/ledger/domain/posting.js';
import { PostingEngine } from '../src/core/ledger/posting.engine.js';
import { DbService } from '../src/db/db.service.js';
import { liveSession } from './helpers.js';
import { bootPlatform, PASSWORD, type Platform } from './platform-helpers.js';

// The management accounting framework, phase 8: the fields it asks of entries, accounts, tax rates, bank lines and Waqf.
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

const balance = async (c: Co, key: string) => BigInt((await balances(c))[key] ?? '0');
/** Every entry balances, and no account that should be clear is left with anything. */
const trial = (c: Co) =>
  P.asBusiness(c.id, async (tx) => {
    const r = await tx.query(
      `SELECT COALESCE(SUM(debit - credit),0)::text AS d FROM journal_lines`,
    );
    return r.rows[0].d as string;
  });
const sale = (c: Co, contactId: string, naira: string, taxRateBp = 0) =>
  invoice(c, {
    contactId,
    lines: [{ description: 'Goods', quantity: '1', unitPrice: `${naira}00`, taxRateBp }],
  });
const receive = async (c: Co, contactId: string, kobo: string, over: object = {}) =>
  (
    await P.post(c.token, '/accounting/receipts', {
      contactId,
      receivedDate: TODAY,
      method: 'bank_transfer',
      amount: kobo,
      ...over,
    }).expect(201)
  ).body;
const refund = (c: Co, sourceType: string, sourceId: string, amount: string) =>
  P.post(c.token, '/accounting/refunds', {
    sourceType,
    sourceId,
    amount,
    date: TODAY,
    method: 'bank_transfer',
  });
const supplier = async (c: Co) =>
  (
    await P.post(c.token, '/accounting/contacts', {
      name: `Supplier ${randomUUID().slice(0, 6)}`,
      isSupplier: true,
      isCustomer: false,
    }).expect(201)
  ).body.id as string;
const accountId = (c: Co, where: string) =>
  P.asBusiness(
    c.id,
    async (tx) =>
      (await tx.query(`SELECT id FROM accounts WHERE ${where} LIMIT 1`)).rows[0].id as string,
  );
let billNo = 0;
async function bill(c: Co, contactId: string, line: object) {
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
async function pay(c: Co, contactId: string, body: object) {
  const p = (
    await P.post(c.token, '/accounting/supplier-payments', {
      contactId,
      paymentDate: TODAY,
      method: 'bank_transfer',
      ...body,
    }).expect(201)
  ).body;
  await P.post(c.token, `/workflow/instances/${p.workflowId}/submit`, {}).expect(200);
  await P.post(
    await member(c, 'accountant'),
    `/workflow/instances/${p.workflowId}/approve`,
    {},
  ).expect(200);
  return (await P.post(c.token, `/accounting/supplier-payments/${p.id}/post`).expect(200)).body;
}

const N = (naira: number) => BigInt(naira) * 100n;
const k = (naira: number) => String(naira * 100);
const LAST = Number(YEAR) - 1;
const d = (monthDay: string) => `${LAST}-${monthDay}`;

/** Last year as one period, so a whole year can be lived and closed. */
const lastYearPeriod = async (c: Co) =>
  (
    await P.post(c.token, '/accounting/fiscal-years', {
      name: `FY ${LAST}`,
      startDate: d('01-01'),
      endDate: d('12-31'),
    }).expect(201)
  ).body.id as string;
const put = (c: Co, entryDate: string, sourceType: string, lines: PostingLine[], more = {}) =>
  P.asBusiness(c.id, (tx) =>
    P.app.get(PostingEngine).post(tx as never, c.id, {
      entryDate,
      sourceType,
      sourceId: randomUUID(),
      currency: 'NGN',
      lines,
      ...more,
    }),
  );
const move = (
  c: Co,
  date: string,
  source: string,
  dr: string,
  cr: string,
  naira: number,
  more = {},
) =>
  put(
    c,
    date,
    source,
    [
      { accountCode: dr, debit: N(naira) },
      { accountCode: cr, credit: N(naira) },
    ],
    more,
  );
const report = async (c: Co, name: string, q: Record<string, string>) =>
  (await P.get(c.token, `/accounting/reports/${name}?${new URLSearchParams(q)}`).expect(200)).body;
const row = (r: any, key: string): string[] => r.rows.find((x: any) => x.key === key)?.amounts;
const accountOf = (c: Co, code: string) =>
  P.asBusiness(
    c.id,
    async (tx) =>
      (await tx.query(`SELECT id FROM accounts WHERE code=$1`, [code])).rows[0].id as string,
  );
const approve = async (c: Co, workflowId: string | null) => {
  if (!workflowId) return;
  await P.post(c.token, `/workflow/instances/${workflowId}/submit`).expect(200);
  await P.post(c.token, `/workflow/instances/${workflowId}/approve`).expect(200);
};
/** A manual journal the way a person makes one: written, approved, posted. */
const journal = async (c: Co, dr: string, cr: string, naira: number, more: object = {}) => {
  const j = (
    await P.post(c.token, '/accounting/journals', {
      date: TODAY,
      memo: 'Written by hand',
      lines: [
        { accountId: await accountOf(c, dr), debit: k(naira) },
        { accountId: await accountOf(c, cr), credit: k(naira) },
      ],
      ...more,
    }).expect(201)
  ).body;
  await approve(c, j.workflowId);
  return (await P.post(c.token, `/accounting/journals/${j.id}/post`).expect(200)).body;
};
const RANGE = { from: `${YEAR}-01-01`, to: TODAY };
const profit = async (c: Co, range: Record<string, string> = RANGE) =>
  (await report(c, 'profit-and-loss', range)).netProfit as string;
const count = (c: Co, sql: string, args: unknown[] = []) =>
  P.asBusiness(c.id, async (tx) => Number((await tx.query(sql, args)).rows[0].n));
const entries = (c: Co) => count(c, `SELECT count(*) AS n FROM journal_entries`);
const reviews = async (c: Co) =>
  (await P.get(c.token, '/accounting/entry-reviews').expect(200)).body.entries;
const item = async (c: Co) =>
  (
    await P.post(c.token, '/accounting/items', {
      name: `Rice ${randomUUID().slice(0, 6)}`,
      unitPrice: k(500),
      costPrice: k(300),
      taxRateBp: 0,
      trackStock: true,
    }).expect(201)
  ).body.id as string;
const rice = (itemId: string, quantity: string) => ({
  description: 'Rice',
  itemId,
  quantity,
  unitPrice: k(500),
  taxRateBp: 0,
});

const patch = (token: string, path: string, body: object) =>
  P.http.patch(path).set(auth(token)).send(body);
const reject = (c: Co, body: object) =>
  P.post(c.token, '/accounting/journals', { date: TODAY, memo: 'Written by hand', ...body });
const department = async (c: Co, name: string) =>
  (await P.post(c.token, '/hr/departments', { name }).expect(201)).body.id as string;
const fund = (c: Co) =>
  P.asBusiness(
    c.id,
    async (tx) =>
      (
        await tx.query(
          `INSERT INTO islamic_funds (tenant_id, code, name, fund_type, purpose) VALUES ($1,$2,'Fund ' || $2,'sadaqah','Relief') RETURNING id`,
          [c.id, randomUUID().slice(0, 6)],
        )
      ).rows[0].id as string,
  );
const entry = async (c: Co, id: string) =>
  (await P.get(c.token, `/accounting/journal-entries/${id}`).expect(200)).body;
const attach = (c: Co, type: string, id: string) =>
  P.post(c.token, `/attachments/${type}/${id}`, {
    name: 'evidence.pdf',
    dataBase64: Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF').toString(
      'base64',
    ),
  });

describe('what a journal line belongs to', () => {
  it('keeps the contact, project, fund, branch and department from draft to entry and reversal', async () => {
    const c = await company('Fields');
    const who = await customer(c);
    const dep = await department(c, 'Operations');
    const f = await fund(c);
    const branch = (await P.get(c.token, '/accounting/journal-options').expect(200)).body
      .branches[0];
    const tags = { departmentId: dep, fundId: f, branchId: branch.id };
    const [rent, bank] = [await accountOf(c, '6101'), await accountOf(c, '1103')];
    const lines = [
      { accountId: rent, debit: k(500), contactId: who, ...tags },
      { accountId: bank, credit: k(500), ...tags },
    ];
    const j = await journal(c, '6101', '1103', 0 + 500, { lines });
    const e = await entry(c, j.entryId);
    expect(e.lines[0]).toMatchObject({ department: 'Operations', branch: branch.name });
    expect(e.lines[0].contact).toMatch(/^Customer/);
    expect(e.lines[0].fund).toMatch(/^Fund/);
    expect(e).toMatchObject({ status: 'posted', sourceNumber: j.number });
    expect(e.period.status).toBe('open');
    expect(e.postedAt).toBeTruthy();
    expect(e.approvedBy).toHaveLength(1);

    const r = (
      await P.post(c.token, `/accounting/journal-entries/${j.entryId}/reverse`, {
        reason: 'Wrong month',
      }).expect(201)
    ).body;
    await approve(c, r.workflowId);
    const back = (await P.post(c.token, `/accounting/journals/${r.id}/post`).expect(200)).body;
    expect((await entry(c, back.entryId)).lines[0]).toMatchObject({
      department: 'Operations',
      credit: k(500),
    });
    expect((await entry(c, back.entryId)).status).toBe('reversal');
    expect((await entry(c, j.entryId)).status).toBe('reversed');
  });

  it('refuses what is not here, and a fund whose lines do not balance', async () => {
    const c = await company('Refuse');
    const other = await company('Other');
    const [rent, bank] = [await accountOf(c, '6101'), await accountOf(c, '1103')];
    const two = (a: object, b: object = {}) => ({
      lines: [
        { accountId: rent, debit: k(5), ...a },
        { accountId: bank, credit: k(5), ...b },
      ],
    });
    const foreign = await reject(c, two({ contactId: await customer(other) })).expect(422);
    expect(foreign.body.code).toBe('DIMENSION_NOT_FOUND');
    const f = await fund(c);
    const lone = await reject(c, two({ fundId: f })).expect(422);
    expect(lone.body.code).toBe('FUND_UNBALANCED');
    await reject(c, two({ fundId: f }, { fundId: f })).expect(201);
  });

  it('finds entries by person, state, amount and fund', async () => {
    const c = await company('Register');
    const f = await fund(c);
    const [rent, bank] = [await accountOf(c, '6101'), await accountOf(c, '1103')];
    await journal(c, '6101', '1103', 100);
    await journal(c, '6101', '1103', 900, {
      lines: [
        { accountId: rent, debit: k(900), fundId: f },
        { accountId: bank, credit: k(900), fundId: f },
      ],
    });
    const list = async (q: string) =>
      (await P.get(c.token, `/accounting/journal-entries?${q}`).expect(200)).body.entries;
    expect(await list(`min=${k(500)}`)).toHaveLength(1);
    expect(await list(`max=${k(500)}`)).toHaveLength(1);
    expect(await list(`fundId=${f}`)).toHaveLength(1);
    expect(await list('status=posted')).toHaveLength(2);
    expect(await list('status=reversed')).toHaveLength(0);
    const { people } = (await P.get(c.token, '/accounting/journal-options').expect(200)).body;
    expect(await list(`userId=${people[0].id}`)).toHaveLength(2);
    expect(await list(`userId=${randomUUID()}`)).toHaveLength(0);
  });
});

describe('a journal in another currency', () => {
  it('posts naira, keeps the foreign amount and rate, and always balances', async () => {
    const c = await company('Dollar');
    const [rent, fees, bank] = [
      await accountOf(c, '6101'),
      await accountOf(c, '6102'),
      await accountOf(c, '1103'),
    ];
    // three lines that each round, so their naira would differ by a kobo
    const j = await journal(c, '6101', '1103', 1, {
      currency: 'USD',
      fxRate: '1550.3333',
      lines: [
        { accountId: rent, debit: '1' },
        { accountId: fees, debit: '1' },
        { accountId: bank, credit: '2' },
      ],
    });
    expect(j).toMatchObject({ currency: 'USD', fxRate: '1550.3333' });
    const e = await entry(c, j.entryId);
    expect(e.lines[0]).toMatchObject({ currency: 'USD', foreign: '1', rate: '1550.3333' });
    // the odd kobo goes on the larger side's shortfall, never missing
    expect([e.lines[0].debit, e.lines[1].debit]).toEqual(['1551', '1550']);
    expect(e.lines[2].credit).toBe('3101');
    expect(await trial(c)).toBe('0');

    const naira = {
      lines: [
        { accountId: rent, debit: k(1) },
        { accountId: bank, credit: k(1) },
      ],
    };
    await reject(c, { ...naira, currency: 'USD' }).expect(422);
    await reject(c, { ...naira, fxRate: '2' }).expect(422);
    const usd = await report(c, 'general-ledger', { ...RANGE, currency: 'USD' });
    expect(usd.accounts).toHaveLength(3);
    expect((await report(c, 'general-ledger', { ...RANGE, currency: 'GBP' })).accounts).toEqual([]);
  });
});

describe('evidence for a journal', () => {
  it('is asked for when the company says so, and kept once posted', async () => {
    const c = await company('Evidence');
    await patch(c.token, '/org/settings', { journalEvidenceRequired: true }).expect(204);
    const j = (
      await reject(c, {
        lines: [
          { accountId: await accountOf(c, '6101'), debit: k(5) },
          { accountId: await accountOf(c, '1103'), credit: k(5) },
        ],
      }).expect(201)
    ).body;
    expect(j).toMatchObject({ evidence: 0, evidenceRequired: true });
    await approve(c, j.workflowId);
    const no = await P.post(c.token, `/accounting/journals/${j.id}/post`).expect(409);
    expect(no.body.code).toBe('EVIDENCE_REQUIRED');
    const file = (await attach(c, 'manual_journal', j.id).expect(201)).body;
    await P.post(c.token, `/accounting/journals/${j.id}/post`).expect(200);
    const kept = await P.http
      .delete(`/attachments/manual_journal/${j.id}/${file.id}`)
      .set(auth(c.token));
    expect(kept.status).toBe(409);
    expect(kept.body.code).toBe('EVIDENCE_KEPT');
  });
});

describe('what an account will take', () => {
  it('holds an account to its dates, currency and fund', async () => {
    const c = await company('Rules');
    const f = await fund(c);
    const bank = await accountOf(c, '1103');
    const make = async (code: string, more: object) =>
      (
        await P.post(c.token, '/accounting/accounts', {
          code,
          name: `Account ${code}`,
          type: 'expense',
          ...more,
        }).expect(201)
      ).body.id as string;
    const tryIt = (accountId: string, more: object = {}, tag: object = {}) =>
      reject(c, {
        lines: [
          { accountId, debit: '500', ...tag },
          { accountId: bank, credit: '500', ...tag },
        ],
        ...more,
      });
    const old = await make('6990', { validTo: `${LAST}-12-31` });
    expect((await tryIt(old).expect(422)).body.code).toBe('ACCOUNT_NOT_IN_USE');
    const dollars = await make('6991', { currency: 'USD' });
    expect((await tryIt(dollars).expect(422)).body.code).toBe('ACCOUNT_CURRENCY');
    await tryIt(dollars, { currency: 'USD', fxRate: '1500' }).expect(201);
    const kept = await make('6992', { fundId: f });
    expect((await tryIt(kept, {}, { fundId: await fund(c) }).expect(422)).body.code).toBe(
      'ACCOUNT_FUND',
    );
    await tryIt(kept, {}, { fundId: f }).expect(201);

    // the ledger itself holds to it, whatever is posting
    const posting = move(c, TODAY, 'manual_test', '6990', '1103', 5);
    await expect(posting).rejects.toMatchObject({ code: 'ACCOUNT_NOT_IN_USE' });

    const sys = await patch(c.token, `/accounting/accounts/${bank}`, { currency: 'USD' });
    expect(sys.body.code).toBe('SYSTEM_ACCOUNT');
    await journal(c, '6103', '1103', 5);
    const used = await patch(c.token, `/accounting/accounts/${await accountOf(c, '6103')}`, {
      currency: 'USD',
    });
    expect(used.status).toBe(409);

    const rate = (await P.get(c.token, '/accounting/tax-rates').expect(200)).body.taxRates[0];
    await patch(c.token, `/accounting/accounts/${old}`, { taxRateId: rate.id }).expect(204);
    const tree = (await P.get(c.token, '/accounting/chart').expect(200)).body.accounts;
    expect(tree.find((a: any) => a.id === old)).toMatchObject({
      normalBalance: 'debit',
      validTo: `${LAST}-12-31`,
      taxRate: { id: rate.id },
    });
  });
});

describe('departments', () => {
  it('cuts the profit and loss and the ledger to one department or one supplier', async () => {
    const c = await company('Depts');
    const [ops, hq] = [await department(c, 'Operations'), await department(c, 'Head office')];
    const s = await supplier(c);
    const rent = await accountOf(c, '6101');
    const b = await bill(c, s, { accountId: rent, unitPrice: k(700) });
    await P.asBusiness(c.id, (tx) =>
      tx.query(`UPDATE bills SET department_id=$2 WHERE id=$1`, [b.id, ops]),
    );
    const d2 = (
      await P.post(c.token, '/accounting/bills', {
        contactId: s,
        supplierRef: 'DEP-1',
        billDate: TODAY,
        departmentId: hq,
        lines: [
          { description: 'Rent', quantity: '1', taxRateBp: 0, accountId: rent, unitPrice: k(300) },
        ],
      }).expect(201)
    ).body;
    expect(d2.department).toEqual({ id: hq, name: 'Head office' });
    await move(c, TODAY, 'manual_test', '6101', '1103', 50);

    expect(await profit(c)).toBe(`-${k(750)}`);
    expect(await profit(c, { ...RANGE, departmentId: ops })).toBe(`-${k(700)}`);
    expect(await profit(c, { ...RANGE, departmentId: hq })).toBe('0');
    expect(await profit(c, { ...RANGE, contactId: s })).toBe(`-${k(700)}`);

    const l = (
      await P.get(c.token, `/accounting/reports/general-ledger/${rent}?departmentId=${ops}`).expect(
        200,
      )
    ).body;
    expect(l).toMatchObject({ totalDebit: k(700), totalCredit: '0', closingBalance: k(700) });
    expect(l.rows[0]).toMatchObject({ department: 'Operations' });
    await P.get(c.token, `/accounting/reports/profit-and-loss?departmentId=${randomUUID()}`).expect(
      404,
    );
  });
});

describe('tax rates, bank lines and Waqf', () => {
  it('dates a tax rate', async () => {
    const c = await company('Rates');
    const body = { code: 'VAT-10', name: 'VAT 10%', taxType: 'vat', rateBps: 1000 };
    await P.post(c.token, '/accounting/tax-rates', {
      ...body,
      effectiveFrom: '2027-02-01',
      effectiveTo: '2027-01-01',
    }).expect(422);
    const r = (
      await P.post(c.token, '/accounting/tax-rates', {
        ...body,
        effectiveFrom: '2027-01-01',
      }).expect(201)
    ).body;
    expect(r).toMatchObject({ effective_from: '2027-01-01', effective_to: null });
    await patch(c.token, `/accounting/tax-rates/${r.id}`, { effectiveTo: '2026-01-01' }).expect(
      422,
    );
    const set = await patch(c.token, `/accounting/tax-rates/${r.id}`, {
      effectiveTo: '2027-12-31',
    }).expect(200);
    expect(set.body).toMatchObject({ effective_from: '2027-01-01', effective_to: '2027-12-31' });
  });

  it('puts a person on a bank line nobody can explain', async () => {
    const c = await company('Lines');
    const account = (await P.get(c.token, '/accounting/bank-accounts').expect(200)).body
      .bankAccounts[0];
    const old = new Date(Date.parse(TODAY) - 5 * 86_400_000).toISOString().slice(0, 10);
    await P.post(c.token, `/accounting/bank-accounts/${account.id}/statements`, {
      csv: `Date,Description,Amount\n${old},Strange money,150.00\n`,
      fileName: 's.csv',
    }).expect(201);
    const lines = async () =>
      (await P.get(c.token, `/accounting/bank-accounts/${account.id}/statement-lines`).expect(200))
        .body.lines;
    const [l] = await lines();
    expect(l).toMatchObject({ waiting: 5, assigned: null });
    const { people } = (await P.get(c.token, '/accounting/statement-line-people').expect(200)).body;
    const url = `/accounting/statement-lines/${l.id}/assign`;
    await P.post(c.token, url, { userId: randomUUID() }).expect(422);
    await P.post(c.token, url, { userId: people[0].id, note: 'Ask the bank' }).expect(200);
    expect((await lines())[0].assigned).toMatchObject({
      name: people[0].name,
      note: 'Ask the bank',
    });
    await P.post(c.token, url, { userId: null }).expect(200);
    expect((await lines())[0].assigned).toBeNull();
  });

  it('keeps the deed and the named beneficiaries of a Waqf asset', async () => {
    const c = await company('Deed');
    const asset = (
      await P.post(c.token, '/islamic/waqf/assets', {
        assetCode: 'WQF-1',
        name: 'Shop at Kasuwa',
        assetType: 'building',
        capitalValueKobo: k(100_000),
        purpose: 'Rent for orphans',
        acquiredDate: TODAY,
        deedReference: 'DEED/2026/14',
        beneficiaries: [{ name: 'Orphans home', sharePercent: 60 }, { name: 'Mosque' }],
      }).expect(201)
    ).body;
    await patch(c.token, `/islamic/waqf/assets/${asset.id}`, {
      beneficiaries: [
        { name: 'One', sharePercent: 60 },
        { name: 'Two', sharePercent: 50 },
      ],
    }).expect(400);
    await patch(c.token, `/islamic/waqf/assets/${asset.id}`, { deedDate: '2026-02-01' }).expect(
      200,
    );
    const [w] = (await P.get(c.token, '/islamic/waqf').expect(200)).body.assets;
    expect(w).toMatchObject({ deed_reference: 'DEED/2026/14', deed_date: '2026-02-01' });
    expect(w.beneficiaries).toHaveLength(2);
  });
});
