import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { lagosDate } from '../src/accounting/sales.service.js';
import { TokenService } from '../src/auth/token.service.js';
import { DbService } from '../src/db/db.service.js';
import { liveSession } from './helpers.js';
import { bootPlatform, PASSWORD, type Platform } from './platform-helpers.js';

// The management accounting framework, phase 4: statements, closing and recurring journals.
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

import { PostingEngine } from '../src/core/ledger/posting.engine.js';
import type { PostingLine } from '../src/core/ledger/domain/posting.js';
import { JournalTemplatesService } from '../src/accounting/journal-templates.service.js';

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
const YEAR_RANGE = { from: d('01-01'), to: d('12-31') };

/** Appendix B of the specification, event by event, with its own account codes. */
async function aminu() {
  const c = await company('Aminu Global Enterprises');
  const period = await lastYearPeriod(c);
  await move(c, d('01-02'), 'manual_journal', '1103', '3101', 1_000_000);
  await move(c, d('01-10'), 'bill', '1301', '2101', 500_000);
  await move(c, d('02-01'), 'sales_invoice', '1201', '4101', 300_000);
  await move(c, d('02-01'), 'sales_invoice', '5101', '1301', 180_000);
  await move(c, d('02-15'), 'receipt', '1103', '1201', 200_000);
  await move(c, d('03-01'), 'sales_invoice', '1108', '4101', 200_000);
  await move(c, d('03-01'), 'sales_invoice', '5101', '1301', 120_000);
  await put(c, d('03-03'), 'payment_settlement', [
    { accountCode: '1103', debit: N(198_000) },
    { accountCode: '6404', debit: N(2_000) },
    { accountCode: '1108', credit: N(200_000) },
  ]);
  await move(c, d('03-10'), 'supplier_payment', '2101', '1103', 300_000);
  await move(c, d('04-01'), 'expense', '6201', '1103', 50_000);
  await put(c, d('04-30'), 'payroll_run', [
    { accountCode: '6101', debit: N(100_000) },
    { accountCode: '2201', credit: N(80_000) },
    { accountCode: '2208', credit: N(20_000) },
  ]);
  await move(c, d('05-02'), 'payroll_payment', '2201', '1103', 80_000);
  await move(c, d('05-10'), 'manual_journal', '1103', '2301', 500_000);
  await move(c, d('06-10'), 'manual_journal', '2301', '1103', 150_000);
  await move(c, d('07-01'), 'receipt', '1103', '2108', 100_000);
  await move(c, d('08-01'), 'asset_capitalisation', '1505', '1103', 240_000);
  await move(c, d('12-31'), 'depreciation_run', '6501', '1512', 20_000);
  await move(c, d('09-01'), 'transfer', '1105', '1103', 100_000);
  return { c, period };
}

describe('Appendix B: Aminu Global Enterprises', () => {
  let c: Co;
  let period: string;
  beforeAll(async () => {
    ({ c, period } = await aminu());
  });

  it('trial balance: 2,190,000 on each side, with opening, movement and closing', async () => {
    const tb = await report(c, 'trial-balance', { from: d('01-01'), asOf: d('12-31') });
    expect(tb).toMatchObject({
      totalDebit: k(2_190_000),
      totalCredit: k(2_190_000),
      difference: '0',
      balanced: true,
    });
    const at = (code: string) => tb.lines.find((l: any) => l.code === code);
    expect(at('1103')).toMatchObject({ openingDebit: '0', debit: k(1_078_000) });
    expect(at('1105').debit).toBe(k(100_000));
    expect(at('1301')).toMatchObject({
      movementDebit: k(500_000),
      movementCredit: k(300_000),
      debit: k(200_000),
    });
    expect(at('2208').credit).toBe(k(20_000));
    // from the middle of the year, what came before is the opening balance
    const later = await report(c, 'trial-balance', { from: d('07-01'), asOf: d('12-31') });
    expect(later.totals.openingDebit).toBe(later.totals.openingCredit);
    expect(later.lines.find((l: any) => l.code === '3101').openingCredit).toBe(k(1_000_000));
    // depreciation is an adjustment
    const raw = await report(c, 'trial-balance', {
      from: d('01-01'),
      asOf: d('12-31'),
      view: 'unadjusted',
    });
    expect(raw.totalDebit).toBe(k(2_170_000));
  });

  it('profit and loss: 28,000, 40.0% gross and 5.6% net', async () => {
    const pl = await report(c, 'profit-and-loss', YEAR_RANGE);
    expect(row(pl, 'netRevenue')).toEqual([k(500_000)]);
    expect(row(pl, 'costOfSales')).toEqual([k(300_000)]);
    expect(row(pl, 'grossProfit')).toEqual([k(200_000)]);
    expect(row(pl, 'operatingExpenses')).toEqual([k(172_000)]);
    expect(row(pl, 'profitBeforeTax')).toEqual([k(28_000)]);
    expect(pl.measures).toMatchObject({ grossMargin: ['40.0'], netMargin: ['5.6'] });
    const months = await report(c, 'profit-and-loss', { ...YEAR_RANGE, by: 'month' });
    expect(months.columns).toHaveLength(13);
    expect(row(months, 'netRevenue')).toEqual(
      [0, 300_000, 200_000, 0, 0, 0, 0, 0, 0, 0, 0, 0, 500_000].map(k),
    );
    expect(row(months, 'netProfit').at(-1)).toBe(k(28_000));
  });

  it('balance sheet: 1,698,000 on each side', async () => {
    const bs = await report(c, 'balance-sheet', { asOf: d('12-31') });
    expect(row(bs, 'assets')).toEqual([k(1_698_000)]);
    expect(row(bs, 'liabilitiesAndEquity')).toEqual([k(1_698_000)]);
    expect(row(bs, 'nonCurrentAssets')).toEqual([k(220_000)]);
    expect(row(bs, 'currentLiabilities')).toEqual([k(670_000)]);
    expect(row(bs, 'thisYear')).toEqual([k(28_000)]);
    expect(bs).toMatchObject({ balanced: true, difference: '0' });
  });

  it('cash flow: both methods end at 1,178,000, and the transfer is not a flow', async () => {
    for (const method of ['direct', 'indirect']) {
      const cf = await report(c, 'cash-flow', { ...YEAR_RANGE, method });
      expect(row(cf, 'operating')).toEqual([k(68_000)]);
      expect(row(cf, 'investing')).toEqual([k(-240_000)]);
      expect(row(cf, 'financing')).toEqual([k(1_350_000)]);
      expect(row(cf, 'closingCash')).toEqual([k(1_178_000)]);
      expect(cf.reconciles).toBe(true);
      expect(row(cf, 'adjustment')).toBeUndefined();
    }
    const cf = await report(c, 'cash-flow', { ...YEAR_RANGE, method: 'direct' });
    expect(row(cf, 'customers')).toEqual([k(498_000)]);
    expect(row(cf, 'suppliers')).toEqual([k(-300_000)]);
    expect(row(cf, 'staff')).toEqual([k(-80_000)]);
    expect(row(cf, 'costs')).toEqual([k(-50_000)]);
  });

  it('changes in equity end at the balance sheet, and the notes roll assets forward', async () => {
    const eq = await report(c, 'changes-in-equity', YEAR_RANGE);
    expect(eq.agrees).toBe(true);
    expect(eq.totals).toMatchObject({
      opening: '0',
      profit: k(28_000),
      added: k(1_000_000),
      closing: k(1_028_000),
    });
    const n = await report(c, 'notes', YEAR_RANGE);
    const assets = n.schedules.find((s: any) => s.key === 'assets');
    expect(assets.totals).toMatchObject({ opening: '0', added: k(240_000), closing: k(240_000) });
    await P.put(c.token, '/accounting/reports/notes/policies', {
      body: 'Stock is counted monthly.',
      to: YEAR_RANGE.to,
    }).expect(200);
    const again = await report(c, 'notes', YEAR_RANGE);
    expect(again.notes[0].body).toBe('Stock is counted monthly.');
  });

  it('exports every statement', async () => {
    for (const name of [
      'trial-balance',
      'profit-and-loss',
      'balance-sheet',
      'cash-flow',
      'changes-in-equity',
      'notes',
    ])
      for (const format of ['xlsx', 'pdf']) {
        const r = await P.get(c.token, `/accounting/reports/${name}?format=${format}`).expect(200);
        expect(Number(r.headers['content-length'] ?? r.body.length)).toBeGreaterThan(500);
      }
  });

  it('closes the year once, keeps the year’s profit readable, and reopens with a reason', async () => {
    const closeYear = () => P.post(c.token, '/accounting/year-end/close', { yearEnd: d('12-31') });
    expect((await closeYear()).body.code).toBe('PERIODS_STILL_OPEN');

    // the manual journals to capital are for someone to look at first
    const list = (await P.get(c.token, `/accounting/fiscal-years/${period}/checklist`).expect(200))
      .body;
    expect(list).toMatchObject({ blocked: false, needsReason: true });
    const refused = await P.post(c.token, `/accounting/fiscal-years/${period}/close`);
    expect(refused.body.code).toBe('CHECKLIST_NOT_CLEAR');
    expect(refused.body.errors.map((e: any) => e.path)).toContain('classification');
    await P.post(c.token, `/accounting/fiscal-years/${period}/close`, {
      acceptIssues: true,
      note: 'Reviewed with the owner',
    }).expect(201);

    const done = await closeYear().expect(201);
    expect(done.body).toMatchObject({ result: k(28_000), status: 'closed' });
    // AT37: again changes nothing
    expect((await closeYear()).body.code).toBe('YEAR_ALREADY_CLOSED');
    const closing = await P.asBusiness(
      c.id,
      async (tx) =>
        (
          await tx.query(
            `SELECT COUNT(*)::int AS n, MIN(journal_type) AS t FROM journal_entries WHERE source_type='year_end_close'`,
          )
        ).rows[0],
    );
    expect(closing).toEqual({ n: 1, t: 'J23' });
    expect((await balances(c)).RETAINED_EARNINGS).toBe(k(-28_000));

    // the closed year still shows what it earned
    expect((await report(c, 'profit-and-loss', YEAR_RANGE)).netProfit).toBe(k(28_000));
    const cf = await report(c, 'cash-flow', YEAR_RANGE);
    expect([row(cf, 'operating'), row(cf, 'closingCash')]).toEqual([[k(68_000)], [k(1_178_000)]]);
    const bs = await report(c, 'balance-sheet', { asOf: d('12-31') });
    expect([row(bs, 'assets'), row(bs, 'thisYear'), bs.balanced]).toEqual([
      [k(1_698_000)],
      ['0'],
      true,
    ]);
    const pre = await report(c, 'trial-balance', { from: d('01-01'), asOf: d('12-31') });
    expect(pre.totalDebit).toBe(k(2_190_000));
    const post = await report(c, 'trial-balance', {
      from: d('01-01'),
      asOf: d('12-31'),
      view: 'post_closing',
    });
    expect(
      post.lines
        .filter((l: any) => ['income', 'expense'].includes(l.type))
        .every((l: any) => l.debit === '0' && l.credit === '0'),
    ).toBe(true);
    expect(post.balanced).toBe(true);
    const eq = await report(c, 'changes-in-equity', YEAR_RANGE);
    expect([eq.agrees, eq.totals.transfer, eq.totals.closing]).toEqual([true, '0', k(1_028_000)]);
    // a new year starts with nothing earned
    const fresh = await report(c, 'balance-sheet', { asOf: TODAY });
    expect([row(fresh, 'thisYear'), row(fresh, 'earlierYears')]).toEqual([['0'], undefined]);

    // AT21, AT36: nothing goes into the closed year, and reopening needs the year first, and a reason
    await expect(move(c, d('06-01'), 'expense', '6201', '1103', 1)).rejects.toMatchObject({
      code: 'PERIOD_CLOSED',
    });
    expect(
      (await P.post(c.token, `/accounting/fiscal-years/${period}/reopen`, { reason: 'Late bill' }))
        .body.code,
    ).toBe('YEAR_CLOSED');
    await P.post(c.token, '/accounting/year-end/reopen', { yearEnd: d('12-31') }).expect(422);
    await P.post(c.token, '/accounting/year-end/reopen', {
      yearEnd: d('12-31'),
      reason: 'A bill came late',
    }).expect(201);
    expect((await balances(c)).RETAINED_EARNINGS).toBe('0');
    await P.post(c.token, `/accounting/fiscal-years/${period}/reopen`).expect(422);
    await P.post(c.token, `/accounting/fiscal-years/${period}/reopen`, {
      reason: 'A bill came late',
    }).expect(201);
    await move(c, d('12-30'), 'expense', '6201', '1103', 8_000);
    await P.post(c.token, `/accounting/fiscal-years/${period}/close`, {
      acceptIssues: true,
      note: 'Late bill recorded',
    }).expect(201);
    expect((await closeYear().expect(201)).body.result).toBe(k(20_000));
    expect((await balances(c)).RETAINED_EARNINGS).toBe(k(-20_000));

    const events = (await P.get(c.token, `/accounting/fiscal-years/${period}/history`).expect(200))
      .body.events;
    expect(events.map((e: any) => e.action)).toEqual(['closed', 'reopened', 'closed']);
    expect(events[1]).toMatchObject({ note: 'A bill came late', by: 'Owner One' });
    const years = (await P.get(c.token, '/accounting/fiscal-years').expect(200)).body.years;
    const y = years.find((x: any) => x.end === d('12-31'));
    expect([y.closing.result, y.history.length]).toEqual([k(20_000), 2]);
  });
});

describe('closing', () => {
  it('only an approver closes or reopens a year, and a year in progress cannot be closed', async () => {
    const c = await company('Year Rights');
    const admin = await member(c, 'admin');
    await P.post(admin, '/accounting/year-end/close', { yearEnd: d('12-31') }).expect(403);
    const early = await P.post(c.token, '/accounting/year-end/close', { yearEnd: `${YEAR}-12-31` });
    expect(early.body.code).toBe(TODAY > `${YEAR}-12-31` ? 'PERIODS_STILL_OPEN' : 'YEAR_NOT_OVER');
    const wrong = await P.post(c.token, '/accounting/year-end/close', { yearEnd: d('11-30') });
    expect(wrong.body.code).toBe('NOT_A_YEAR_END');
  });

  it('moves each branch’s result on its own', async () => {
    const c = await company('Two Branches');
    const period = await lastYearPeriod(c);
    const [a, b] = await P.asBusiness(c.id, async (tx) => {
      const id = randomUUID();
      await tx.query(
        `INSERT INTO branches (id, tenant_id, code, name) VALUES ($1,$2,'KAN','Kano')`,
        [id, c.id],
      );
      const main = (await tx.query(`SELECT id FROM branches WHERE is_default`)).rows[0].id;
      return [main as string, id];
    });
    await move(c, d('03-01'), 'sales_invoice', '1201', '4101', 900, { branchId: a });
    await move(c, d('03-01'), 'sales_invoice', '1201', '4101', 300, { branchId: b });
    await move(c, d('03-02'), 'expense', '6201', '1103', 500, { branchId: b });

    const kano = { ...YEAR_RANGE, branchId: b! };
    expect((await report(c, 'profit-and-loss', kano)).netProfit).toBe(k(-200));
    // AT39: what is exported is what was filtered
    const tb = await report(c, 'trial-balance', { from: kano.from, asOf: kano.to, branchId: b! });
    expect([tb.partial, tb.totalDebit, tb.balanced]).toEqual([true, k(800), true]);
    expect(tb.filters).toEqual(['Branch: Kano']);
    const cf = await report(c, 'cash-flow', kano);
    expect([row(cf, 'operating'), row(cf, 'closingCash')]).toEqual([[k(-500)], [k(-500)]]);

    await P.post(c.token, `/accounting/fiscal-years/${period}/close`, {
      acceptIssues: true,
      note: 'Test year',
    }).expect(201);
    await P.post(c.token, '/accounting/year-end/close', { yearEnd: d('12-31') }).expect(201);
    const bs = await report(c, 'balance-sheet', { asOf: d('12-31'), branchId: b! });
    expect([row(bs, 'equity'), bs.balanced, row(bs, 'otherBranches')]).toEqual([
      [k(-200)],
      true,
      undefined,
    ]);
    expect((await report(c, 'profit-and-loss', kano)).netProfit).toBe(k(-200));
  });

  it('a member kept to one branch cannot ask for another', async () => {
    const c = await company('Branch Scope');
    const other = await company('Somebody Else');
    const theirs = await P.asBusiness(
      other.id,
      async (tx) => (await tx.query(`SELECT id FROM branches`)).rows[0].id as string,
    );
    const r = await P.get(c.token, `/accounting/reports/balance-sheet?branchId=${theirs}`);
    expect(r.status).toBe(404);
  });
});

describe('cash flow by what the money was for', () => {
  it('equipment on credit is not cash; paying for it is investing', async () => {
    const c = await company('Equipment');
    const s = (
      await P.post(c.token, '/accounting/contacts', {
        name: 'Generator House',
        isSupplier: true,
        isCustomer: false,
      }).expect(201)
    ).body.id;
    const b = (
      await P.post(c.token, '/accounting/bills', {
        contactId: s,
        billDate: TODAY,
        lines: [
          {
            description: 'Generator',
            quantity: '1',
            unitPrice: k(300),
            accountId: await accountOf(c, '1510'),
          },
          {
            description: 'Diesel',
            quantity: '1',
            unitPrice: k(100),
            accountId: await accountOf(c, '6202'),
          },
        ],
      }).expect(201)
    ).body;
    await approve(c, b.workflowId);
    await P.post(c.token, `/accounting/bills/${b.id}/post`).expect(200);
    const range = { from: `${YEAR}-01-01`, to: TODAY };
    const unpaid = await report(c, 'cash-flow', range);
    expect([row(unpaid, 'investing'), row(unpaid, 'operating'), row(unpaid, 'adjustment')]).toEqual(
      [['0'], ['0'], [k(-300)]],
    );
    const p = (
      await P.post(c.token, '/accounting/supplier-payments', {
        contactId: s,
        paymentDate: TODAY,
        method: 'bank_transfer',
        amount: k(200),
        allocations: [{ billId: b.id, amount: k(200) }],
      }).expect(201)
    ).body;
    await approve(c, p.workflowId);
    await P.post(c.token, `/accounting/supplier-payments/${p.id}/post`).expect(200);
    for (const method of ['direct', 'indirect']) {
      const cf = await report(c, 'cash-flow', { ...range, method });
      expect([row(cf, 'investing'), row(cf, 'operating'), row(cf, 'closingCash')]).toEqual([
        [k(-150)],
        [k(-50)],
        [k(-200)],
      ]);
    }
  });
});

const approve = async (c: Co, workflowId: string | null) => {
  if (!workflowId) return;
  await P.post(c.token, `/workflow/instances/${workflowId}/submit`).expect(200);
  await P.post(c.token, `/workflow/instances/${workflowId}/approve`).expect(200);
};

describe('registers against the books', () => {
  it('agree through a sale, and show a difference when the books are changed by hand', async () => {
    const c = await company('Registers');
    await invoice(c, {
      lines: [{ description: 'Goods', quantity: '1', unitPrice: k(1_000), taxRateBp: 0 }],
    });
    const checks = async () =>
      (await P.get(c.token, '/accounting/control-checks').expect(200)).body;
    expect(await checks()).toMatchObject({
      differences: 0,
      checks: [{ key: 'receivables', ledger: k(1_000), records: k(1_000), agrees: true }],
    });
    await move(c, TODAY, 'manual_journal', '1201', '3101', 50);
    expect(await checks()).toMatchObject({
      differences: 1,
      checks: [{ key: 'receivables', difference: k(50), agrees: false }],
    });
    await P.get(c.token, '/accounting/control-checks?format=xlsx').expect(200);
  });
});

describe('journals', () => {
  const lines = async (c: Co, naira = 100) => [
    { accountId: await accountOf(c, '6201'), debit: k(naira) },
    { accountId: await accountOf(c, '2105'), credit: k(naira) },
  ];

  it('refuses the same journal twice unless it is meant', async () => {
    const c = await company('Twice');
    const body = { date: TODAY, memo: 'Rent accrued', type: 'J19', lines: await lines(c) };
    await P.post(c.token, '/accounting/journals', body).expect(201);
    expect((await P.post(c.token, '/accounting/journals', body)).body.code).toBe(
      'DUPLICATE_JOURNAL',
    );
    await P.post(c.token, '/accounting/journals', { ...body, allowDuplicate: true }).expect(201);
    const csv = `Reference,Date,Account Code,Debit,Credit\nR1,${TODAY},6201,100,\nR1,${TODAY},2105,,100\n`;
    const seen = await P.post(c.token, '/accounting/imports/journals', { csv, commit: false });
    expect(seen.body.rows[0]).toMatchObject({ status: 'invalid' });
    expect(seen.body.rows[0].reason).toContain('already in JE-');
  });

  it('makes one journal for each date, as drafts to review', async () => {
    const c = await company('Recurring');
    const first = `${YEAR}-10-31`;
    const t = (
      await P.post(c.token, '/accounting/journal-templates', {
        name: 'Rent',
        memo: 'Monthly rent',
        type: 'J19',
        lines: await lines(c),
        frequency: 'monthly',
        firstDate: first,
        endDate: `${YEAR}-11-30`,
      }).expect(201)
    ).body;
    const run = async () =>
      (await P.post(c.token, '/accounting/journal-templates/run-due').expect(200)).body;
    const expected = [first, `${YEAR}-11-30`].filter((x) => x <= TODAY).length;
    expect(await run()).toMatchObject({ created: expected, posted: 0, problems: [] });
    expect((await run()).created).toBe(0);
    const [seen] = (await P.get(c.token, '/accounting/journal-templates').expect(200)).body
      .templates;
    expect(seen.runs).toHaveLength(expected);
    if (expected) expect(seen.runs.every((r: any) => r.state === 'draft')).toBe(true);
    if (expected === 2) expect(seen.nextDate).toBeNull();
    // used by hand as well
    await P.post(c.token, `/accounting/journal-templates/${t.id}/use`, { date: TODAY }).expect(201);
  });

  it('posts by itself only when an approver allowed it, and says why when it cannot', async () => {
    const c = await company('By Itself');
    const accountant = await member(c, 'accountant');
    const period = await lastYearPeriod(c);
    const body = {
      name: 'Rent',
      memo: 'Monthly rent',
      type: 'J19',
      lines: await lines(c),
      frequency: 'monthly',
      firstDate: d('11-30'),
      endDate: d('12-31'),
    };
    const t = (await P.post(accountant, '/accounting/journal-templates', body).expect(201)).body;
    const self = await P.post(accountant, `/accounting/journal-templates/${t.id}/allow-posting`, {
      allow: true,
    });
    expect(self.status).toBe(403);
    await P.post(c.token, `/accounting/journal-templates/${t.id}/allow-posting`, {
      allow: true,
    }).expect(200);
    // as the scheduled job runs it, with nobody signed in
    expect(await P.app.get(JournalTemplatesService).runDue(c.id, true)).toEqual({
      created: 2,
      posted: 2,
      problems: [],
    });
    expect((await report(c, 'profit-and-loss', YEAR_RANGE)).netProfit).toBe(k(-200));

    // changing it takes the permission away; a closed period leaves a draft and the reason
    const again = (
      await P.http
        .put(`/accounting/journal-templates/${t.id}`)
        .set({ Authorization: `Bearer ${accountant}` })
        .send({ ...body, name: 'Rent 2', firstDate: d('12-15') })
        .expect(200)
    ).body;
    expect(again).toMatchObject({ postsItself: false });
    const t2 = (
      await P.post(accountant, '/accounting/journal-templates', {
        ...body,
        name: 'Late',
        firstDate: d('12-20'),
      }).expect(201)
    ).body;
    await P.post(c.token, `/accounting/journal-templates/${t2.id}/allow-posting`, {
      allow: true,
    }).expect(200);
    await P.asBusiness(c.id, (tx) =>
      tx.query(`UPDATE fiscal_periods SET status='closed' WHERE id=$1`, [period]),
    );
    const r = await P.app.get(JournalTemplatesService).runDue(c.id, true);
    expect(r).toMatchObject({ created: 1, posted: 0 });
    const late = (
      await P.get(c.token, '/accounting/journal-templates').expect(200)
    ).body.templates.find((x: any) => x.id === t2.id);
    expect(late.runs[0]).toMatchObject({ state: 'draft' });
    expect(late.runs[0].problem).toContain('closed');
  });
});

describe('a project', () => {
  it('has its own profit and loss, from the documents that name it', async () => {
    const c = await company('Projects');
    const project = randomUUID();
    await P.asBusiness(c.id, (tx) =>
      tx.query(
        `INSERT INTO projects (id, tenant_id, code, name, start_date, budget) VALUES ($1,$2,'P1','Borehole',$3,100)`,
        [project, c.id, `${YEAR}-01-01`],
      ),
    );
    const line = { description: 'Work', quantity: '1', unitPrice: k(700), taxRateBp: 0 };
    await invoice(c, { projectId: project, lines: [line] });
    await invoice(c, { lines: [line] });
    const q = { from: `${YEAR}-01-01`, to: TODAY };
    expect((await report(c, 'profit-and-loss', { ...q, projectId: project })).netProfit).toBe(
      k(700),
    );
    expect((await report(c, 'profit-and-loss', q)).netProfit).toBe(k(1_400));
    const cash = await P.get(
      c.token,
      `/accounting/reports/profit-and-loss?basis=cash&projectId=${project}`,
    );
    expect(cash.body.code).toBe('FILTER_NEEDS_ACCRUAL');
  });
});
