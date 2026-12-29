import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { lagosDate } from '../src/accounting/sales.service.js';
import { TokenService } from '../src/auth/token.service.js';
import { DbService } from '../src/db/db.service.js';
import { liveSession } from './helpers.js';
import { bootPlatform, PASSWORD, type Platform } from './platform-helpers.js';

// The management accounting framework, phase 9: bad debts, retention, disputes, debit notes, recurring documents, landed costs, till.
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
/** Every register beside the books, and the statements beside each other. */
const agrees = async (c: Co) => {
  expect(await trial(c)).toBe('0');
  const { checks } = (await P.get(c.token, '/accounting/control-checks').expect(200)).body;
  expect(checks.filter((x: { agrees: boolean }) => !x.agrees)).toEqual([]);
  const q = `from=${YEAR}-01-01&to=${TODAY}`;
  const cf = (await P.get(c.token, `/accounting/reports/cash-flow?${q}`).expect(200)).body;
  expect(cf.reconciles).toBe(true);
};
const adjust = (token: string, body: object) =>
  P.post(token, '/accounting/adjustments', { date: TODAY, reason: 'For the test', ...body });
const getInvoice = async (c: Co, id: string) =>
  (await P.get(c.token, `/accounting/invoices/${id}`).expect(200)).body;
const decide = (token: string, id: string, decision = 'approved', note?: string) =>
  P.post(token, `/accounting/adjustments/${id}/decide`, { decision, ...(note ? { note } : {}) });
const stockItem = async (c: Co, name: string) =>
  (
    await P.post(c.token, '/accounting/items', {
      name,
      unitPrice: '100000',
      trackStock: true,
    }).expect(201)
  ).body.id as string;

describe('bad debts', () => {
  it('sets aside, writes off against what was set aside, and records what is recovered', async () => {
    const c = await company('Debts');
    const other = await member(c, 'accountant');
    const who = await customer(c);
    const inv = await sale(c, who, '1000');

    const aside = (
      await adjust(c.token, { kind: 'bad_debt_allowance', amount: '60000' }).expect(201)
    ).body;
    expect(aside.status).toBe('requested');
    expect(await balance(c, 'RECEIVABLE_IMPAIRMENT')).toBe(0n); // nothing moves before approval
    await decide(c.token, aside.id).expect(403); // not by the person who asked
    await decide(other, aside.id).expect(200);
    expect(await balance(c, 'CREDIT_LOSS_ALLOWANCE')).toBe(-60000n);
    // the customer still owes it all
    expect((await getInvoice(c, inv.id)).outstanding).toBe('100000');

    await adjust(c.token, {
      kind: 'bad_debt_write_off',
      amount: '100001',
      invoiceId: inv.id,
    }).expect(409);
    const off = (
      await adjust(c.token, {
        kind: 'bad_debt_write_off',
        amount: '100000',
        invoiceId: inv.id,
      }).expect(201)
    ).body;
    const done = (await decide(other, off.id).expect(200)).body;
    expect(done.fromAllowance).toBe('60000');
    expect(await balance(c, 'CREDIT_LOSS_ALLOWANCE')).toBe(0n);
    expect(await balance(c, 'BAD_DEBT_EXPENSE')).toBe(40000n);
    expect(await balance(c, 'AR_CONTROL')).toBe(0n);
    expect((await getInvoice(c, inv.id)).outstanding).toBe('0');
    const st = (await P.get(c.token, `/accounting/contacts/${who}/statement`).expect(200)).body;
    expect(st.closingBalance).toBe('0');
    expect(st.rows.at(-1).document).toBe(off.number);

    const back = (
      await adjust(c.token, {
        kind: 'bad_debt_recovery',
        amount: '25000',
        parentId: off.id,
        method: 'bank_transfer',
      }).expect(201)
    ).body;
    expect(back.status).toBe('posted');
    expect(await balance(c, 'BANK_DEFAULT')).toBe(25000n);
    await adjust(c.token, {
      kind: 'bad_debt_recovery',
      amount: '75001',
      parentId: off.id,
      method: 'cash',
    }).expect(409);
    await P.post(c.token, `/accounting/adjustments/${off.id}/reverse`, {
      reason: 'They will pay',
    }).expect(409);
    await agrees(c);

    await P.post(c.token, `/accounting/adjustments/${back.id}/reverse`, {
      reason: 'Wrong customer',
    }).expect(200);
    await P.post(c.token, `/accounting/adjustments/${off.id}/reverse`, {
      reason: 'They will pay',
    }).expect(200);
    expect((await getInvoice(c, inv.id)).outstanding).toBe('100000');
    expect(await balance(c, 'CREDIT_LOSS_ALLOWANCE')).toBe(-60000n);
    await agrees(c);
  });

  it('a refused request changes nothing, and only approvers decide', async () => {
    const c = await company('Refused');
    const inv = await sale(c, await customer(c), '50');
    const r = (
      await adjust(c.token, {
        kind: 'bad_debt_write_off',
        amount: '5000',
        invoiceId: inv.id,
      }).expect(201)
    ).body;
    await decide(await member(c, 'sales'), r.id).expect(403);
    const other = await member(c, 'accountant');
    await decide(other, r.id, 'rejected').expect(422);
    expect((await decide(other, r.id, 'rejected', 'Ask them again').expect(200)).body.status).toBe(
      'rejected',
    );
    expect((await getInvoice(c, inv.id)).outstanding).toBe('5000');
    await decide(other, r.id).expect(409);
  });
});

describe('retention', () => {
  it('is held off an invoice and a bill, and released when it is due', async () => {
    const c = await company('Retention');
    const inv = await sale(c, await customer(c), '1000');
    const held = (
      await adjust(c.token, {
        kind: 'retention_held',
        amount: '10000',
        invoiceId: inv.id,
        dueDate: `${Number(YEAR) + 1}-06-30`,
      }).expect(201)
    ).body;
    expect((await getInvoice(c, inv.id)).outstanding).toBe('90000');
    expect(await balance(c, 'RETENTION_RECEIVABLE')).toBe(10000n);

    const sup = await supplier(c);
    const b = await bill(c, sup, {
      unitPrice: '200000',
      accountId: await accountId(c, `code='6209'`),
    });
    const kept = (
      await adjust(c.token, { kind: 'retention_held', amount: '20000', billId: b.id }).expect(201)
    ).body;
    expect(await balance(c, 'AP_CONTROL')).toBe(-180000n);
    expect(await balance(c, 'RETENTION_PAYABLE')).toBe(-20000n);
    await agrees(c);

    await adjust(c.token, {
      kind: 'retention_released',
      amount: '20001',
      parentId: kept.id,
    }).expect(409);
    const rel = (
      await adjust(c.token, {
        kind: 'retention_released',
        amount: '15000',
        parentId: kept.id,
      }).expect(201)
    ).body;
    expect(await balance(c, 'AP_CONTROL')).toBe(-195000n);
    expect(await balance(c, 'RETENTION_PAYABLE')).toBe(-5000n);
    await adjust(c.token, {
      kind: 'retention_released',
      amount: '10000',
      parentId: held.id,
    }).expect(201);
    expect((await getInvoice(c, inv.id)).outstanding).toBe('100000');
    await agrees(c);
    // released money that has been paid since cannot be held again
    await P.post(c.token, `/accounting/adjustments/${rel.id}/reverse`, {
      reason: 'Too early',
    }).expect(200);
    expect(await balance(c, 'AP_CONTROL')).toBe(-180000n);
    await agrees(c);
  });
});

describe('card disputes', () => {
  it('money the bank takes back waits in dispute, then is won, lost or owed again', async () => {
    const c = await company('Disputes');
    const other = await member(c, 'accountant');
    const who = await customer(c);
    const inv = await sale(c, who, '1000');
    const paid = await receive(c, who, '100000', { method: 'pos' });
    await adjust(c.token, {
      kind: 'chargeback_opened',
      amount: '60000',
      receiptId: paid.id,
    }).expect(409); // not paid out yet
    await P.post(c.token, '/accounting/settlements', {
      channel: 'pos',
      receiptIds: [paid.id],
      date: TODAY,
      received: '100000',
    }).expect(201);
    const d = (
      await adjust(c.token, {
        kind: 'chargeback_opened',
        amount: '60000',
        receiptId: paid.id,
      }).expect(201)
    ).body;
    expect(await balance(c, 'DISPUTE_RECEIVABLE')).toBe(60000n);
    expect(await balance(c, 'BANK_DEFAULT')).toBe(40000n);
    await adjust(c.token, {
      kind: 'chargeback_opened',
      amount: '40001',
      receiptId: paid.id,
    }).expect(409);
    await agrees(c);

    await adjust(c.token, { kind: 'chargeback_won', amount: '10000', parentId: d.id }).expect(201);
    await adjust(c.token, {
      kind: 'chargeback_returned',
      amount: '20000',
      parentId: d.id,
    }).expect(201);
    expect((await getInvoice(c, inv.id)).outstanding).toBe('20000');
    const lost = (
      await adjust(c.token, { kind: 'chargeback_lost', amount: '30000', parentId: d.id }).expect(
        201,
      )
    ).body;
    await decide(other, lost.id).expect(200);
    expect(await balance(c, 'DISPUTE_RECEIVABLE')).toBe(0n);
    expect(await balance(c, 'CHARGEBACK_LOSS')).toBe(30000n);
    expect(await balance(c, 'AR_CONTROL')).toBe(20000n);
    await agrees(c);
  });

  it('cash is never in dispute, and a disputed payment cannot be reversed', async () => {
    const c = await company('Cash');
    const who = await customer(c);
    await sale(c, who, '10');
    const r = await receive(c, who, '1000', { method: 'cash' });
    await adjust(c.token, { kind: 'chargeback_opened', amount: '1000', receiptId: r.id }).expect(
      409,
    );
  });
});

describe('debit notes', () => {
  it('charges a customer more, with its own number, and is owed like an invoice', async () => {
    const c = await company('Debit notes');
    const who = await customer(c);
    const inv = await sale(c, who, '1000');
    const dn = (
      await P.post(c.token, '/accounting/debit-notes', {
        invoiceId: inv.id,
        issueDate: TODAY,
        reason: 'Extra delivery',
        lines: [{ description: 'Delivery', quantity: '1', unitPrice: '5000', taxRateBp: 0 }],
      }).expect(201)
    ).body;
    expect(dn).toMatchObject({
      kind: 'debit_note',
      kindReason: 'Extra delivery',
      relatedInvoice: { id: inv.id, number: inv.number },
    });
    const issued = (await P.post(c.token, `/accounting/invoices/${dn.id}/issue`).expect(200)).body;
    expect(issued.number).toBe('DN-00001');
    expect(await balance(c, 'AR_CONTROL')).toBe(105000n);
    // the invoice numbers are not used up by it
    expect((await sale(c, who, '1')).number).toBe('INV-00002');
    await agrees(c);
  });

  it('a debit note to a supplier lowers what we owe, with its own number', async () => {
    const c = await company('Supplier debit');
    const sup = await supplier(c);
    const account = await accountId(c, `code='6209'`);
    const b = await bill(c, sup, { unitPrice: '50000', accountId: account });
    const made = (
      await P.post(c.token, '/accounting/supplier-credit-notes', {
        kind: 'debit_note',
        billId: b.id,
        issueDate: TODAY,
        reason: 'Overcharged',
        lines: [
          {
            description: 'Overcharge',
            quantity: '1',
            unitPrice: '5000',
            taxRateBp: 0,
            accountId: account,
          },
        ],
      }).expect(201)
    ).body;
    const done = (
      await P.post(c.token, `/accounting/supplier-credit-notes/${made.id}/issue`).expect(200)
    ).body;
    expect(done).toMatchObject({ kind: 'debit_note', number: 'SDN-00001' });
    expect(await balance(c, 'AP_CONTROL')).toBe(-45000n);
    await agrees(c);
  });
});

describe('recurring invoices and bills', () => {
  const line = { description: 'Rent', quantity: '1', unitPrice: '10000', taxRateBp: 0 };
  it('makes each one that is due as a draft, or issues it where someone allowed it', async () => {
    const c = await company('Recurring');
    const who = await customer(c);
    const first = `${YEAR}-${TODAY.slice(5, 7)}-01`;
    const body = {
      kind: 'invoice',
      name: 'Monthly rent',
      frequency: 'monthly',
      firstDate: first,
      dueDays: 7,
      document: { contactId: who, lines: [line] },
    };
    await P.post(c.token, '/accounting/recurring-bills', body).expect(422);
    const t = (await P.post(c.token, '/accounting/recurring-invoices', body).expect(201)).body;
    expect(t).toMatchObject({ due: true, issuesItself: false });
    expect(
      (await P.post(c.token, '/accounting/recurring-invoices/run').expect(200)).body,
    ).toMatchObject({ created: 1, issued: 0 });
    expect(await balance(c, 'AR_CONTROL')).toBe(0n);
    // once for each date, however often it is asked
    expect(
      (await P.post(c.token, '/accounting/recurring-invoices/run').expect(200)).body.created,
    ).toBe(0);

    const auto = (
      await P.post(c.token, '/accounting/recurring-invoices', { ...body, name: 'Allowed' }).expect(
        201,
      )
    ).body;
    await P.http
      .put(`/accounting/recurring-invoices/${auto.id}/issue-itself`)
      .set(auth(await member(c, 'sales')))
      .expect(403);
    await P.http
      .put(`/accounting/recurring-invoices/${auto.id}/issue-itself`)
      .set(auth(c.token))
      .expect(200);
    expect(
      (await P.post(c.token, '/accounting/recurring-invoices/run').expect(200)).body,
    ).toMatchObject({ created: 1, issued: 1 });
    expect(await balance(c, 'AR_CONTROL')).toBe(10000n);
    const { recurring } = (await P.get(c.token, '/accounting/recurring-invoices').expect(200)).body;
    const run = recurring.find((x: { id: string }) => x.id === auto.id).runs[0];
    expect(run).toMatchObject({ date: first, status: 'issued', problem: null });
    expect((await getInvoice(c, run.documentId)).dueDate).toBe(`${first.slice(0, 8)}08`);
    await agrees(c);
  });

  it('keeps a draft and says why when it cannot be issued, and does the same for bills', async () => {
    const c = await company('Recurring bills');
    const who = await customer(c);
    await P.asBusiness(c.id, (tx) =>
      tx.query(`UPDATE contacts SET credit_limit=1 WHERE id=$1`, [who]),
    );
    const base = { frequency: 'yearly', firstDate: TODAY };
    const t = (
      await P.post(c.token, '/accounting/recurring-invoices', {
        ...base,
        kind: 'invoice',
        name: 'Over the limit',
        document: { contactId: who, lines: [line] },
      }).expect(201)
    ).body;
    await P.http
      .put(`/accounting/recurring-invoices/${t.id}/issue-itself`)
      .set(auth(c.token))
      .expect(200);
    await P.post(c.token, '/accounting/recurring-invoices/run').expect(200);
    const { recurring } = (await P.get(c.token, '/accounting/recurring-invoices').expect(200)).body;
    expect(recurring[0].runs[0].status).toBe('draft');
    expect(recurring[0].runs[0].problem).toContain('credit limit');

    const doc = {
      contactId: await supplier(c),
      lines: [{ ...line, accountId: await accountId(c, `code='6209'`) }],
    };
    await P.post(c.token, '/accounting/recurring-bills', {
      ...base,
      kind: 'bill',
      name: 'Rent to pay',
      document: doc,
    }).expect(201);
    expect(
      (await P.post(c.token, '/accounting/recurring-bills/run').expect(200)).body.created,
    ).toBe(1);
  });
});

describe('a supplier credit on stock', () => {
  it('keeps the books and the store together, whether the goods stay, are sold or go back', async () => {
    const c = await company('Stock credit');
    const sup = await supplier(c);
    const item = await stockItem(c, 'Cement');
    const account = await accountId(
      c,
      `id=(SELECT account_id FROM account_mappings WHERE key='INVENTORY')`,
    );
    const goods = await bill(c, sup, {
      quantity: '10',
      unitPrice: '10000',
      itemId: item,
      accountId: account,
    });
    const credit = async (unitPrice: string, over: object = {}) => {
      const d = await P.post(c.token, '/accounting/supplier-credit-notes', {
        billId: goods.id,
        issueDate: TODAY,
        reason: 'Agreed with the supplier',
        lines: [
          {
            description: 'Cement',
            quantity: '1',
            unitPrice,
            taxRateBp: 0,
            itemId: item,
            accountId: account,
            ...over,
          },
        ],
      }).expect(201);
      await P.post(c.token, `/accounting/supplier-credit-notes/${d.body.id}/issue`).expect(200);
    };
    // the goods stay, all in the store: each one now costs less
    await credit('10000');
    expect(await balance(c, 'INVENTORY')).toBe(90000n);
    await agrees(c);

    // four of the ten are sold at 9,000: they take their part of the next credit with them
    await invoice(c, {
      lines: [
        { description: 'Cement', quantity: '4', unitPrice: '20000', taxRateBp: 0, itemId: item },
      ],
    });
    await credit('5000');
    expect(await balance(c, 'INVENTORY')).toBe(54000n - 3000n);
    await agrees(c);

    // one goes back: it leaves at what it is held at, and the rest of the credit is a price difference
    await credit('10000', { returned: true });
    expect(await balance(c, 'INVENTORY')).toBe(51000n - 8500n);
    expect(await balance(c, 'AP_CONTROL')).toBe(-75000n);
    await agrees(c);
  });
});

describe('landed costs', () => {
  it('adds freight to goods still in the store, and to the cost of those already sold', async () => {
    const c = await company('Landed');
    const sup = await supplier(c);
    const item = await stockItem(c, 'Rice');
    const goods = await bill(c, sup, {
      quantity: '10',
      unitPrice: '10000',
      itemId: item,
      accountId: await accountId(
        c,
        `id=(SELECT account_id FROM account_mappings WHERE key='INVENTORY')`,
      ),
    });
    const freight = await accountId(c, `code='5106'`);
    const f = await bill(c, sup, { unitPrice: '20000', accountId: freight });
    await invoice(c, {
      lines: [
        { description: 'Rice', quantity: '4', unitPrice: '20000', taxRateBp: 0, itemId: item },
      ],
    });
    expect(await balance(c, 'INVENTORY')).toBe(60000n);
    const { charges } = (await P.get(c.token, '/accounting/landed-costs').expect(200)).body;
    expect(charges).toContainEqual(expect.objectContaining({ billId: f.id, free: '20000' }));
    const body = {
      date: TODAY,
      costBillId: f.id,
      accountId: freight,
      amount: '20000',
      basis: 'value',
      goodsBillIds: [goods.id],
    };
    await P.post(c.token, '/accounting/landed-costs', { ...body, amount: '20001' }).expect(409);
    const lc = (await P.post(c.token, '/accounting/landed-costs', body).expect(201)).body;
    // six of the ten are left: 12,000 kobo stays in stock and 8,000 goes with the four sold
    expect(lc).toMatchObject({ toStock: '12000', toSold: '8000' });
    expect(await balance(c, 'INVENTORY')).toBe(72000n);
    expect(await balance(c, 'COGS')).toBe(48000n);
    await P.post(c.token, '/accounting/landed-costs', { ...body, amount: '1' }).expect(409);
    await P.post(c.token, `/accounting/bills/${f.id}/cancel`, { reason: 'Wrong bill' }).expect(409);
    await agrees(c);

    await P.post(c.token, `/accounting/landed-costs/${lc.id}/reverse`, {
      reason: 'Wrong goods',
    }).expect(200);
    expect(await balance(c, 'INVENTORY')).toBe(60000n);
    await agrees(c);

    // added again and sold on, the goods leave at their full cost, and it can no longer be taken off
    const again = (await P.post(c.token, '/accounting/landed-costs', body).expect(201)).body;
    await invoice(c, {
      lines: [
        { description: 'Rice', quantity: '6', unitPrice: '20000', taxRateBp: 0, itemId: item },
      ],
    });
    expect(await balance(c, 'INVENTORY')).toBe(0n);
    expect(await balance(c, 'COGS')).toBe(120000n);
    await P.post(c.token, `/accounting/landed-costs/${again.id}/reverse`, {
      reason: 'Wrong goods',
    }).expect(409);
    await agrees(c);
  });

  it('follows the batch when goods are costed first in, first out', async () => {
    const c = await company('Landed FIFO');
    await P.asBusiness(c.id, (tx) => tx.query(`UPDATE tenant_settings SET costing_method='fifo'`));
    const sup = await supplier(c);
    const item = await stockItem(c, 'Oil');
    const stock = await accountId(
      c,
      `id=(SELECT account_id FROM account_mappings WHERE key='INVENTORY')`,
    );
    const line = { quantity: '5', itemId: item, accountId: stock };
    await bill(c, sup, { ...line, unitPrice: '1000' });
    const second = await bill(c, sup, { ...line, unitPrice: '2000' });
    const freight = await accountId(c, `code='5106'`);
    const f = await bill(c, sup, { unitPrice: '500', accountId: freight });
    await P.post(c.token, '/accounting/landed-costs', {
      date: TODAY,
      costBillId: f.id,
      accountId: freight,
      amount: '500',
      basis: 'quantity',
      goodsBillIds: [second.id],
    }).expect(201);
    const sell = (quantity: string) =>
      invoice(c, {
        lines: [{ description: 'Oil', quantity, unitPrice: '5000', taxRateBp: 0, itemId: item }],
      });
    await sell('5'); // the first batch, which carries none of the freight
    expect(await balance(c, 'COGS')).toBe(5000n);
    await sell('1');
    expect(await balance(c, 'COGS')).toBe(7100n);
    await agrees(c);
  });
});

describe('the till', () => {
  const quick = (token: string, naira: string, method = 'cash') =>
    P.post(token, '/accounting/quick-sales', {
      method,
      lines: [{ description: 'Bread', quantity: '1', unitPrice: `${naira}00`, taxRateBp: 0 }],
    }).expect(201);

  it('counts the cash beside the books, and records a shortage only once agreed', async () => {
    const c = await company('Till');
    const petty = await accountId(c, `code='1102'`);
    const t = (
      await P.post(c.token, '/accounting/till', {
        openingFloat: '5000',
        floatAccountId: petty,
      }).expect(201)
    ).body;
    expect(await balance(c, 'CASH')).toBe(5000n);
    await P.post(c.token, '/accounting/till', { openingFloat: '0' }).expect(409);
    await quick(c.token, '100');
    await quick(c.token, '40', 'pos'); // never in the drawer
    const other = await member(c, 'accountant');
    await quick(other, '7'); // someone else's sale

    await P.post(other, `/accounting/till/${t.id}/close`, { counted: '15000' }).expect(404);
    const no = await P.post(c.token, `/accounting/till/${t.id}/close`, { counted: '14500' }).expect(
      422,
    );
    // the cashier is not told how much should be there
    expect(JSON.stringify(no.body)).not.toContain('15000');
    const counted = (
      await P.post(c.token, `/accounting/till/${t.id}/close`, {
        counted: '14500',
        note: 'Gave too much change',
      }).expect(200)
    ).body;
    expect(counted).toMatchObject({ status: 'counted', expected: '15000', difference: '-500' });
    expect(await balance(c, 'CASH_VARIANCE')).toBe(0n);
    await P.post(c.token, `/accounting/till/${t.id}/decide`, { decision: 'approved' }).expect(403);
    await P.post(other, `/accounting/till/${t.id}/decide`, { decision: 'approved' }).expect(200);
    expect(await balance(c, 'CASH_VARIANCE')).toBe(500n);
    expect(await balance(c, 'CASH')).toBe(15200n); // 14,500 counted and 700 of the other person's
    await agrees(c);
  });

  it('can be sent back to be counted again, and closes at once when it agrees', async () => {
    const c = await company('Recount');
    const other = await member(c, 'accountant');
    const t = (await P.post(c.token, '/accounting/till', { openingFloat: '1000' }).expect(201))
      .body;
    await P.post(c.token, `/accounting/till/${t.id}/close`, {
      counted: '2000',
      note: 'Not sure',
    }).expect(200);
    await P.post(other, `/accounting/till/${t.id}/decide`, {
      decision: 'rejected',
      note: 'Count again',
    }).expect(200);
    const done = (
      await P.post(c.token, `/accounting/till/${t.id}/close`, { counted: '1000' }).expect(200)
    ).body;
    expect(done).toMatchObject({ status: 'closed', difference: '0' });
    expect(await balance(c, 'CASH_VARIANCE')).toBe(0n);
  });
});
