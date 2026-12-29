import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { lagosDate } from '../src/accounting/sales.service.js';
import { TokenService } from '../src/auth/token.service.js';
import { DbService } from '../src/db/db.service.js';
import { creditNoteLines, invoiceLines } from '../src/accounting/sales.logic.js';
import { cashFlow } from '../src/reports/statements.logic.js';
import { liveSession } from './helpers.js';
import { bootPlatform, PASSWORD, type Platform } from './platform-helpers.js';

// The management accounting framework, phase 1: six places where the books could be wrong.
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
const patch = (t: string, path: string, body: object) =>
  P.http
    .patch(path)
    .set({ Authorization: `Bearer ${t}` })
    .send(body);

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
const credit = async (c: Co, invoiceId: string, lines: object[]) =>
  (
    await P.post(c.token, '/accounting/credit-notes', {
      invoiceId,
      issueDate: TODAY,
      reason: 'Returned',
      lines,
    }).expect(201)
  ).body;
const issueCredit = (c: Co, id: string) => P.post(c.token, `/accounting/credit-notes/${id}/issue`);

describe('1. who may control periods, tax rates and supplier bank details', () => {
  it('an ordinary member can do none of it, and can still read the rates an invoice needs', async () => {
    const c = await company('Permissions');
    const fy = await P.post(c.token, '/accounting/fiscal-years', {
      name: 'FY 2031',
      startDate: '2031-01-01',
      endDate: '2031-12-31',
    }).expect(201);
    const rate = (await P.get(c.token, '/accounting/tax-rates').expect(200)).body.taxRates[0];
    const supplier = (
      await P.post(c.token, '/accounting/contacts', { name: 'Supplier', isSupplier: true }).expect(
        201,
      )
    ).body.id;
    const bank = {
      contactId: supplier,
      bankName: 'Taj Bank',
      accountName: 'Supplier',
      accountNumber: '0099887766',
    };
    const saved = await P.post(c.token, '/accounting/suppliers-bank', bank).expect(201);

    for (const role of ['staff', 'sales', 'store_officer']) {
      const t = await member(c, role);
      await P.get(t, '/accounting/fiscal-years').expect(403);
      await P.post(t, '/accounting/fiscal-years', {
        name: 'FY 2032',
        startDate: '2032-01-01',
        endDate: '2032-12-31',
      }).expect(403);
      await P.post(t, `/accounting/fiscal-years/${fy.body.id}/close`).expect(403);
      await P.post(t, `/accounting/fiscal-years/${fy.body.id}/reopen`).expect(403);
      await P.post(t, '/accounting/tax-rates', {
        code: 'X1',
        name: 'Mine',
        taxType: 'vat',
        rateBps: 0,
      }).expect(403);
      await patch(t, `/accounting/tax-rates/${rate.id}`, { rateBps: 0 }).expect(403);
      await P.post(t, '/accounting/suppliers-bank', bank).expect(403);
      await patch(t, `/accounting/suppliers-bank/${saved.body.id}`, { isVerified: true }).expect(
        403,
      );
      await P.get(t, '/accounting/tax-rates').expect(200);
    }
  });

  it('an admin may open a period but only an approver may close or reopen one', async () => {
    const c = await company('Approvers');
    const admin = await member(c, 'admin');
    const accountant = await member(c, 'accountant');
    const fy = await P.post(admin, '/accounting/fiscal-years', {
      name: 'FY 2031',
      startDate: '2031-01-01',
      endDate: '2031-12-31',
    }).expect(201);
    await P.post(admin, `/accounting/fiscal-years/${fy.body.id}/close`).expect(403);
    await P.post(accountant, `/accounting/fiscal-years/${fy.body.id}/close`).expect(201);
    await P.post(accountant, `/accounting/fiscal-years/${fy.body.id}/reopen`, {
      reason: 'Closed by mistake',
    }).expect(201);
  });
});

describe('2. Islamic finance never records money the ledger missed', () => {
  it('refuses a date with no open period, and leaves nothing behind', async () => {
    const c = await company('No Silent Skip');
    const inflow = (entryDate: string) =>
      P.post(c.token, '/islamic/purification', {
        direction: 'inflow',
        amountKobo: '500000',
        entryDate,
        sourceOrRecipient: 'Bank interest',
        notes: 'Interest on the current account',
        method: 'bank_transfer',
      });
    const none = await inflow('2001-05-01');
    expect(none.status).toBe(422);
    expect(none.body.code).toBe('PERIOD_NOT_FOUND');

    const open = (await P.get(c.token, '/accounting/fiscal-years').expect(200)).body.periods.find(
      (p: { start_date: string; end_date: string }) => p.start_date <= TODAY && p.end_date >= TODAY,
    );
    await P.post(c.token, `/accounting/fiscal-years/${open.id}/close`).expect(201);
    const closed = await inflow(TODAY);
    expect(closed.status).toBe(409);
    expect(closed.body.code).toBe('PERIOD_CLOSED');
    const rows = () =>
      P.asBusiness(
        c.id,
        async (tx) =>
          (
            await tx.query(
              `SELECT count(*)::int AS n, count(journal_entry_id)::int AS posted FROM purification_entries`,
            )
          ).rows[0],
      );
    expect(await rows()).toEqual({ n: 0, posted: 0 });

    await P.post(c.token, `/accounting/fiscal-years/${open.id}/reopen`, {
      reason: 'Closed by mistake',
    }).expect(201);
    await inflow(TODAY).expect(201);
    expect(await rows()).toEqual({ n: 1, posted: 1 });
    expect((await balances(c)).NON_COMPLIANT_INCOME).toBe('-500000');
  });
});

describe('3. goods a customer sends back', () => {
  const stockValue = (c: Co) =>
    P.asBusiness(
      c.id,
      async (tx) =>
        (await tx.query(`SELECT COALESCE(SUM(value),0)::text AS v FROM stock_balances`)).rows[0]
          .v as string,
    );
  const item = async (c: Co, over: object = {}) =>
    (
      await P.post(c.token, '/accounting/items', {
        name: `Rice ${randomUUID().slice(0, 6)}`,
        unitPrice: '500000',
        costPrice: '300000',
        taxRateBp: 0,
        trackStock: true,
        ...over,
      }).expect(201)
    ).body.id as string;
  const buy = async (c: Co, itemId: string, unitPrice: string) => {
    const accounts = (await P.get(c.token, '/accounting/chart').expect(200)).body.accounts;
    const supplier = (
      await P.post(c.token, '/accounting/contacts', {
        name: `Mill ${randomUUID().slice(0, 6)}`,
        isSupplier: true,
      }).expect(201)
    ).body.id;
    const b = await P.post(c.token, '/accounting/bills', {
      contactId: supplier,
      billDate: TODAY,
      lines: [
        {
          description: 'Rice',
          itemId,
          accountId: accounts.find((a: { code: string }) => a.code === '1301').id,
          quantity: '10',
          unitPrice,
          taxRateBp: 0,
        },
      ],
    }).expect(201);
    await P.post(c.token, `/accounting/bills/${b.body.id}/post`).expect(200);
  };
  const line = (itemId: string, quantity: string) => ({
    description: 'Rice',
    itemId,
    quantity,
    unitPrice: '500000',
    taxRateBp: 0,
  });

  it('come back at the cost they were sold at, and the ledger still agrees with the store', async () => {
    const c = await company('Returns');
    const id = await item(c);
    await buy(c, id, '300000');
    const inv = await invoice(c, { lines: [line(id, '4')] });
    expect((await balances(c)).COGS).toBe('1200000');
    await buy(c, id, '600000'); // today's average is now higher than what the sale cost

    const cn = await credit(c, inv.id, [{ ...line(id, '1'), returned: true }]);
    await issueCredit(c, cn.id).expect(200);
    let b = await balances(c);
    expect(b.COGS).toBe('900000'); // three bags at ₦3,000
    expect(b.INVENTORY).toBe(await stockValue(c));

    const pl = (
      await P.get(
        c.token,
        `/accounting/reports/profit-and-loss?from=${YEAR}-01-01&to=${TODAY}`,
      ).expect(200)
    ).body;
    expect(pl.grossProfit).toBe('600000'); // three bags sold at ₦5,000 that cost ₦3,000

    // the rest returned: the sale is fully undone
    const rest = await credit(c, inv.id, [{ ...line(id, '3'), returned: true }]);
    await issueCredit(c, rest.id).expect(200);
    b = await balances(c);
    expect(b.COGS).toBe('0');
    expect(b.SALES_REVENUE).toBe('0');
    expect(b.INVENTORY).toBe(await stockValue(c));
  });

  it('a credit for the price alone leaves the cost where it is', async () => {
    const c = await company('Price Only');
    const id = await item(c);
    await buy(c, id, '300000');
    const inv = await invoice(c, { lines: [line(id, '2')] });
    const cn = await credit(c, inv.id, [line(id, '1')]);
    await issueCredit(c, cn.id).expect(200);
    const b = await balances(c);
    expect(b.COGS).toBe('600000');
    expect(b.INVENTORY).toBe(await stockValue(c));
  });

  it('an item that is not counted but has a set cost is undone too', async () => {
    const c = await company('Uncounted');
    const id = await item(c, { trackStock: false });
    const inv = await invoice(c, { lines: [line(id, '2')] });
    expect((await balances(c)).COGS).toBe('600000');
    const cn = await credit(c, inv.id, [{ ...line(id, '2'), returned: true }]);
    await issueCredit(c, cn.id).expect(200);
    const b = await balances(c);
    expect(b.COGS).toBe('0');
    expect(b.INVENTORY).toBe('0');
  });
});

describe('4. Zakah worked out from the books', () => {
  it('counts every bank account, as at the assessment date', async () => {
    const c = await company('Zakah Banks');
    for (const [name, amount] of [
      ['Operations', '1000000000'],
      ['Savings', '2500000000'],
    ])
      await P.post(c.token, '/accounting/bank-accounts', {
        name,
        openingBalance: amount,
        openingDate: TODAY,
      }).expect(201);
    const assess = async (assessmentDate: string) =>
      (
        await P.post(c.token, '/islamic/zakah/assessments', {
          mode: 'ledger',
          assessmentDate,
        }).expect(201)
      ).body;
    const cash = (id: string) =>
      P.asBusiness(
        c.id,
        async (tx) =>
          (
            await tx.query(
              `SELECT cash_and_bank_kobo::text AS v FROM zakah_assessments WHERE id=$1`,
              [id],
            )
          ).rows[0].v,
      );
    const now = await assess(TODAY);
    expect(await cash(now.id)).toBe('3500000000');
    expect(now.zakahDueKobo).toBe('87500000'); // 2.5%
    const before = await assess(`${Number(YEAR) - 1}-01-01`);
    expect(await cash(before.id)).toBe('0'); // the money had not come in yet
  });
});

describe('5. amortization in the cash flow statement', () => {
  it('is added back like depreciation, and is never investing', async () => {
    const c = await company('Amortization');
    await P.asBusiness(c.id, async (tx) => {
      const acc = async (code: string) =>
        (await tx.query(`SELECT id FROM accounts WHERE code=$1`, [code])).rows[0].id as string;
      const period = (
        await tx.query(
          `SELECT id FROM fiscal_periods WHERE $1::date BETWEEN start_date AND end_date`,
          [TODAY],
        )
      ).rows[0].id;
      const entry = randomUUID();
      await tx.query(
        `INSERT INTO journal_entries (id, tenant_id, entry_no, entry_date, period_id, source_type, source_id, memo, currency)
         VALUES ($1,$2,900001,$3,$4,'test',$1,'Amortization','NGN')`,
        [entry, c.id, TODAY, period],
      );
      await tx.query(
        `INSERT INTO journal_lines (id, tenant_id, entry_id, line_no, account_id, debit, credit)
         VALUES ($1,$3,$4,1,$5,500000,0), ($2,$3,$4,2,$6,0,500000)`,
        [randomUUID(), randomUUID(), c.id, entry, await acc('6502'), await acc('1605')],
      );
    });
    const f = (
      await P.get(c.token, `/accounting/reports/cash-flow?from=${YEAR}-01-01&to=${TODAY}`).expect(
        200,
      )
    ).body;
    expect(f.operating.netProfit).toBe('-500000');
    expect(f.operating.depreciation.total).toBe('500000');
    expect(f.operating.total).toBe('0');
    expect(f.investing.total).toBe('0');
    expect(f.reconciles).toBe(true);
  });

  it('the statement itself treats every accumulated account it is given the same way', () => {
    const row = (id: string, type: 'asset' | 'expense', subtype: string, close: bigint) => ({
      id,
      code: id,
      name: id,
      type,
      subtype,
      open: 0n,
      close,
    });
    const f = cashFlow(
      [
        row('6500', 'expense', 'depreciation', 700n),
        row('6510', 'expense', 'depreciation', 300n),
        row('1610', 'asset', 'fixed_asset', -700n),
        row('1630', 'asset', 'fixed_asset', -300n),
      ],
      ['1610', '1630'],
    );
    expect(f.operating.total).toBe(0n);
    expect(f.investing.total).toBe(0n);
  });
});

describe('6. crediting an invoice with tax withheld', () => {
  const work = (unitPrice: string, over: object = {}) => ({
    description: 'Consulting',
    quantity: '1',
    unitPrice,
    taxRateBp: 750,
    whtRateBp: 500,
    ...over,
  });
  const tax = async (c: Co) =>
    (
      await P.get(c.token, `/accounting/reports/vat-summary?from=${YEAR}-01-01&to=${TODAY}`).expect(
        200,
      )
    ).body;

  it('can be credited in full, and every account returns to zero', async () => {
    const c = await company('Withheld');
    // ₦100,000 + ₦7,500 VAT, less ₦5,000 WHT and the VAT the customer keeps
    const inv = await invoice(c, { vatWithheld: true, lines: [work('10000000')] });
    expect(inv.totals.total).toBe('9500000');
    expect((await balances(c)).WHT_RECEIVABLE).toBe('500000');

    // the credit does not have to say the rate: it follows the invoice
    const { whtRateBp: _, ...plain } = work('10000000');
    const cn = await credit(c, inv.id, [plain]);
    expect(cn.totals).toEqual({
      net: '10000000',
      vat: '750000',
      wht: '500000',
      vatWithheld: '750000',
      total: '9500000',
    });
    await issueCredit(c, cn.id).expect(200);
    const b = await balances(c);
    for (const k of ['AR_CONTROL', 'WHT_RECEIVABLE', 'VAT_WITHHELD', 'VAT_OUTPUT', 'SALES_REVENUE'])
      expect([k, b[k]]).toEqual([k, '0']);
    const after = (await P.get(c.token, `/accounting/invoices/${inv.id}`).expect(200)).body;
    expect(after.outstanding).toBe('0');
    const t = await tax(c);
    expect(t.vatWithheld).toBe('0');
    expect(t.whtSummary.salesWhtTotal).toBe('0');
    await P.get(c.token, `/accounting/credit-notes/${cn.id}/pdf`).expect(200);
  });

  it('two halves come to the whole, and the withheld tax cannot be given back twice', async () => {
    const c = await company('Halves');
    const inv = await invoice(c, { lines: [work('10000000', { quantity: '2' })] });
    const a = await credit(c, inv.id, [work('10000000')]);
    const b = await credit(c, inv.id, [work('10000000')]);
    const stale = await credit(c, inv.id, [work('100000')]);
    await issueCredit(c, a.id).expect(200);
    expect((await tax(c)).whtSummary.salesWhtTotal).toBe('500000');
    await issueCredit(c, b.id).expect(200);
    expect((await balances(c)).WHT_RECEIVABLE).toBe('0');
    expect((await issueCredit(c, stale.id)).status).toBe(409);
  });

  it('a rate the invoice never had is ignored', async () => {
    const c = await company('No WHT');
    const inv = await invoice(c, { lines: [work('10000000', { whtRateBp: 0 })] });
    const cn = await credit(c, inv.id, [work('10000000')]);
    expect(cn.totals).toEqual({ net: '10000000', vat: '750000', total: '10750000' });
    await issueCredit(c, cn.id).expect(200);
    expect((await balances(c)).AR_CONTROL).toBe('0');
  });

  it('the credit entry is the exact mirror of the invoice entry', () => {
    const t = {
      gross: 1000n,
      discount: 0n,
      net: 1000n,
      vat: 75n,
      wht: 50n,
      vatWithheld: 75n,
      total: 950n,
    };
    const net = (lines: ReturnType<typeof invoiceLines>, sign: bigint) =>
      Object.fromEntries(
        lines
          .map((l) => [l.accountKey, sign * ((l.debit ?? 0n) - (l.credit ?? 0n))] as const)
          .sort((x, y) => (x[0]! < y[0]! ? -1 : 1)),
      );
    expect(net(creditNoteLines(t, 'c', undefined, undefined, 400n), -1n)).toEqual(
      net(invoiceLines(t, 'c', undefined, 400n), 1n),
    );
  });
});
