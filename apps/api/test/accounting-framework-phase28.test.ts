import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ChartService } from '../src/accounting/chart.service.js';
import { Clock } from '../src/common/clock.js';
import { PostingEngine } from '../src/core/ledger/posting.engine.js';
import {
  accBalance,
  accountId,
  agrees,
  auth,
  company,
  type Co,
  member,
  P,
  supplier,
  TODAY,
} from './framework-helpers.js';

// Phase 28: posting rules that change from a day, dimensions an account cannot go without, and the books through the
// public API.

const errorCode = (r: { body: { error?: { code?: string }; code?: string } }) =>
  r.body.error?.code ?? r.body.code;
const day = (n: number) => new Date(Date.parse(TODAY) + n * 86_400_000).toISOString().slice(0, 10);
const setRule = (c: Co, key: string, body: object, token = c.token) =>
  P.http.put(`/accounting/account-mappings/${key}`).set(auth(token)).send(body);
/** An entry made by the system, dated any day. */
const autoSale = (c: Co, entryDate: string) =>
  P.asBusiness(c.id, (tx) =>
    P.app.get(PostingEngine).post(tx as never, c.id, {
      entryDate,
      sourceType: 'test_sale',
      sourceId: randomUUID(),
      currency: 'NGN',
      lines: [
        { accountKey: 'CASH', debit: 1000n },
        { accountKey: 'SALES_REVENUE', credit: 1000n },
      ],
    }),
  );
const rule = async (c: Co, key: string) =>
  (await P.get(c.token, '/accounting/account-mappings').expect(200)).body.mappings.find(
    (m: { key: string }) => m.key === key,
  );

describe('posting rules with dates', () => {
  it('uses the rule in force on the day of the entry, and keeps the old one', async () => {
    const c = await company('Rules');
    const [goods, services] = [
      await accountId(c, `code = '4101'`),
      await accountId(c, `code = '4102'`),
    ];
    const start = day(10);
    const trial = await P.get(
      c.token,
      `/accounting/account-mappings/SALES_REVENUE/trial?accountId=${services}`,
    ).expect(200);
    expect(trial.body.entries).toBe(0);
    const past = { accountId: services, effectiveFrom: day(-1) };
    expect(errorCode(await setRule(c, 'SALES_REVENUE', past).expect(422))).toBe('RULE_IN_THE_PAST');
    await setRule(c, 'SALES_REVENUE', {
      accountId: services,
      effectiveFrom: start,
      reason: 'New price list',
    }).expect(200);
    const m = await rule(c, 'SALES_REVENUE');
    expect(m.account.code).toBe('4101');
    expect(m.versions.map((v: { waiting: boolean }) => v.waiting)).toEqual([true, false]);
    await autoSale(c, TODAY);
    await autoSale(c, start);
    expect(await accBalance(c, goods)).toBe(-1000n);
    expect(await accBalance(c, services)).toBe(-1000n);
    // an account a plan points to cannot be closed under it
    await P.post(c.token, `/accounting/accounts/${services}/deactivate`, {}).expect(409);

    // the day comes
    const clock = P.app.get(Clock);
    const now = clock.now;
    clock.now = () => new Date(`${start}T09:00:00Z`);
    try {
      await P.app.get(ChartService).applyRulesFor(c.id);
    } finally {
      clock.now = now;
    }
    expect((await rule(c, 'SALES_REVENUE')).account.code).toBe('4102');
    await autoSale(c, TODAY);
    expect(await accBalance(c, goods)).toBe(-2000n);
    const v = (await rule(c, 'SALES_REVENUE')).versions[0];
    expect(errorCode(await P.post(c.token, `/accounting/posting-rules/${v.id}/cancel`, {}))).toBe(
      'RULE_IN_FORCE',
    );
    await agrees(c);
  });

  it('waits for a second person, and a planned change can be cancelled', async () => {
    const c = await company('Two people');
    const boss = await member(c, 'accountant');
    const services = await accountId(c, `code = '4102'`);
    const ask = () =>
      setRule(c, 'SALES_REVENUE', {
        accountId: services,
        effectiveFrom: day(5),
        reason: 'Trial of approval',
      });
    const asked = (await ask().expect(200)).body;
    expect(asked.approval).toBe('requested');
    expect(errorCode(await ask().expect(409))).toBe('RULE_WAITING');
    expect((await rule(c, 'SALES_REVENUE')).versions).toEqual([]);
    const answer = (token: string) =>
      P.post(token, `/accounting/posting-requests/${asked.requestId}/decide`, {
        decision: 'approved',
      });
    await answer(c.token).expect(403);
    await answer(boss).expect(200);
    const v = (await rule(c, 'SALES_REVENUE')).versions[0];
    expect(v).toMatchObject({ waiting: true, approvedBy: 'accountant' });
    await P.post(c.token, `/accounting/posting-rules/${v.id}/cancel`, {}).expect(204);
    expect((await rule(c, 'SALES_REVENUE')).versions).toHaveLength(1);
  });

  it('does not let a balance be split between two accounts by date', async () => {
    const c = await company('Balances');
    const other = await accountId(c, `code = '1202'`);
    expect(
      errorCode(
        await setRule(c, 'AR_CONTROL', { accountId: other, effectiveFrom: day(3) }).expect(422),
      ),
    ).toBe('RULE_NOT_DATABLE');
  });
});

describe('dimensions an account cannot go without', () => {
  it('refuses a line that leaves one out, and leaves the system’s own accounts alone', async () => {
    const c = await company('Dimensions');
    const made = await P.post(c.token, '/accounting/accounts', {
      code: '6990',
      name: 'Training',
      type: 'expense',
      requiredDimensions: ['department'],
    }).expect(201);
    const cash = await accountId(c, `code = '3101'`);
    const journal = (departmentId?: string) =>
      P.post(c.token, '/accounting/journals', {
        date: TODAY,
        memo: 'Course fees',
        lines: [
          { accountId: made.body.id, debit: '5000', ...(departmentId ? { departmentId } : {}) },
          { accountId: cash, credit: '5000' },
        ],
      });
    expect(errorCode(await journal().expect(422))).toBe('DIMENSION_REQUIRED');
    const dept = (await P.post(c.token, '/hr/departments', { name: 'Sales team' }).expect(201)).body
      .id;
    await journal(dept).expect(201);
    const auto = P.asBusiness(c.id, (tx) =>
      P.app.get(PostingEngine).post(tx as never, c.id, {
        entryDate: TODAY,
        sourceType: 'test_cost',
        sourceId: randomUUID(),
        currency: 'NGN',
        lines: [
          { accountCode: '6990', debit: 100n },
          { accountKey: 'CASH', credit: 100n },
        ],
      }),
    );
    await expect(auto).rejects.toMatchObject({ code: 'DIMENSION_REQUIRED' });
    // a bill names its department once, for all its lines
    const from = await supplier(c);
    const post = async (over: object) => {
      const b = await P.post(c.token, '/accounting/bills', {
        contactId: from,
        billDate: TODAY,
        lines: [
          {
            description: 'Course',
            quantity: '1',
            unitPrice: '9000',
            taxRateBp: 0,
            accountId: made.body.id,
          },
        ],
        ...over,
      });
      expect(b.status, JSON.stringify(b.body)).toBe(201);
      return P.post(c.token, `/accounting/bills/${b.body.id}/post`);
    };
    const without = await post({});
    expect([without.status, errorCode(without)]).toEqual([422, 'DIMENSION_REQUIRED']);
    const withOne = await post({ departmentId: dept });
    expect(withOne.status, JSON.stringify(withOne.body)).toBe(200);
    await agrees(c);
    const sales = await accountId(c, `code = '4101'`);
    const r = await P.http
      .patch(`/accounting/accounts/${sales}`)
      .set(auth(c.token))
      .send({ requiredDimensions: ['project'] });
    expect([r.status, errorCode(r)]).toEqual([409, 'SYSTEM_ACCOUNT']);
    expect(
      errorCode(await setRule(c, 'OTHER_INCOME', { accountId: made.body.id }).expect(422)),
    ).toBe('ACCOUNT_LIMITED');
  });
});

describe('the books through the public API', () => {
  it('takes a journal once, follows approval, and gives back balances and statements', async () => {
    const c = await company('Books API');
    const key = async (scopes: string[]) =>
      (await P.post(c.token, '/org/developer/keys', { name: 'ERP', scopes }).expect(201)).body
        .key as string;
    const all = await key(['ledger:read', 'journals:write', 'reports:read']);
    const [rent, capital] = [
      await accountId(c, `code = '6201'`),
      await accountId(c, `code = '3101'`),
    ];
    const send = (k?: string, token = all) => {
      const r = P.http.post('/v1/journals').set(auth(token));
      return (k ? r.set('Idempotency-Key', k) : r).send({
        date: TODAY,
        memo: 'From the shop system',
        lines: [
          { accountId: rent, debit: '7000' },
          { accountId: capital, credit: '7000' },
        ],
      });
    };
    expect(errorCode(await send().expect(400))).toBe('IDEMPOTENCY_KEY_REQUIRED');
    await send('journal-0001', await key(['invoices:read'])).expect(403);
    const [a, b] = await Promise.all([send('journal-0001'), send('journal-0001')]);
    expect([a.status, b.status], JSON.stringify([a.body, b.body])).toEqual([201, 201]);
    expect(a.body.id).toBe(b.body.id);
    const post = (path: string, body: object = {}) => P.post(all, path, body);
    await post(`/v1/journals/${a.body.id}/post`).expect(409);
    await post(`/v1/journals/${a.body.id}/submit`).expect(200);
    const boss = await member(c, 'accountant');
    await P.post(boss, `/workflow/instances/${a.body.workflowId}/approve`, {}).expect(200);
    const posted = (await post(`/v1/journals/${a.body.id}/post`).expect(200)).body;
    expect(posted.entryId).toBeTruthy();
    const get = async (path: string) => (await P.get(all, path).expect(200)).body;
    expect((await get('/v1/journal-entries')).entries[0].id).toBe(posted.entryId);
    expect((await get(`/v1/journal-entries/${posted.entryId}`)).id).toBe(posted.entryId);
    const pages: Array<{ accountId: string }> = [];
    for (let at = 0, total = 1; at < total; at += 200) {
      const page = await get(`/v1/balances?limit=200&offset=${at}`);
      total = page.total;
      pages.push(...page.balances);
    }
    expect(pages.find((x) => x.accountId === rent)).toMatchObject({
      balance: '7000',
      debit: '7000',
    });
    expect((await get('/v1/balances?limit=2&offset=2')).balances).toHaveLength(2);
    for (const s of [
      'trial-balance',
      'profit-and-loss',
      'balance-sheet',
      'cash-flow',
      'changes-in-equity',
    ])
      expect(Object.keys(await get(`/v1/statements/${s}`)).length).toBeGreaterThan(1);
    await post(`/v1/journal-entries/${posted.entryId}/reverse`, { reason: 'Sent in error' }).expect(
      201,
    );
    await P.get(all, '/v1/contacts').expect(403);
  });
});
