import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { lagosDate } from '../src/accounting/sales.service.js';
import { TokenService } from '../src/auth/token.service.js';
import type { PostingLine } from '../src/core/ledger/domain/posting.js';
import { PostingEngine } from '../src/core/ledger/posting.engine.js';
import { DbService } from '../src/db/db.service.js';
import { liveSession } from './helpers.js';
import { bootPlatform, PASSWORD, type Platform } from './platform-helpers.js';

// The management accounting framework, phase 7: the acceptance tests (section 18) that no earlier phase proves,
// named by their number in the specification. docs/accounting-acceptance.md lists all forty and where each is proved.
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

describe('one business, every register (AT01 to AT07, AT17, AT19, AT20)', () => {
  it('agrees with its books after sales, returns, stock, payroll, card money and equipment', async () => {
    const c = await company('Whole');
    await journal(c, '1103', '3101', 1_000_000, { type: 'J02' });

    // AT02, AT03: stock bought on credit, part paid
    const s = await supplier(c);
    const id = await item(c);
    const b = await bill(c, s, {
      itemId: id,
      accountId: await accountOf(c, '1301'),
      quantity: '20',
      unitPrice: k(300),
    });
    await pay(c, s, { amount: k(5_000), allocations: [{ billId: b.id, amount: k(4_000) }] });

    // AT01: a sale part paid ahead, and goods that come back
    const who = await customer(c);
    await receive(c, who, k(1_000));
    const inv = await invoice(c, { contactId: who, lines: [rice(id, '6')] });
    const cn = (
      await P.post(c.token, '/accounting/credit-notes', {
        invoiceId: inv.id,
        issueDate: TODAY,
        reason: 'Returned',
        lines: [{ ...rice(id, '1'), returned: true }],
      }).expect(201)
    ).body;
    await P.post(c.token, `/accounting/credit-notes/${cn.id}/issue`).expect(200);

    // AT06: card money paid out less a fee
    const card = await receive(c, who, k(500), { method: 'pos' });
    await P.post(c.token, '/accounting/settlements', {
      channel: 'pos',
      receiptIds: [card.id],
      date: TODAY,
      received: k(490),
    }).expect(201);

    // AT07: equipment and its depreciation
    const cats = (await P.get(c.token, '/assets/categories').expect(200)).body.categories;
    await P.post(c.token, '/assets', {
      code: 'FA-1',
      name: 'Laptop',
      categoryId: cats.find((x: any) => x.code === 'IT').id,
      purchaseDate: TODAY,
      purchaseCost: k(36_000),
      postCapitalisation: true,
    }).expect(201);
    const month = { periodYear: Number(YEAR), periodMonth: Number(TODAY.slice(5, 7)) };
    await P.post(c.token, '/assets/depreciation-runs', month).expect(200);

    // AT04: salaries owed, then paid
    const basic = (await P.get(c.token, '/payroll/components').expect(200)).body.components.find(
      (x: any) => x.code === 'BASIC',
    );
    const structure = (
      await P.post(c.token, '/payroll/structures', {
        name: 'Staff',
        lines: [{ componentId: basic.id, sortOrder: 0 }],
      }).expect(201)
    ).body;
    const emp = (
      await P.post(c.token, '/hr/employees', {
        staffNo: 'S-1',
        fullName: 'Musa Abdullahi',
        email: 'musa@example.ng',
        phone: '08031112222',
        hireDate: '2025-01-01',
      }).expect(201)
    ).body;
    await P.post(c.token, '/payroll/assignments', {
      employeeId: emp.id,
      structureId: structure.id,
      baseSalary: k(200_000),
      effectiveFrom: '2025-01-01',
    }).expect(201);
    const run = (await P.post(c.token, '/payroll/runs', month).expect(201)).body;
    await P.post(c.token, `/payroll/runs/${run.id}/submit`).expect(200);
    await P.post(c.token, `/payroll/runs/${run.id}/approve`).expect(200);

    const agree = async () => {
      const r = (await P.get(c.token, '/accounting/control-checks').expect(200)).body;
      expect(r.checks.filter((x: any) => !x.agrees)).toEqual([]);
      return r.checks.map((x: any) => x.key) as string[];
    };
    expect((await agree()).length).toBeGreaterThanOrEqual(5);
    await P.post(c.token, `/payroll/runs/${run.id}/pay`, { reference: 'NIP-1' }).expect(200);
    await agree();

    // AT17, AT19, AT20
    expect(await trial(c)).toBe('0');
    const tb = await report(c, 'trial-balance', { from: RANGE.from, asOf: TODAY });
    expect(tb.balanced).toBe(true);
    const bs = await report(c, 'balance-sheet', { asOf: TODAY });
    expect(bs.balanced).toBe(true);
    const cash = await P.asBusiness(
      c.id,
      async (tx) =>
        (
          await tx.query(
            `SELECT SUM(jl.debit - jl.credit)::text AS v FROM journal_lines jl JOIN accounts a ON a.id = jl.account_id WHERE a.subtype IN ('cash','bank')`,
          )
        ).rows[0].v as string,
    );
    expect(row(await report(c, 'cash-flow', RANGE), 'closingCash')).toEqual([cash]);
  });
});

describe('what is not a sale (AT14, AT18, AT26, AT29, AT38)', () => {
  it('money put in, borrowed, saved by members, drawn or moved never touches profit', async () => {
    const c = await company('No Sales');
    await journal(c, '1103', '3101', 500);
    await move(c, TODAY, 'manual_journal', '1103', '2301', 300);
    const saver = await P.post(c.token, '/accounting/cooperative/members', {
      person: { name: 'Saver' },
      joinedOn: TODAY,
    }).expect(201);
    await P.post(c.token, '/accounting/cooperative/payments', {
      memberId: saver.body.id,
      kind: 'savings',
      amount: k(200),
      date: TODAY,
      method: 'cash',
    }).expect(201);
    await journal(c, '3106', '1103', 50); // the owner's own shopping
    const ids = [await accountOf(c, '1103'), await accountOf(c, '1105')];
    await P.post(c.token, '/accounting/transfers', {
      fromAccountId: ids[0],
      toAccountId: ids[1],
      amount: k(100),
      date: TODAY,
    }).expect(201);

    expect(await profit(c)).toBe('0');
    const cf = await report(c, 'cash-flow', RANGE);
    expect([row(cf, 'operating'), row(cf, 'financing'), row(cf, 'closingCash')]).toEqual([
      ['0'],
      [k(950)],
      [k(950)],
    ]);
  });

  it('a customer’s deposit is owed to them, not sold', async () => {
    const c = await company('Deposit');
    await receive(c, await customer(c), k(700));
    expect(await balance(c, 'CUSTOMER_ADVANCES')).toBe(-N(700));
    expect(await profit(c)).toBe('0');
  });
});

describe('a sale paid for in a later period (AT27)', () => {
  it('is revenue when made, a receivable until paid, and cash when paid', async () => {
    const c = await company('Later');
    await lastYearPeriod(c);
    const who = await customer(c);
    await invoice(c, {
      contactId: who,
      issueDate: d('12-20'),
      dueDate: TODAY,
      lines: [{ description: 'Goods', quantity: '1', unitPrice: k(900), taxRateBp: 0 }],
    });
    await receive(c, who, k(900));
    const last = { from: d('01-01'), to: d('12-31') };
    expect([await profit(c, last), await profit(c)]).toEqual([k(900), '0']);
    const flows = [await report(c, 'cash-flow', last), await report(c, 'cash-flow', RANGE)];
    expect(flows.map((f) => row(f, 'operating'))).toEqual([['0'], [k(900)]]);
    const bs = await report(c, 'balance-sheet', { asOf: d('12-31') });
    expect(JSON.stringify(bs)).toContain(k(900));
  });
});

describe('a sale written down as capital (AT30)', () => {
  it('balances, but is put in front of a person with the invoice it probably pays', async () => {
    const c = await company('Miscoded');
    const inv = await invoice(c, {
      lines: [{ description: 'Goods', quantity: '1', unitPrice: k(800), taxRateBp: 0 }],
    });
    const wrong = await journal(c, '1103', '3101', 800);
    const right = await journal(c, '1103', '3101', 5_000);
    await journal(c, '1103', '3101', 9_000, { type: 'J02' }); // opening balances are not in question
    expect(await trial(c)).toBe('0');

    const list = await reviews(c);
    expect(list).toHaveLength(2);
    const hit = list.find((e: any) => e.amount === k(800));
    expect(hit).toMatchObject({ kind: 'capital', invoices: [inv.number] });
    expect(hit.account).toContain('3101');
    expect(list.find((e: any) => e.amount === k(5_000)).invoices).toEqual([]);

    // the closing checklist asks too
    const period = (await P.get(c.token, '/accounting/fiscal-years').expect(200)).body;
    const pid = await P.asBusiness(
      c.id,
      async (tx) =>
        (
          await tx.query(
            `SELECT id FROM fiscal_periods WHERE $1::date BETWEEN start_date AND end_date`,
            [TODAY],
          )
        ).rows[0].id as string,
    );
    expect(period).toBeTruthy();
    const asked = async () =>
      JSON.stringify(
        (await P.get(c.token, `/accounting/fiscal-years/${pid}/checklist`).expect(200)).body,
      );
    expect(await asked()).toContain('2 entries put money received');

    // only an approver may say an entry is right, and it is asked about once
    const read = await member(c, 'read_only');
    const good = list.find((e: any) => e.amount === k(5_000)).entryId;
    await P.post(read, `/accounting/entry-reviews/${good}`, {}).expect(403);
    await P.post(c.token, `/accounting/entry-reviews/${good}`, { note: 'New capital' }).expect(200);
    await P.post(c.token, `/accounting/entry-reviews/${good}`, {}).expect(404);
    expect(await reviews(c)).toHaveLength(1);

    // reversing the wrong one settles it
    const back = (
      await P.post(c.token, `/accounting/journal-entries/${hit.entryId}/reverse`, {
        reason: 'It was a sale',
      }).expect(201)
    ).body;
    await approve(c, back.workflowId ?? back.journal?.workflowId);
    await P.post(c.token, `/accounting/journals/${back.id ?? back.journal?.id}/post`).expect(200);
    expect(await reviews(c)).toHaveLength(0);
    expect(await asked()).toContain('Nothing is waiting to be checked');
    expect([wrong, right].every(Boolean)).toBe(true);
  });

  it('another business cannot see or confirm it', async () => {
    const [a, b] = [await company('Mine'), await company('Theirs')];
    await journal(a, '1103', '3101', 10);
    const [e] = await reviews(a);
    expect(await reviews(b)).toEqual([]);
    await P.post(b.token, `/accounting/entry-reviews/${e.entryId}`, {}).expect(404);
  });
});

describe('a bank statement line recorded in the wrong account (AT05, AT36)', () => {
  const setup = async (name: string) => {
    const c = await company(name);
    const bank = (
      await P.post(c.token, '/accounting/bank-accounts', { name: `GTB ${name}` }).expect(201)
    ).body;
    await P.post(c.token, `/accounting/bank-accounts/${bank.id}/statements`, {
      rows: [{ date: TODAY, description: 'Transfer in', amount: k(400) }],
    }).expect(201);
    const lines = async () =>
      (await P.get(c.token, `/accounting/bank-accounts/${bank.id}/statement-lines`).expect(200))
        .body.lines;
    const book = async (code: string) =>
      P.post(c.token, `/accounting/statement-lines/${(await lines())[0].id}/book`, {
        accountId: await accountOf(c, code),
      });
    const entryId = () =>
      P.asBusiness(
        c.id,
        async (tx) =>
          (await tx.query(`SELECT booked_entry_id AS id FROM bank_statement_lines`)).rows[0]
            .id as string,
      );
    const ledger = async () =>
      (await P.get(c.token, `/accounting/bank-accounts/${bank.id}/ledger-lines`).expect(200)).body
        .lines;
    return { c, bank, lines, book, entryId, ledger };
  };
  const reverse = (c: Co, entryId: string) =>
    P.post(c.token, `/accounting/journal-entries/${entryId}/reverse`, { reason: 'Wrong account' });

  it('is reversed, and the line can be recorded again in the right one', async () => {
    const { c, lines, book, entryId, ledger } = await setup('Again');
    await book('3101').then((r) => expect(r.status).toBe(200));
    expect(await reviews(c)).toHaveLength(1);
    const first = await entryId();
    const seen = (await P.get(c.token, `/accounting/journal-entries/${first}`).expect(200)).body;
    expect(seen.reversible).toBe(true);

    const back = (await reverse(c, first).expect(201)).body;
    await approve(c, back.workflowId ?? back.journal?.workflowId);
    await P.post(c.token, `/accounting/journals/${back.id ?? back.journal?.id}/post`).expect(200);
    expect((await lines())[0].matched ?? null).toBeNull();
    expect(await ledger()).toEqual([]); // the pair undoes itself and is not offered for matching
    expect(await reviews(c)).toHaveLength(0);

    await book('7106').then((r) => expect(r.status).toBe(200));
    expect(await entryId()).not.toBe(first);
    expect((await balances(c)).OWNER_CAPITAL).toBe('0');
    expect(await profit(c)).toBe(k(400));
    expect(await trial(c)).toBe('0');
  });

  it('is left alone once that day is reconciled', async () => {
    const { c, bank, book, entryId } = await setup('Reconciled');
    await book('3101').then((r) => expect(r.status).toBe(200));
    const r = (
      await P.post(c.token, `/accounting/bank-accounts/${bank.id}/reconciliations`, {
        asOf: TODAY,
        statementBalance: k(400),
      }).expect(201)
    ).body;
    await P.post(c.token, `/accounting/reconciliations/${r.id}/finish`).expect(200);
    const no = await reverse(c, await entryId());
    expect([no.status, no.body.code]).toEqual([409, 'PERIOD_RECONCILED']);
  });
});

describe('two businesses with the same references (AT24, AT40)', () => {
  it('keep their own books, and one cannot reach the other’s', async () => {
    const [a, b] = [await company('One'), await company('Two')];
    const lines = [{ description: 'Goods', quantity: '1', unitPrice: k(100), taxRateBp: 0 }];
    const [ia, ib] = [await invoice(a, { lines }), await invoice(b, { lines })];
    expect(ia.number).toBe(ib.number);
    const theirs = await P.asBusiness(
      b.id,
      async (tx) => (await tx.query(`SELECT id FROM journal_entries`)).rows[0].id as string,
    );
    const before = await balances(b);
    await P.get(a.token, `/accounting/journal-entries/${theirs}`).expect(404);
    await P.post(a.token, `/accounting/journal-entries/${theirs}/reverse`, {
      reason: 'Not mine',
    }).expect(404);
    await P.get(a.token, `/accounting/invoices/${ib.id}`).expect(404);
    // the same source in both is two entries, and a second go in either is still one
    const sourceId = randomUUID();
    const once = (c: Co) =>
      P.asBusiness(c.id, (tx) =>
        P.app.get(PostingEngine).post(tx as never, c.id, {
          entryDate: TODAY,
          sourceType: 'receipt',
          sourceId,
          currency: 'NGN',
          lines: [
            { accountCode: '1103', debit: 5n },
            { accountCode: '1105', credit: 5n },
          ],
        }),
      );
    const [x, y, z] = [await once(a), await once(b), await once(a)];
    expect([x.id === y.id, x.id === z.id]).toEqual([false, true]);
    expect((await balances(b)).AR_CONTROL).toBe(before.AR_CONTROL);
  });
});

describe('entries from outside (AT25)', () => {
  it('arrive as drafts, and reach the books only through the same checks', async () => {
    const c = await company('Robot');
    const key = async (scopes: string[]) =>
      (await P.post(c.token, '/org/developer/keys', { name: 'Assistant', scopes }).expect(201)).body
        .key as string;
    const k1 = await key(['invoices:read', 'contacts:write']);
    const k2 = await key(['invoices:read', 'invoices:write', 'contacts:write']);
    const who = (await P.post(k2, '/v1/contacts', { name: 'Buyer' }).expect(201)).body.id;
    const body = {
      contactId: who,
      issueDate: TODAY,
      lines: [{ description: 'Work', quantity: '1', unitPrice: k(50) }],
    };
    await P.post(k1, '/v1/invoices', body).expect(403);
    const draft = (await P.post(k2, '/v1/invoices', body).expect(201)).body;
    expect(await entries(c)).toBe(0);
    await P.post(k2, '/accounting/journals', {}).expect(403);
    await P.post(k1, `/v1/invoices/${draft.id}/issue`).expect(403);
    await P.post(k2, `/v1/invoices/${draft.id}/issue`).expect(200);
    expect(await entries(c)).toBe(1);
  });
});

describe('deliberate failures (AT16, AT21 to AT23 and the edge cases)', () => {
  it('an unbalanced journal is refused, and an approval cannot be skipped', async () => {
    const c = await company('Unbalanced');
    const lines = [
      { accountId: await accountOf(c, '6201'), debit: k(100) },
      { accountId: await accountOf(c, '1103'), credit: k(99) },
    ];
    const bad = await P.post(c.token, '/accounting/journals', { date: TODAY, memo: 'Off', lines });
    expect(bad.status).toBe(422);
    lines[1]!.credit = k(100);
    const j = (
      await P.post(c.token, '/accounting/journals', { date: TODAY, memo: 'Rent', lines }).expect(
        201,
      )
    ).body;
    expect((await P.post(c.token, `/accounting/journals/${j.id}/post`)).status).toBe(409);
    expect(await entries(c)).toBe(0);
  });

  it('a payment sent five times is one payment', async () => {
    const c = await company('Five');
    const who = await customer(c);
    const key = `pay-${randomUUID()}`;
    const send = () =>
      P.http
        .post('/accounting/receipts')
        .set(auth(c.token))
        .set('Idempotency-Key', key)
        .send({ contactId: who, receivedDate: TODAY, method: 'bank_transfer', amount: k(100) });
    const all = [await send(), await send(), await send(), await send(), await send()];
    expect(new Set(all.map((r) => r.body.id)).size).toBe(1);
    expect(await balance(c, 'BANK_DEFAULT')).toBe(N(100));
    expect(await entries(c)).toBe(1);
  });

  it('a posting cut off halfway leaves nothing, and going again records it once', async () => {
    const c = await company('Cut Off');
    const sourceId = randomUUID();
    const go = (fail: boolean) =>
      P.asBusiness(c.id, async (tx) => {
        await P.app.get(PostingEngine).post(tx as never, c.id, {
          entryDate: TODAY,
          sourceType: 'receipt',
          sourceId,
          currency: 'NGN',
          lines: [
            { accountCode: '1103', debit: 500n },
            { accountCode: '2108', credit: 500n },
          ],
        });
        if (fail) throw new Error('power cut');
      });
    await expect(go(true)).rejects.toThrow('power cut');
    expect(await entries(c)).toBe(0);
    await go(false);
    await go(false);
    expect([await entries(c), await balance(c, 'BANK_DEFAULT')]).toEqual([1, 500n]);
  });

  it('a posted invoice or entry cannot be deleted or rewritten, even in the database', async () => {
    const c = await company('Delete');
    const inv = await invoice(c, {
      lines: [{ description: 'Goods', quantity: '1', unitPrice: k(100), taxRateBp: 0 }],
    });
    const gone = await P.http.delete(`/accounting/invoices/${inv.id}`).set(auth(c.token));
    expect(gone.status).toBe(409);
    for (const sql of [
      `DELETE FROM journal_lines`,
      `UPDATE journal_lines SET debit = debit + 1 WHERE debit > 0`,
      `DELETE FROM journal_entries`,
      `UPDATE journal_entries SET entry_date = entry_date - 1`,
    ])
      await expect(P.asBusiness(c.id, (tx) => tx.query(sql))).rejects.toThrow();
    expect(await entries(c)).toBe(1);
  });

  it('nothing goes into a closed period, from any side', async () => {
    const c = await company('Closed');
    const who = await customer(c);
    await P.asBusiness(c.id, (tx) => tx.query(`UPDATE fiscal_periods SET status='closed'`));
    const r = await P.post(c.token, '/accounting/receipts', {
      contactId: who,
      receivedDate: TODAY,
      method: 'cash',
      amount: k(10),
    });
    expect([r.status, r.body.code]).toEqual([409, 'PERIOD_CLOSED']);
    await expect(move(c, TODAY, 'expense', '6201', '1103', 1)).rejects.toMatchObject({
      code: 'PERIOD_CLOSED',
    });
    expect(await entries(c)).toBe(0);
  });

  it('stock cannot be sold twice over, nor taken out before it came in', async () => {
    const c = await company('Oversell');
    await lastYearPeriod(c);
    const id = await item(c);
    const s = await supplier(c);
    await bill(c, s, {
      itemId: id,
      accountId: await accountOf(c, '1301'),
      quantity: '5',
      unitPrice: k(300),
    });
    const sell = async (quantity: string, issueDate = TODAY) => {
      const dr = await P.post(c.token, '/accounting/invoices', {
        contactId: await customer(c),
        issueDate,
        dueDate: TODAY,
        lines: [rice(id, quantity)],
      }).expect(201);
      return P.post(c.token, `/accounting/invoices/${dr.body.id}/issue`);
    };
    expect((await sell('6')).body.code).toBe('INSUFFICIENT_STOCK');
    const early = await sell('1', d('06-01'));
    expect([early.status, early.body.code]).toEqual([409, 'INSUFFICIENT_STOCK']);
    expect(early.body.detail).toContain(d('06-01'));
    expect((await sell('5')).status).toBe(200);
    expect(await balance(c, 'INVENTORY')).toBe(0n);
  });

  it('no more is refunded than was paid, and a payment cannot settle someone else’s invoice', async () => {
    const c = await company('Refund');
    const [a, b] = [await customer(c), await customer(c)];
    const r = await receive(c, a, k(100));
    expect((await refund(c, 'receipt', r.id, k(101))).status).toBeGreaterThanOrEqual(400);
    const theirs = await invoice(c, {
      contactId: b,
      lines: [{ description: 'Goods', quantity: '1', unitPrice: k(100), taxRateBp: 0 }],
    });
    const wrong = await P.post(c.token, '/accounting/receipts', {
      contactId: a,
      receivedDate: TODAY,
      method: 'cash',
      amount: k(100),
      allocations: [{ invoiceId: theirs.id, amount: k(100) }],
    });
    expect(wrong.status).toBeGreaterThanOrEqual(400);
    expect(await entries(c)).toBe(2);
    await refund(c, 'receipt', r.id, k(100)).expect(201);
    expect((await refund(c, 'receipt', r.id, k(1))).status).toBeGreaterThanOrEqual(400);
  });

  it('money in another currency is refused rather than counted as naira', async () => {
    const c = await company('Dollars');
    const inv = await P.post(c.token, '/accounting/invoices', {
      contactId: await customer(c),
      issueDate: TODAY,
      currency: 'USD',
      lines: [{ description: 'Goods', quantity: '1', unitPrice: k(1), taxRateBp: 0 }],
    });
    expect(inv.status).toBe(422);
    expect(await entries(c)).toBe(0);
  });

  it('every entry says where it came from, who made it and when (AT22)', async () => {
    const c = await company('Trace');
    await invoice(c, {
      lines: [{ description: 'Goods', quantity: '1', unitPrice: k(100), taxRateBp: 0 }],
    });
    await journal(c, '6201', '1103', 20);
    expect(
      await count(
        c,
        `SELECT count(*) AS n FROM journal_entries WHERE source_type IS NULL OR source_id IS NULL OR posted_by IS NULL OR posted_at IS NULL OR journal_type IS NULL`,
      ),
    ).toBe(0);
    expect(
      await count(c, `SELECT count(*) AS n FROM audit_log WHERE action = 'journal_posted'`),
    ).toBe(1);
  });
});
