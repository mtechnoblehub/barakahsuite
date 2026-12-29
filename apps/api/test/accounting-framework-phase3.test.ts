import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { lagosDate } from '../src/accounting/sales.service.js';
import { TokenService } from '../src/auth/token.service.js';
import { DbService } from '../src/db/db.service.js';
import { insertAccounts, insertMappings } from '../src/platform/provisioning/chart-setup.js';
import { CLASSIC_CHART, CLASSIC_MAPPINGS } from '../src/platform/provisioning/classic-chart.js';
import { FakeVirtualAccountProvider } from '../src/virtual-accounts/fake.provider.js';
import { VirtualAccountsService } from '../src/virtual-accounts/virtual-accounts.service.js';
import { liveSession } from './helpers.js';
import { bootPlatform, PASSWORD, type Platform } from './platform-helpers.js';

// The management accounting framework, phase 3: advances, settlement, goods received, tax and virtual accounts.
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
const contact = async (c: Co, id: string) =>
  (await P.get(c.token, `/accounting/contacts/${id}`).expect(200)).body;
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
const keyAccount = (c: Co, key: string) =>
  accountId(c, `id = (SELECT account_id FROM account_mappings WHERE key='${key}')`);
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
const costOf = (c: Co) => accountId(c, `type='expense' AND subtype <> 'header' AND NOT is_control`);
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

describe('1. money customers pay in advance', () => {
  it('waits in its own account, then settles the invoice it is used on', async () => {
    const c = await company('Advance');
    const who = await customer(c);
    const r = await receive(c, who, '100000');
    expect(r.unallocated).toBe('100000');
    expect(await balance(c, 'CUSTOMER_ADVANCES')).toBe(-100000n);
    expect(await balance(c, 'AR_CONTROL')).toBe(0n);

    const inv = await sale(c, who, '600');
    expect((await contact(c, who)).balance).toBe('-40000');
    const used = await P.post(c.token, `/accounting/receipts/${r.id}/apply`, {
      allocations: [{ invoiceId: inv.id, amount: '60000' }],
    }).expect(200);
    expect(used.body.unallocated).toBe('40000');
    expect(await balance(c, 'CUSTOMER_ADVANCES')).toBe(-40000n);
    expect(await balance(c, 'AR_CONTROL')).toBe(0n);
    // moving it between accounts is not something the customer sees on a statement
    const st = (await P.get(c.token, `/accounting/contacts/${who}/statement`).expect(200)).body;
    expect(st.rows).toHaveLength(2);
    expect(st.closingBalance).toBe('-40000');
  });

  it('splits one receipt between the invoice and the advance, and a reversal undoes both and the later use', async () => {
    const c = await company('Split');
    const who = await customer(c);
    await sale(c, who, '300');
    const r = await receive(c, who, '50000');
    expect(await balance(c, 'CUSTOMER_ADVANCES')).toBe(-20000n);
    expect(await balance(c, 'AR_CONTROL')).toBe(0n);
    const next = await sale(c, who, '150');
    await P.post(c.token, `/accounting/receipts/${r.id}/apply`, {
      allocations: [{ invoiceId: next.id, amount: '15000' }],
    }).expect(200);
    await P.post(c.token, `/accounting/receipts/${r.id}/reverse`, { reason: 'Bounced' }).expect(
      200,
    );
    const b = await balances(c);
    expect([b.CUSTOMER_ADVANCES, b.AR_CONTROL, b.BANK_DEFAULT]).toEqual(['0', '45000', '0']);
    expect((await contact(c, who)).balance).toBe('45000');
  });

  it('can be refunded, not beyond what is left, and a refund can be reversed', async () => {
    const c = await company('Refund');
    const who = await customer(c);
    const r = await receive(c, who, '100000');
    expect((await refund(c, 'receipt', r.id, '100001')).body.code).toBe('INSUFFICIENT_CREDIT');
    const f = (await refund(c, 'receipt', r.id, '70000').expect(201)).body;
    let b = await balances(c);
    expect([b.CUSTOMER_ADVANCES, b.BANK_DEFAULT]).toEqual(['-30000', '30000']);
    expect((await P.get(c.token, `/accounting/receipts/${r.id}`).expect(200)).body).toMatchObject({
      refunded: '70000',
      unallocated: '30000',
    });
    const ageing = (await P.get(c.token, '/accounting/reports/receivables-ageing').expect(200))
      .body;
    expect(ageing.totals.unappliedCredit).toBe('30000');
    const st = (await P.get(c.token, `/accounting/contacts/${who}/statement`).expect(200)).body;
    expect(st.rows.at(-1)).toMatchObject({ type: 'customer_refund', document: f.number });
    const blocked = await P.post(c.token, `/accounting/receipts/${r.id}/reverse`, {
      reason: 'Bounced',
    });
    expect(blocked.body.code).toBe('RECEIPT_REFUNDED');
    await P.post(c.token, `/accounting/refunds/${f.id}/reverse`, { reason: 'Wrong one' }).expect(
      200,
    );
    await P.post(c.token, `/accounting/receipts/${r.id}/reverse`, { reason: 'Bounced' }).expect(
      200,
    );
    b = await balances(c);
    expect([b.CUSTOMER_ADVANCES, b.BANK_DEFAULT]).toEqual(['0', '0']);
  });

  it('only someone who may approve payments can give a refund', async () => {
    const c = await company('Refund role');
    const r = await receive(c, await customer(c), '1000');
    const clerk = { ...c, token: await member(c, 'sales') };
    expect((await refund(clerk, 'receipt', r.id, '1000')).status).toBe(403);
  });

  it('owes back what a credit note leaves over on a paid invoice', async () => {
    const c = await company('Return');
    const who = await customer(c);
    const inv = await sale(c, who, '1000');
    await receive(c, who, '100000');
    const d = await P.post(c.token, '/accounting/credit-notes', {
      invoiceId: inv.id,
      issueDate: TODAY,
      reason: 'Returned',
      lines: [{ description: 'Goods', quantity: '1', unitPrice: '25000', taxRateBp: 0 }],
    }).expect(201);
    await P.post(c.token, `/accounting/credit-notes/${d.body.id}/issue`).expect(200);
    expect(await balance(c, 'CUSTOMER_REFUNDS')).toBe(-25000n);
    expect(await balance(c, 'AR_CONTROL')).toBe(0n);
    await refund(c, 'credit_note', d.body.id, '25000').expect(201);
    expect(await balance(c, 'CUSTOMER_REFUNDS')).toBe(0n);
    expect((await contact(c, who)).balance).toBe('0');
  });
});

describe('2. card, POS and online money', () => {
  it('waits until the bank pays it out: 100,000 sold, 98,500 received, 1,500 fee', async () => {
    const c = await company('POS');
    const who = await customer(c);
    await sale(c, who, '100000');
    const r = await receive(c, who, '10000000', { method: 'pos' });
    expect(await balance(c, 'POS_SETTLEMENT')).toBe(10000000n);
    expect(await balance(c, 'BANK_DEFAULT')).toBe(0n);
    const settle = (received: string) =>
      P.post(c.token, '/accounting/settlements', {
        channel: 'pos',
        receiptIds: [r.id],
        date: TODAY,
        received,
      });
    expect((await settle('10000001')).body.code).toBe('SETTLEMENT_TOO_LARGE');
    const s = (await settle('9850000').expect(201)).body;
    expect(s).toMatchObject({ gross: '10000000', fee: '150000', net: '9850000', receipts: 1 });
    let b = await balances(c);
    expect([b.POS_SETTLEMENT, b.BANK_DEFAULT, b.PROCESSING_FEES]).toEqual([
      '0',
      '9850000',
      '150000',
    ]);
    expect((await settle('9850000')).body.code).toBe('RECEIPT_NOT_WAITING');
    const back = await P.post(c.token, `/accounting/receipts/${r.id}/reverse`, {
      reason: 'Disputed',
    });
    expect(back.body.code).toBe('RECEIPT_SETTLED');
    await P.post(c.token, `/accounting/settlements/${s.id}/reverse`, {
      reason: 'Wrong day',
    }).expect(200);
    b = await balances(c);
    expect([b.POS_SETTLEMENT, b.BANK_DEFAULT, b.PROCESSING_FEES]).toEqual(['10000000', '0', '0']);
    const o = (await P.get(c.token, '/accounting/settlements').expect(200)).body;
    expect(o).toMatchObject({ enabled: true, totals: { pos: '10000000', gateway: '0' } });
  });

  it('still goes straight to the bank for an existing business until it turns tracking on', async () => {
    const c = await classic('Classic POS');
    await P.asBusiness(c.id, (tx) =>
      tx.query(`UPDATE tenant_settings SET settlement_tracking=false`),
    );
    const who = await customer(c);
    await receive(c, who, '5000', { method: 'pos' });
    expect(await balance(c, 'BANK_DEFAULT')).toBe(5000n);
    await P.http
      .put('/accounting/settlements/setting')
      .set(auth(c.token))
      .send({ enabled: true })
      .expect(200);
    await receive(c, who, '7000', { method: 'pos' });
    const b = await balances(c);
    expect([b.BANK_DEFAULT, b.POS_SETTLEMENT]).toEqual(['5000', '7000']);
  });
});

describe('3. suppliers', () => {
  it('holds what is paid ahead of the bill as an advance, then uses it on the bill', async () => {
    const c = await company('Supplier advance');
    const s = await supplier(c);
    const p = await pay(c, s, { amount: '80000' });
    expect(await balance(c, 'SUPPLIER_ADVANCES')).toBe(80000n);
    expect(await balance(c, 'AP_CONTROL')).toBe(0n);
    const b = await bill(c, s, { unitPrice: '50000', accountId: await costOf(c) });
    await P.post(c.token, `/accounting/supplier-payments/${p.id}/apply`, {
      allocations: [{ billId: b.id, amount: '50000' }],
    }).expect(200);
    expect(await balance(c, 'SUPPLIER_ADVANCES')).toBe(30000n);
    expect(await balance(c, 'AP_CONTROL')).toBe(0n);
    await refund(c, 'payment', p.id, '30000').expect(201);
    const after = await balances(c);
    expect([after.SUPPLIER_ADVANCES, after.BANK_DEFAULT]).toEqual(['0', '-50000']);
  });

  it('keeps back withholding tax, clears the bill in full, and pays the tax over', async () => {
    const c = await company('WHT');
    const s = await supplier(c);
    const b = await bill(c, s, { unitPrice: '100000', accountId: await costOf(c) });
    const bad = await P.post(c.token, '/accounting/supplier-payments', {
      contactId: s,
      paymentDate: TODAY,
      method: 'bank_transfer',
      amount: '100000',
      whtAmount: '100000',
    });
    expect(bad.body.code).toBe('INVALID_WITHHOLDING');
    const p = await pay(c, s, { amount: '100000', whtAmount: '5000' });
    expect(p.wht).toBe('5000');
    let n = await balances(c);
    expect([n.AP_CONTROL, n.BANK_DEFAULT, n.WHT_PAYABLE]).toEqual(['0', '-95000', '-5000']);
    expect((await P.get(c.token, `/accounting/bills/${b.id}`).expect(200)).body.status).toBe(
      'paid',
    );
    const payTax = (amount: string) =>
      P.post(c.token, '/accounting/tax-payments', {
        tax: 'wht',
        date: TODAY,
        amount,
        method: 'bank_transfer',
      });
    expect((await payTax('5001')).body.code).toBe('MORE_THAN_OWED');
    const t = (await payTax('5000').expect(201)).body;
    n = await balances(c);
    expect([n.WHT_PAYABLE, n.BANK_DEFAULT]).toEqual(['0', '-100000']);
    await P.post(c.token, `/accounting/tax-payments/${t.id}/reverse`, { reason: 'Twice' }).expect(
      200,
    );
    expect(await balance(c, 'WHT_PAYABLE')).toBe(-5000n);
  });

  it('settles VAT with input VAT and money, and the VAT report still shows what was charged', async () => {
    const c = await company('VAT');
    await sale(c, await customer(c), '1000', 750);
    await bill(c, await supplier(c), {
      unitPrice: '40000',
      taxRateBp: 750,
      accountId: await costOf(c),
    });
    const report = async () =>
      (
        await P.get(
          c.token,
          `/accounting/reports/vat-summary?from=${YEAR}-01-01&to=${YEAR}-12-31`,
        ).expect(200)
      ).body;
    const before = await report();
    await P.post(c.token, '/accounting/tax-payments', {
      tax: 'vat',
      date: TODAY,
      amount: '4500',
      credits: { VAT_INPUT: '3000' },
      method: 'bank_transfer',
    }).expect(201);
    const n = await balances(c);
    expect([n.VAT_OUTPUT, n.VAT_INPUT, n.BANK_DEFAULT]).toEqual(['0', '0', '-4500']);
    const after = await report();
    expect([after.outputVat, after.inputVat]).toEqual(['7500', '3000']);
    expect(after.outputVat).toBe(before.outputVat);
  });
});

describe('4. goods received before the bill', () => {
  async function received(c: Co) {
    const s = await supplier(c);
    const item = (
      await P.post(c.token, '/accounting/items', {
        name: `Rice ${randomUUID().slice(0, 6)}`,
        unitPrice: '15000',
        trackStock: true,
      }).expect(201)
    ).body.id as string;
    const wh = (await P.get(c.token, '/inventory/warehouses').expect(200)).body;
    const po = (
      await P.post(c.token, '/procurement/purchase-orders', {
        contactId: s,
        orderDate: TODAY,
        expectedDate: TODAY,
        items: [{ description: 'Rice', itemId: item, orderedQty: 10, unitPriceKobo: '10000' }],
      }).expect(201)
    ).body;
    const grn = (
      await P.post(c.token, '/procurement/goods-receipts', {
        poId: po.id,
        warehouseId: (wh.warehouses ?? wh)[0].id,
        receivedDate: TODAY,
        items: [{ lineIdx: 0, receivedQty: 10, acceptedQty: 8, rejectedQty: 2 }],
      }).expect(201)
    ).body;
    return { s, item, grn };
  }
  const onHand = (c: Co, item: string) =>
    P.asBusiness(c.id, async (tx) => {
      const r = await tx.query(
        `SELECT COALESCE(SUM(quantity_milli),0)::int AS q FROM stock_balances WHERE item_id=$1`,
        [item],
      );
      return r.rows[0].q as number;
    });

  it('are stock on arrival, and the bill settles them without counting them twice', async () => {
    const c = await company('GRN');
    const { s, item, grn } = await received(c);
    let n = await balances(c);
    expect([n.INVENTORY, n.GOODS_RECEIVED]).toEqual(['80000', '-80000']);
    expect(await onHand(c, item)).toBe(8000);
    // ten billed at a little more: eight were here already, two arrive with the bill
    const b = await bill(c, s, {
      itemId: item,
      quantity: '10',
      unitPrice: '11000',
      accountId: await keyAccount(c, 'INVENTORY'),
    });
    n = await balances(c);
    expect(n).toMatchObject({
      INVENTORY: '102000',
      GOODS_RECEIVED: '0',
      PURCHASE_VARIANCE: '8000',
      AP_CONTROL: '-110000',
    });
    expect(await onHand(c, item)).toBe(10000);
    expect(b.goodsReceipts).toEqual([expect.objectContaining({ id: grn.id, value: '80000' })]);
    const cancel = () =>
      P.post(c.token, `/procurement/goods-receipts/${grn.id}/cancel`, { reason: 'Wrong goods' });
    expect((await cancel()).body.code).toBe('GRN_BILLED');
    await P.post(c.token, `/accounting/bills/${b.id}/cancel`, { reason: 'Wrong bill' }).expect(200);
    n = await balances(c);
    expect([n.INVENTORY, n.GOODS_RECEIVED, n.PURCHASE_VARIANCE]).toEqual(['80000', '-80000', '0']);
    expect(await onHand(c, item)).toBe(8000);
    expect((await cancel().expect(200)).body.po_status).toBe('approved');
    n = await balances(c);
    expect([n.INVENTORY, n.GOODS_RECEIVED]).toEqual(['0', '0']);
    expect(await onHand(c, item)).toBe(0);
    expect(await trial(c)).toBe('0');
  });
});

describe('5. money paid into the virtual account', () => {
  it('is held as unidentified until it is matched to a customer, and follows a bank reversal', async () => {
    const c = await company('VA');
    const va = P.app.get(VirtualAccountsService);
    const before = va.provider;
    Object.assign(va, { provider: new FakeVirtualAccountProvider() });
    const number = String(Math.floor(1e9 + Math.random() * 8e9));
    await P.asBusiness(c.id, async (tx) => {
      await tx.query(
        `INSERT INTO virtual_accounts (id, tenant_id, bank_key, provider, status, account_name, account_number, reference)
         SELECT $1,$2,(SELECT key FROM virtual_account_banks ORDER BY key LIMIT 1),'fake','active','Test',$3,$4
         ON CONFLICT (tenant_id) DO UPDATE SET status='active', account_number=EXCLUDED.account_number`,
        [randomUUID(), c.id, number, `BVA-${c.id}`],
      );
      await tx.query(
        `INSERT INTO virtual_account_directory (account_number, tenant_id, bank_key) SELECT $1,$2,(SELECT key FROM virtual_account_banks ORDER BY key LIMIT 1)`,
        [number, c.id],
      );
    });
    const payment = {
      providerPaymentId: randomUUID(),
      accountNumber: number,
      payerName: 'Musa',
      reference: null,
      amountKobo: 50000n,
      receivedAt: new Date(),
    };
    await va.recordPayments([{ ...payment, status: 'received' }]);
    await va.recordPayments([{ ...payment, status: 'received' }]);
    let n = await balances(c);
    expect([n.VIRTUAL_ACCOUNT, n.UNIDENTIFIED_RECEIPTS]).toEqual(['50000', '-50000']);
    const who = await customer(c);
    await sale(c, who, '300');
    const p = (await P.get(c.token, '/virtual-account').expect(200)).body.payments[0];
    expect(p).toMatchObject({ canAssign: true, receipt: null });
    const assign = () =>
      P.post(c.token, `/virtual-account/payments/${p.id}/assign`, { contactId: who });
    const r = (await assign().expect(200)).body;
    expect(r.unallocated).toBe('20000');
    expect((await assign()).body.code).toBe('ALREADY_ASSIGNED');
    n = await balances(c);
    expect([n.UNIDENTIFIED_RECEIPTS, n.AR_CONTROL, n.CUSTOMER_ADVANCES]).toEqual([
      '0',
      '0',
      '-20000',
    ]);
    // assigned to the wrong customer: reversing the receipt frees it to be assigned again
    await P.post(c.token, `/accounting/receipts/${r.id}/reverse`, {
      reason: 'Wrong customer',
    }).expect(200);
    await assign().expect(200);
    await va.recordPayments([{ ...payment, status: 'reversed' }]);
    n = await balances(c);
    expect(n).toMatchObject({
      VIRTUAL_ACCOUNT: '0',
      UNIDENTIFIED_RECEIPTS: '0',
      CUSTOMER_ADVANCES: '0',
      AR_CONTROL: '30000',
    });
    Object.assign(va, { provider: before });
  });
});

describe('6. a business on the classic chart', () => {
  it('gets the new accounts when it first needs them, and they move with it to the framework chart', async () => {
    const c = await classic('Classic');
    const who = await customer(c);
    await receive(c, who, '100000');
    const code = () =>
      P.asBusiness(
        c.id,
        async (tx) =>
          (
            await tx.query(
              `SELECT a.code FROM account_mappings m JOIN accounts a ON a.id=m.account_id WHERE m.key='CUSTOMER_ADVANCES'`,
            )
          ).rows[0].code as string,
      );
    expect(await code()).toBe('2160');
    expect(await balance(c, 'CUSTOMER_ADVANCES')).toBe(-100000n);
    await P.post(c.token, '/accounting/chart/framework-move').expect(200);
    expect(await code()).toBe('2108');
    expect(await balance(c, 'CUSTOMER_ADVANCES')).toBe(-100000n);
  });

  it('uses up credit recorded before advances had an account without moving anything', async () => {
    const c = await company('Old credit');
    const who = await customer(c);
    const r = await receive(c, who, '10000');
    // as it was recorded before: all of it against the receivable
    await P.asBusiness(c.id, async (tx) => {
      await tx.query(`UPDATE receipts SET advance_held=0 WHERE id=$1`, [r.id]);
    });
    const inv = await sale(c, who, '100');
    await P.post(c.token, `/accounting/receipts/${r.id}/apply`, {
      allocations: [{ invoiceId: inv.id, amount: '10000' }],
    }).expect(200);
    expect(await balance(c, 'CUSTOMER_ADVANCES')).toBe(-10000n);
    expect((await contact(c, who)).balance).toBe('0');
  });
});
