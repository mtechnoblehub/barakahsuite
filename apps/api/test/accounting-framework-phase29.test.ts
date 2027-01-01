import { describe, expect, it } from 'vitest';
import { FORECAST_PRESETS } from '@barakah/contracts';
import { type Flow, project } from '../src/accounting/cash-forecast.service.js';
import {
  accountId,
  agrees,
  auth,
  bill,
  company,
  type Co,
  customer,
  member,
  P,
  postJournal,
  sale,
  supplier,
  TODAY,
} from './framework-helpers.js';

// Phase 29: statements laid out as each framework asks, the records behind them, segments, associates and other
// currencies in the group, budget commitments, and the cash forecast by date.

const code = (c: Co, x: string) => accountId(c, `code = '${x}'`);
const day = (n: number) => new Date(Date.parse(TODAY) + n * 86_400_000).toISOString().slice(0, 10);
const errorCode = (r: { body: { error?: { code?: string }; code?: string } }) =>
  r.body.error?.code ?? r.body.code;
const del = (c: Co, path: string) => P.http.delete(path).set(auth(c.token));
interface Line {
  code: string;
  debit?: string;
  credit?: string;
  [k: string]: unknown;
}
const journal = async (c: Co, type: string, lines: Line[]) =>
  postJournal(c, {
    date: TODAY,
    memo: 'For the test',
    type,
    lines: await Promise.all(
      lines.map(async ({ code: x, ...l }) => ({ accountId: await code(c, x), ...l })),
    ),
  });
const cashSale = (c: Co, kobo: string, over: object = {}) =>
  journal(c, 'J03', [
    { code: '1103', debit: kobo, ...over },
    { code: '4101', credit: kobo, ...over },
  ]);
type Rows = Array<{ key?: string; label: string; amounts?: string[] }>;
const row = (rows: Rows, key: string) => rows.find((r) => r.key === key)?.amounts;
const pl = async (c: Co) =>
  (await P.get(c.token, '/accounting/reports/profit-and-loss').expect(200)).body;
const framework = (c: Co, key: string) =>
  P.asBusiness(c.id, (tx) => tx.query(`UPDATE tenant_settings SET accounting_framework=$1`, [key]));
const project1 = async (c: Co, name: string) =>
  P.asBusiness(
    c.id,
    async (tx) =>
      (
        await tx.query(
          `INSERT INTO departments (id, tenant_id, name) VALUES (gen_random_uuid(), $1, $2) RETURNING id`,
          [c.id, name],
        )
      ).rows[0].id as string,
  );

describe('statements laid out for the framework', () => {
  it('moves the lines, never the profit', async () => {
    const c = await company('P29-Layout');
    await cashSale(c, '1000000');
    await journal(c, 'J26', [
      { code: '1103', debit: '200000' },
      { code: '7101', credit: '200000' },
    ]);
    const seen: Record<string, Rows> = {};
    for (const f of ['simplified_cash', 'ifrs_sme_2027', 'ifrs_18', 'aaoifi']) {
      await framework(c, f);
      const r = (
        await P.get(c.token, '/accounting/reports/profit-and-loss?basis=accrual').expect(200)
      ).body;
      expect(r.netProfit).toBe('1200000');
      expect(r.framework.key).toBe(f);
      seen[f] = r.rows;
      const bs = (await P.get(c.token, '/accounting/reports/balance-sheet').expect(200)).body;
      expect(bs.balanced).toBe(true);
    }
    expect(row(seen.ifrs_18!, 'investing')).toEqual(['200000']);
    expect(row(seen.ifrs_18!, 'operatingProfit')).toEqual(['1000000']);
    expect(row(seen.ifrs_18!, 'beforeFinancing')).toEqual(['1200000']);
    expect(row(seen.ifrs_sme_2027!, 'beforeFinancing')).toBeUndefined();
    expect(seen.aaoifi!.at(-1)!.label).toBe('Net income');
    const notes = (await P.get(c.token, '/accounting/reports/notes').expect(200)).body;
    const wanted = notes.disclosures.map((d: { key: string }) => d.key);
    expect(wanted).toEqual(expect.arrayContaining(['shariah', 'going_concern', 'risks']));
    expect(wanted).not.toContain('segments');
  });
});

describe('going concern', () => {
  it('warns from the books, is concluded by one person and approved by another', async () => {
    const c = await company('P29-Concern');
    await journal(c, 'J03', [
      { code: '6101', debit: '500000' },
      { code: '1103', credit: '500000' },
    ]);
    const { yearEnd } = (await P.get(c.token, '/accounting/reporting/year-end').expect(200)).body;
    const found = (
      await P.get(
        c.token,
        `/accounting/reporting/going-concern/indicators?yearEnd=${yearEnd}`,
      ).expect(200)
    ).body.indicators as Array<{ key: string; warns: boolean }>;
    expect(found.filter((x) => x.warns).map((x) => x.key)).toEqual(
      expect.arrayContaining(['profit', 'operating_cash', 'equity']),
    );
    const other = await member(c, 'accountant');
    const body = {
      yearEnd,
      conclusion: 'material_uncertainty',
      coversUntil: `${Number(yearEnd.slice(0, 4)) + 1}${yearEnd.slice(4)}`,
      basis: 'The owner has promised to put in more money.',
      plans: 'Raise prices and cut the second shop.',
    };
    const short = await P.post(c.token, '/accounting/reporting/going-concern', {
      ...body,
      coversUntil: day(400) < yearEnd ? yearEnd : `${yearEnd.slice(0, 4)}-12-31`,
    });
    expect(short.status).toBe(422);
    const asked = (await P.post(c.token, '/accounting/reporting/going-concern', body).expect(201))
      .body;
    expect(asked.approval).toBe('requested');
    const before = (await P.get(c.token, '/accounting/reports/notes').expect(200)).body;
    expect(before.goingConcern).toBeNull();
    await P.post(other, `/accounting/posting-requests/${asked.requestId}/decide`, {
      decision: 'approved',
    }).expect(200);
    const after = (await P.get(c.token, '/accounting/reports/notes').expect(200)).body;
    expect(after.goingConcern).toMatchObject({ conclusion: 'material_uncertainty' });
    expect(after.disclosures.find((d: { key: string }) => d.key === 'going_concern').done).toBe(
      true,
    );
  });
});

describe('segments and parts being given up', () => {
  it('adds up to the business, and shows a part given up as one line after tax', async () => {
    const c = await company('P29-Segments');
    const [shop, farm] = [await project1(c, 'Shop'), await project1(c, 'Farm')];
    await cashSale(c, '900000', { departmentId: shop });
    await cashSale(c, '100000', { departmentId: farm });
    await cashSale(c, '50000');
    await journal(c, 'J03', [
      { code: '6101', debit: '300000', departmentId: farm },
      { code: '1103', credit: '300000', departmentId: farm },
    ]);
    const s = (await P.get(c.token, '/accounting/reporting/segments?by=department').expect(200))
      .body;
    const by = Object.fromEntries(s.segments.map((x: { name: string }) => [x.name, x]));
    expect(by.Shop).toMatchObject({ revenue: '900000', result: '900000', reportable: true });
    expect(by.Farm).toMatchObject({ revenue: '100000', result: '-200000', reportable: true });
    expect(s.unassigned.revenue).toBe('50000');
    expect(s.total).toMatchObject({ revenue: '1050000', netProfit: '750000' });
    const x = await P.http
      .get('/accounting/reporting/segments?by=department&format=xlsx')
      .set(auth(c.token));
    expect(x.status).toBe(200);

    const made = (
      await P.post(c.token, '/accounting/reporting/discontinued', {
        name: 'The farm',
        dimension: 'department',
        refId: farm,
        classifiedOn: TODAY,
        reason: 'Sold to a neighbour',
      }).expect(201)
    ).body;
    const r = await pl(c);
    expect(r.netProfit).toBe('750000');
    expect(r.discontinued).toEqual({
      names: ['The farm'],
      amount: '-200000',
      continuing: '950000',
    });
    expect(row(r.rows, 'netRevenue')).toEqual(['950000']);
    const again = await P.post(c.token, '/accounting/reporting/discontinued', {
      name: 'Again',
      dimension: 'department',
      refId: farm,
      classifiedOn: TODAY,
      reason: 'Twice',
    });
    expect(errorCode(again)).toBe('ALREADY_DISCONTINUED');
    const id =
      made.id ??
      (await P.get(c.token, '/accounting/reporting/discontinued').expect(200)).body.operations[0]
        .id;
    await P.post(c.token, `/accounting/reporting/discontinued/${id}/withdraw`, {
      reason: 'The sale fell through',
    }).expect(200);
    expect((await pl(c)).discontinued).toBeNull();
    await agrees(c);
  });
});

describe('earnings per share', () => {
  it('divides profit by the shares out, and again with the options taken up', async () => {
    const c = await company('P29-Shares');
    await cashSale(c, '1000000');
    const add = (body: object) => P.post(c.token, '/accounting/reporting/shares/events', body);
    await add({ kind: 'issue', date: '2020-01-01', shares: '1000' }).expect(201);
    await add({ kind: 'bonus', date: TODAY, ratioNew: 1, ratioOld: 1 }).expect(201);
    expect(errorCode(await add({ kind: 'buyback', date: '2020-02-01', shares: '1001' }))).toBe(
      'TOO_MANY_BOUGHT_BACK',
    );
    await P.post(c.token, '/accounting/reporting/shares/potential', {
      name: 'Staff options',
      extraShares: '2000',
      from: '2020-01-01',
    }).expect(201);
    const s = (await P.get(c.token, '/accounting/reporting/shares').expect(200)).body;
    expect(s).toMatchObject({
      averageShares: '2000',
      dilutedShares: '4000',
      basic: '50000',
      diluted: '25000',
      diluting: ['Staff options'],
    });
    const less = (
      await P.get(c.token, '/accounting/reporting/shares?preferenceKobo=200000').expect(200)
    ).body;
    expect(less.basic).toBe('40000');
    await del(c, `/accounting/reporting/shares/potential/${s.potential[0].id}`).expect(200);
  });
});

describe('group statements', () => {
  const join = async (parent: Co, child: Co, ownershipBp: number, ownedFrom?: string) => {
    const x = (await P.post(child.token, '/accounting/group/code', {}).expect(201)).body.code;
    return P.post(parent.token, '/accounting/group/companies', {
      code: x,
      ownershipBp,
      ...(ownedFrom ? { ownedFrom } : {}),
    });
  };
  const statements = async (c: Co, q = '') =>
    (await P.get(c.token, `/accounting/group/statements${q}`).expect(200)).body;

  it('adds an associate’s share of profit to profit and to the investment', async () => {
    const [parent, assoc] = [await company('P29-Parent'), await company('P29-Assoc')];
    await cashSale(parent, '1000000');
    await cashSale(assoc, '500000');
    await join(parent, assoc, 3000).then((r) => expect(r.status).toBe(201));
    // a dividend received is profit already counted, so it lowers the investment
    const contactId = await customer(parent);
    await P.http
      .put('/accounting/group/contacts')
      .set(auth(parent.token))
      .send({ contactId, companyId: assoc.id })
      .expect(200);
    await journal(parent, 'J26', [
      { code: '1103', debit: '60000', contactId },
      { code: '7101', credit: '60000', contactId },
    ]);
    const g = await statements(parent);
    expect(g.balanced).toBe(true);
    expect(g.associates[0]).toMatchObject({
      netProfitKobo: '500000',
      shareOfProfitKobo: '150000',
      dividendsKobo: '60000',
      addedToInvestmentKobo: '90000',
    });
    expect(row(g.profitAndLoss, 'netProfit')!.at(-1)).toBe('1150000');
    expect(row(g.balanceSheet, 'assets')!.at(-1)).toBe('1150000');
  });

  it('counts nothing from before the share was bought', async () => {
    const [parent, assoc] = [await company('P29-Late'), await company('P29-LateAssoc')];
    await cashSale(parent, '100000');
    const r = await join(parent, assoc, 3000, day(1));
    expect(errorCode(r)).toBe('DATE_IN_FUTURE');
  });

  it('shows them in another currency, with the gap between the rates in a reserve', async () => {
    const c = await company('P29-Dollar');
    await journal(c, 'J26', [
      { code: '1103', debit: '3000000' },
      { code: '3101', credit: '3000000' },
    ]);
    await cashSale(c, '1200000');
    const none = await P.get(c.token, '/accounting/group/statements');
    expect(errorCode(none)).toBe('NO_COMPANIES');
    const g = await statements(c, '?currency=USD&closing=1500&average=1200&opening=1000');
    // 42,000 naira at 1,500 is 28 dollars; capital 30 and profit 10 make 40, so 12 were lost to the rate
    expect(row(g.profitAndLoss, 'netProfit')!.at(-1)).toBe('1000');
    expect(row(g.balanceSheet, 'assets')!.at(-1)).toBe('2800');
    expect(row(g.balanceSheet, 'equity')!.at(-1)).toBe('2800');
    expect(g.translation.reserve.at(-1)).toBe('-1200');
    expect(g.balanced).toBe(true);
    const cash = (k: string) => BigInt(row(g.cashFlow, k)!.at(-1)!);
    expect(cash('closingCash')).toBe(2800n);
    expect(cash('operating') + cash('investing') + cash('financing') + cash('exchange')).toBe(
      cash('netChange'),
    );
    const missing = await P.get(c.token, '/accounting/group/statements?currency=KES');
    expect(errorCode(missing)).toBe('RATE_REQUIRED');
  });
});

describe('budget commitments', () => {
  it('holds an approved request against its budget until it is paid', async () => {
    const c = await company('P29-Budget');
    const dep = await project1(c, 'Works');
    const account = await code(c, '6101');
    const period = (
      await P.post(c.token, '/budgeting/periods', {
        name: 'This month',
        startDate: TODAY,
        endDate: day(40),
      }).expect(201)
    ).body.id;
    await P.post(c.token, '/budgeting/budgets', {
      periodId: period,
      departmentId: dep,
      accountId: account,
      categoryLabel: 'Repairs',
      budgetAmountKobo: '1000000',
    }).expect(201);
    const ask = async (over: object) => {
      const r = (
        await P.post(await member(c, 'accountant'), '/accounting/requisitions', {
          title: 'Fix the roof',
          amount: '300000',
          departmentId: dep,
          neededBy: day(5),
          ...over,
        }).expect(201)
      ).body;
      await P.asBusiness(c.id, (tx) =>
        tx.query(`UPDATE workflow_instances SET state='approved' WHERE id=$1`, [r.workflowId]),
      );
      return r;
    };
    const summary = async () =>
      (await P.get(c.token, `/budgeting/summary?periodId=${period}`).expect(200)).body;
    const r = await ask({ accountId: account });
    expect(r.account.id).toBe(account);
    await ask({ title: 'No account' });
    let s = await summary();
    expect(s.budgets[0]).toMatchObject({
      committed_amount_kobo: '300000',
      actual_amount_kobo: '0',
      available_kobo: '700000',
    });
    expect(s.unbudgetedCommitments.map((x: { title: string }) => x.title)).toEqual(['No account']);
    await P.post(c.token, `/accounting/requisitions/${r.id}/pay`, {
      accountId: account,
      method: 'cash',
      paidDate: TODAY,
    }).expect(200);
    s = await summary();
    expect(s.budgets[0]).toMatchObject({
      committed_amount_kobo: '0',
      actual_amount_kobo: '300000',
      available_kobo: '700000',
    });
  });
});

describe('cash forecast by date', () => {
  it('moves late money and grows only costs still to come', () => {
    const flow = (source: Flow['source'], due: string, amount: bigint, direction: 'in' | 'out') =>
      ({ source, label: source, due, amount, direction }) as Flow;
    const flows = [
      flow('invoices', '2026-12-01', 1000n, 'in'),
      flow('bills', '2027-01-04', 500n, 'out'),
      flow('payroll', '2027-01-28', 1000n, 'out'),
    ];
    const run = (k: string) => project(flows, 100n, '2027-01-01', 13, FORECAST_PRESETS[k]!);
    const expected = run('expected');
    expect(expected.weeks[0]).toMatchObject({ in: 1000n, out: 500n, cash: 600n });
    expect(expected.closing).toBe(-400n);
    expect(expected.runsOut).toBe('2027-01-22');
    const hard = run('hard');
    expect(hard.weeks[0]!.cash).toBe(-400n);
    expect(hard.closing).toBe(100n + 800n - 500n - 1100n);
    expect(hard.lowest).toEqual({ cash: -1500n, week: '2027-01-22' });
  });

  it('reads the books, the schedules and what was added by hand', async () => {
    const c = await company('P29-Cash');
    await cashSale(c, '1000000');
    const contactId = await customer(c);
    await sale(c, contactId, '2000');
    await bill(c, await supplier(c), { accountId: await code(c, '6101'), unitPrice: '50000' });
    await P.post(c.token, '/accounting/reporting/cash-forecast/items', {
      label: 'School fees',
      direction: 'out',
      amountKobo: '100000',
      dueDate: day(3),
      repeats: 'monthly',
      untilDate: day(40),
    }).expect(201);
    const s = (
      await P.post(c.token, '/accounting/reporting/cash-forecast/scenarios', {
        name: 'Half pay',
        collectBp: 5000,
        collectLate: 7,
        payLate: 0,
        costsBp: 0,
      }).expect(201)
    ).body;
    const read = async (q = '') =>
      (await P.get(c.token, `/accounting/reporting/cash-forecast${q}`).expect(200)).body;
    const f = await read();
    expect(f.weeks).toHaveLength(13);
    expect(f.openingKobo).toBe('1000000');
    expect(f.closingKobo).toBe(String(1_000_000 + 200_000 - 50_000 - 200_000));
    const half = await read(`?scenarioId=${s.id}`);
    expect(half.closingKobo).toBe(String(1_000_000 + 100_000 - 50_000 - 200_000));
    await del(c, `/accounting/reporting/cash-forecast/items/${f.items[0].id}`).expect(200);
    expect((await read()).closingKobo).toBe('1150000');
  });
});
