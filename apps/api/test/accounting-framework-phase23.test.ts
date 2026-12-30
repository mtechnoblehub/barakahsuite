import { describe, expect, it } from 'vitest';
import {
  accBalance,
  accountId,
  agrees,
  auth,
  balance,
  bill,
  type Co,
  company,
  customer,
  invoice,
  member,
  P,
  postJournal,
  supplier,
  TODAY,
} from './framework-helpers.js';

// Corrections to the accounting module v2.0: a second person for entries that rest on judgement, supplier payments
// that came back (AT44, TX030), deferred tax by movement, goodwill in the group statements, and legal hold.

const code = (c: Co, x: string) => accountId(c, `code = '${x}'`);
const capital = async (c: Co, kobo: string) =>
  postJournal(c, {
    date: TODAY,
    memo: 'Capital',
    type: 'J26',
    lines: [
      { accountId: await code(c, '1103'), debit: kobo },
      { accountId: await code(c, '3101'), credit: kobo },
    ],
  });
const waiting = async (token: string) =>
  (await P.get(token, '/accounting/posting-requests').expect(200)).body.requests as Array<{
    id: string;
    kind: string;
    mine: boolean;
    canDecide: boolean;
  }>;
const settle = (token: string, id: string, decision = 'approved', note?: string) =>
  P.post(token, `/accounting/posting-requests/${id}/decide`, {
    decision,
    ...(note ? { note } : {}),
  });

/** A payment drafted by the owner, agreed by an accountant, and made. */
async function pay(c: Co, body: object) {
  const d = (
    await P.post(c.token, '/accounting/supplier-payments', {
      paymentDate: TODAY,
      method: 'bank_transfer',
      ...body,
    }).expect(201)
  ).body;
  await P.post(c.token, `/workflow/instances/${d.workflowId}/submit`, {});
  await P.post(await member(c, 'accountant'), `/workflow/instances/${d.workflowId}/approve`, {});
  return (await P.post(c.token, `/accounting/supplier-payments/${d.id}/post`, {}).expect(200)).body;
}

describe('a second person for entries that rest on judgement', () => {
  it('holds each of them until someone else approves, and shows mistakes at once', async () => {
    const c = await company('P23-Second');
    const other = await member(c, 'accountant');
    const rou = await code(c, '1606');
    const buildings = await code(c, '1502');
    const lease = {
      title: 'Office',
      lessorName: 'Aso Properties',
      commencementDate: TODAY,
      termMonths: 24,
      initialValueKobo: '24000000',
      monthlyPaymentKobo: '1000000',
    };

    const asked = (await P.post(c.token, '/accounting/management/leases', lease).expect(201)).body;
    expect(asked.approval).toBe('requested');
    expect(await accBalance(c, rou)).toBe(0n);
    // trying it out left nothing behind
    const ov = (await P.get(c.token, '/accounting/management').expect(200)).body;
    expect(ov.leases).toEqual([]);

    expect((await settle(c.token, asked.requestId).expect(403)).body.code).toBe('SAME_PERSON');
    await settle(other, asked.requestId).expect(200);
    expect(await accBalance(c, rou)).toBe(24_000_000n);
    expect((await settle(other, asked.requestId).expect(409)).body.code).toBe('ALREADY_DECIDED');

    // a mistake is refused to the one who made it, and never waits
    const wrong = await P.post(c.token, '/accounting/management/revaluations', {
      kind: 'revaluation_up',
      assetAccountId: await code(c, '4101'),
      date: TODAY,
      amountKobo: '100',
      valuer: 'Valuer',
      basis: 'Market value',
    }).expect(422);
    expect(wrong.body.code).toBe('INVALID_ASSET_ACCOUNT');
    expect(await waiting(c.token)).toEqual([]);

    // one of each of the others
    await P.post(c.token, '/accounting/management/revaluations', {
      kind: 'revaluation_up',
      assetAccountId: buildings,
      date: TODAY,
      amountKobo: '5000000',
      valuer: 'Valuer',
      basis: 'Market value',
    }).expect(201);
    const provision = {
      kind: 'warranty',
      title: 'Warranty claims',
      provisionAccountId: await accountId(c, `type = 'liability' AND subtype = 'provision'`).catch(
        () => code(c, '2601'),
      ),
      expenseAccountId: await accountId(c, `code = '6501'`),
      amountKobo: '700000',
      date: TODAY,
    };
    await P.post(c.token, '/accounting/provisions', provision).expect(201);
    const filing = (
      await P.post(c.token, '/accounting/tax-compliance/filings', {
        taxType: 'cit',
        periodLabel: 'FY2026',
        periodStart: '2026-01-01',
        periodEnd: '2026-12-31',
        dueDate: '2027-06-30',
        accountingProfitKobo: '10000000',
        rateBp: 3000,
      }).expect(201)
    ).body;
    await P.post(c.token, `/accounting/tax-compliance/filings/${filing.id}/accrue`, {
      date: TODAY,
    }).expect(200);
    const open = await waiting(other);
    expect(open.map((x) => x.kind).sort()).toEqual(['provision', 'revaluation', 'tax_accrual']);
    expect(open.every((x) => x.canDecide && !x.mine)).toBe(true);
    expect(await accBalance(c, await code(c, '8101'))).toBe(0n);

    // a cashier may not decide, and a refusal posts nothing
    const reval = open.find((x) => x.kind === 'revaluation')!;
    await settle(await member(c, 'cashier'), reval.id).expect(403);
    await settle(other, reval.id, 'rejected', 'No report attached').expect(200);
    expect(await accBalance(c, buildings)).toBe(0n);
    for (const x of open.filter((o) => o !== reval)) await settle(other, x.id).expect(200);
    expect(await accBalance(c, await code(c, '8101'))).toBe(3_000_000n);
    expect(await waiting(other)).toEqual([]);
    await agrees(c);
  });
});

describe('a supplier payment the bank returned (AT44, TX030)', () => {
  it('makes the bills owed again, once, and keeps the payment in the history', async () => {
    const c = await company('P23-Returned');
    await capital(c, '100000000');
    const s = await supplier(c);
    const expense = await code(c, '6501');
    const b = await bill(c, s, { unitPrice: '3000000', accountId: expense });
    const bank = await balance(c, 'BANK_DEFAULT');

    // ₦50,000 paid, ₦1,500 of it withheld tax: the bill takes ₦30,000 and the rest waits as an advance
    const p = await pay(c, {
      contactId: s,
      amount: '5000000',
      whtAmount: '150000',
      allocations: [{ billId: b.id, amount: '3000000' }],
    });
    expect(await balance(c, 'SUPPLIER_ADVANCES')).toBe(2_000_000n);
    // part of the advance is used on a second bill later, by an entry of its own
    const b2 = await bill(c, s, { unitPrice: '1000000', accountId: expense });
    await P.post(c.token, `/accounting/supplier-payments/${p.id}/apply`, {
      allocations: [{ billId: b2.id, amount: '1000000' }],
    }).expect(200);
    expect(await balance(c, 'AP_CONTROL')).toBe(0n);
    await agrees(c);

    const back = (
      await P.post(c.token, `/accounting/supplier-payments/${p.id}/reverse`, {
        reason: 'Returned: wrong account number',
      }).expect(200)
    ).body;
    expect(back).toMatchObject({ status: 'reversed', unallocated: '0', allocations: [] });
    expect(back.reversalReason).toBe('Returned: wrong account number');
    expect(await balance(c, 'BANK_DEFAULT')).toBe(bank);
    expect(await balance(c, 'AP_CONTROL')).toBe(-4_000_000n);
    expect(await balance(c, 'SUPPLIER_ADVANCES')).toBe(0n);
    expect(await balance(c, 'WHT_PAYABLE')).toBe(0n);
    for (const [id, owed] of [
      [b.id, '3000000'],
      [b2.id, '1000000'],
    ])
      expect((await P.get(c.token, `/accounting/bills/${id}`).expect(200)).body.outstanding).toBe(
        owed,
      );
    const again = await P.post(c.token, `/accounting/supplier-payments/${p.id}/reverse`, {
      reason: 'Twice',
    }).expect(409);
    expect(again.body.code).toBe('ALREADY_REVERSED');
    await agrees(c);

    // the bill can be paid again
    await pay(c, {
      contactId: s,
      amount: '3000000',
      allocations: [{ billId: b.id, amount: '3000000' }],
    });
    await agrees(c);
  });

  it('refuses a draft, and someone who may not approve payments', async () => {
    const c = await company('P23-Draft');
    const s = await supplier(c);
    const d = (
      await P.post(c.token, '/accounting/supplier-payments', {
        contactId: s,
        paymentDate: TODAY,
        method: 'cash',
        amount: '1000',
      }).expect(201)
    ).body;
    const path = `/accounting/supplier-payments/${d.id}/reverse`;
    expect((await P.post(c.token, path, { reason: 'Too early' }).expect(409)).body.code).toBe(
      'NOT_POSTED',
    );
    await P.post(await member(c, 'cashier'), path, { reason: 'Not mine' }).expect(403);
  });
});

describe('deferred tax posts what changed (AT65)', () => {
  it('replaces the earlier position, across asset and liability, and back again', async () => {
    const c = await company('P23-Deferred');
    const [asset, liability, expense] = await Promise.all([
      code(c, '1902'),
      code(c, '2603'),
      code(c, '8102'),
    ]);
    const position = (carryingAmountKobo: string, taxBaseKobo: string, asOfDate = TODAY) =>
      P.post(c.token, '/accounting/tax-compliance/deferred-tax', {
        asOfDate,
        title: 'Plant',
        category: 'ppe',
        basisType: 'asset',
        carryingAmountKobo,
        taxBaseKobo,
        rateBp: 3000,
        postToLedger: true,
      });
    const books = async () => [
      await accBalance(c, asset),
      await accBalance(c, liability),
      await accBalance(c, expense),
    ];
    await position('100000000', '60000000').expect(201);
    expect(await books()).toEqual([0n, -12_000_000n, 12_000_000n]);
    // the same again changes nothing
    expect((await position('100000000', '60000000').expect(201)).body.movementKobo).toBe('0');
    expect(await books()).toEqual([0n, -12_000_000n, 12_000_000n]);
    // it falls, then turns into an asset
    await position('80000000', '60000000').expect(201);
    expect(await books()).toEqual([0n, -6_000_000n, 6_000_000n]);
    const turned = (await position('50000000', '60000000').expect(201)).body;
    expect(turned.movementKobo).toBe('-9000000');
    expect(await books()).toEqual([3_000_000n, 0n, -3_000_000n]);

    const ov = async () =>
      (await P.get(c.token, '/accounting/tax-compliance').expect(200)).body.deferredTax;
    expect(await ov()).toMatchObject({ totalAssetKobo: '3000000', totalLiabilityKobo: '0' });
    const early = await position('1', '0', '2026-01-01').expect(409);
    expect(early.body.code).toBe('LATER_POSITION_EXISTS');

    await P.post(c.token, `/accounting/tax-compliance/deferred-tax/${turned.id}/reverse`, {
      reason: 'Wrong tax base',
    }).expect(200);
    expect(await books()).toEqual([0n, -6_000_000n, 6_000_000n]);
    expect(await ov()).toMatchObject({ totalAssetKobo: '0', totalLiabilityKobo: '6000000' });
    await agrees(c);
  });
});

describe('goodwill in the group statements (IFRS 3)', () => {
  it('replaces what was paid with what was bought, and leaves both companies’ books alone', async () => {
    const parent = await company('P23-Parent');
    const sub = await company('P23-Sub');
    await capital(parent, '200000000');
    await capital(sub, '90000000');
    const invested = await code(parent, '1714');
    const buy = {
      subsidiaryName: 'Kano Logistics Ltd',
      acquisitionDate: TODAY,
      ownershipBp: 8000,
      considerationKobo: '80000000',
      nciKobo: '18000000',
      netAssetsFvKobo: '90000000',
      companyId: sub.id,
      investmentAccountId: invested,
    };
    const record = (over: object = {}) =>
      P.post(parent.token, '/accounting/v2-extras/acquisitions', { ...buy, ...over });
    expect((await record().expect(404)).body.code).toBe('COMPANY_NOT_FOUND');
    const join = (await P.post(sub.token, '/accounting/group/code', {}).expect(201)).body.code;
    await P.post(parent.token, '/accounting/group/companies', {
      code: join,
      ownershipBp: 8000,
    }).expect(201);
    expect((await record().expect(422)).body.code).toBe('INVESTMENT_NOT_RECORDED');
    await postJournal(parent, {
      date: TODAY,
      memo: 'Bought 80% of Kano Logistics',
      type: 'J28',
      lines: [
        { accountId: invested, debit: '80000000' },
        { accountId: await code(parent, '1103'), credit: '80000000' },
      ],
    });
    // recorded on its own first, as older ones were, then brought into the group
    const acq = (await record({ companyId: undefined, investmentAccountId: undefined }).expect(201))
      .body;
    expect(acq.goodwillKobo).toBe('8000000');
    type Line = { label: string; key?: string; amounts?: string[] };
    const sheet = async () => {
      const r = (await P.get(parent.token, '/accounting/group/statements').expect(200)).body;
      expect(r.balanced).toBe(true);
      const rows = r.balanceSheet as Line[];
      return (find: string) =>
        (rows.find((x) => x.key === find) ?? rows.find((x) => x.label.includes(find)))?.amounts?.at(
          -1,
        );
    };
    const before = await sheet();
    expect(before('goodwill')).toBeUndefined();
    expect(before('assets')).toBe('290000000');
    await P.post(parent.token, `/accounting/v2-extras/acquisitions/${acq.id}/link`, {
      companyId: sub.id,
      investmentAccountId: invested,
    }).expect(200);

    // cash 120m + 90m, goodwill 8m; equity is the parent's 200m and the other owners' 18m
    const after = await sheet();
    expect(after('goodwill')).toBe('8000000');
    expect(after('assets')).toBe('218000000');
    expect(after('equityOutside')).toBe('18000000');
    expect(after('equityOwners')).toBe('200000000');
    expect(await accBalance(parent, await code(parent, '1604'))).toBe(0n);
    expect((await record().expect(409)).body.code).toBe('ALREADY_LINKED');
    await agrees(parent);
    await agrees(sub);
  });
});

describe('legal hold and record retention', () => {
  it('stops every deletion while the hold is on, and keeps evidence of what is in the books', async () => {
    const c = await company('P23-Hold');
    const hold = (body: object) =>
      P.http.patch('/org/settings').set(auth(c.token)).send(body).expect(204);
    const draft = async () =>
      (
        await P.post(c.token, '/accounting/invoices', {
          contactId: await customer(c),
          issueDate: TODAY,
          lines: [{ description: 'Goods', quantity: '1', unitPrice: '10000', taxRateBp: 0 }],
        }).expect(201)
      ).body.id as string;
    const remove = (path: string) => P.http.delete(path).set(auth(c.token));
    const attach = async (id: string) =>
      (
        await P.post(c.token, `/attachments/invoice/${id}`, {
          name: 'proof.pdf',
          dataBase64: Buffer.from('%PDF-1.4\n%test\n').toString('base64'),
        }).expect(201)
      ).body.id as string;

    const id = await draft();
    const loose = await attach(id);
    await hold({ legalHold: true, legalHoldReason: 'Tax audit' });
    expect((await remove(`/accounting/invoices/${id}`).expect(409)).body.code).toBe('LEGAL_HOLD');
    expect((await remove(`/attachments/invoice/${id}/${loose}`).expect(409)).body.code).toBe(
      'LEGAL_HOLD',
    );
    await hold({ legalHold: false });
    await remove(`/attachments/invoice/${id}/${loose}`).expect(204);
    await remove(`/accounting/invoices/${id}`).expect(204);

    // with no hold, the evidence of a posted document still stays for the retention period
    const issued = await invoice(c, {
      lines: [{ description: 'Goods', quantity: '1', unitPrice: '10000', taxRateBp: 0 }],
    });
    const kept = await attach(issued.id);
    expect((await remove(`/attachments/invoice/${issued.id}/${kept}`).expect(409)).body.code).toBe(
      'EVIDENCE_KEPT',
    );
  });
});
