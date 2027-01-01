import { describe, expect, it } from 'vitest';
import {
  accBalance,
  accountId,
  agrees,
  balance,
  bill,
  type Co,
  company,
  invoice,
  member,
  P,
  postJournal,
  sale,
  stockItem,
  supplier,
  TODAY,
  YEAR,
} from './framework-helpers.js';

// Things that were built but gave wrong figures or could not be put right: budgets, expected cash, the asset register
// after a valuation, reversals, the month-end checklist, signed-off reports, notes by year, group cash, the unadjusted
// trial balance and extra cash in a till.

const code = (c: Co, x: string) => accountId(c, `code = '${x}'`);
const journal = async (c: Co, type: string, dr: string, cr: string, kobo: string, memo = 'Test') =>
  postJournal(c, {
    date: TODAY,
    memo,
    type,
    lines: [
      { accountId: await code(c, dr), debit: kobo },
      { accountId: await code(c, cr), credit: kobo },
    ],
  });
const capital = (c: Co, kobo: string) => journal(c, 'J26', '1103', '3101', kobo, 'Capital');
/** Entries of one kind, the newest first. */
const entries = (c: Co, source: string) =>
  P.asBusiness(c.id, async (tx) =>
    (
      await tx.query(
        `SELECT id FROM journal_entries WHERE source_type = $1 ORDER BY entry_no DESC`,
        [source],
      )
    ).rows.map((r) => r.id as string),
  );
const reverse = (token: string, entryId: string) =>
  P.post(token, `/accounting/journal-entries/${entryId}/reverse`, { reason: 'Entered by mistake' });
const undo = async (c: Co, source: string) => {
  const [id] = await entries(c, source);
  const r = await reverse(c.token, id!);
  expect(r.body).toMatchObject({ reversalEntryId: expect.any(String) });
  return id!;
};
const overview = async (c: Co, q = '') =>
  (await P.get(c.token, `/accounting/management${q}`).expect(200)).body;
const report = async (c: Co, path: string) =>
  (await P.get(c.token, `/accounting/reports/${path}`).expect(200)).body;
const plus = (days: number) =>
  new Date(Date.parse(`${TODAY}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

async function asset(c: Co) {
  const cats = (await P.get(c.token, '/assets/categories').expect(200)).body.categories;
  const made = (
    await P.post(c.token, '/assets', {
      code: 'FA-1',
      name: 'Van',
      categoryId: cats.find((x: { code: string }) => x.code === 'IT').id,
      purchaseDate: TODAY,
      purchaseCost: '3600000',
      residualValue: '0',
      usefulLifeMonths: 36,
      postCapitalisation: true,
    }).expect(201)
  ).body;
  return (made.asset?.id ?? made.id) as string;
}

describe('figures that were wrong', () => {
  it('counts only the department of a budget, and takes refunds off', async () => {
    const c = await company('P24-Budget');
    await capital(c, '50000000');
    const [a, b] = [
      (await P.post(c.token, '/hr/departments', { name: 'Shop' }).expect(201)).body.id,
      (await P.post(c.token, '/hr/departments', { name: 'Store' }).expect(201)).body.id,
    ];
    const rent = await code(c, '6201');
    const bank = await code(c, '1103');
    const spend = (departmentId: string, kobo: string, back = false) =>
      postJournal(c, {
        date: TODAY,
        memo: 'Rent',
        type: 'J10',
        lines: [
          { accountId: rent, [back ? 'credit' : 'debit']: kobo, departmentId },
          { accountId: bank, [back ? 'debit' : 'credit']: kobo },
        ],
      });
    await spend(a, '1000000');
    await spend(a, '300000', true);
    await spend(b, '5000000');
    const period = (
      await P.post(c.token, '/budgeting/periods', {
        name: 'Year',
        startDate: `${YEAR}-01-01`,
        endDate: `${YEAR}-12-31`,
        status: 'open',
      }).expect(201)
    ).body.id;
    await P.post(c.token, '/budgeting/budgets', {
      periodId: period,
      departmentId: a,
      accountId: rent,
      categoryLabel: 'Rent',
      budgetAmountKobo: '2000000',
    }).expect(201);
    const s = (await P.get(c.token, `/budgeting/summary?periodId=${period}`).expect(200)).body;
    expect(s.totals).toMatchObject({ actualAmountKobo: '700000', varianceKobo: '1300000' });
  });

  it('works break-even out for the dates asked for, and cash by when it is due', async () => {
    const c = await company('P24-Cash');
    await capital(c, '10000000');
    await invoice(c, {
      dueDate: plus(45),
      lines: [{ description: 'Goods', quantity: '1', unitPrice: '500000', taxRateBp: 0 }],
    });
    await invoice(c, {
      dueDate: plus(120),
      lines: [{ description: 'Goods', quantity: '1', unitPrice: '900000', taxRateBp: 0 }],
    });
    await bill(c, await supplier(c), {
      unitPrice: '200000',
      accountId: await code(c, '6201'),
    });
    const now = (await overview(c)).analytics;
    expect(now.netRevenueKobo).toBe('1400000');
    expect(now.expectedCash.map((x: { cashKobo: string }) => x.cashKobo).at(-1)).toBe('10300000');
    expect(now.expectedCash[1]).toMatchObject({ days: 60, inKobo: '500000' });
    expect(now.expectedCash[2]).toMatchObject({ days: 90, inKobo: '0' });
    const before = (await overview(c, `?from=2020-01-01&to=2020-12-31`)).analytics;
    expect(before).toMatchObject({ netRevenueKobo: '0', cashKobo: '0', to: '2020-12-31' });
    await P.get(c.token, '/accounting/management?from=2021-01-01&to=2020-01-01').expect(422);
  });

  it('keeps adjustments, and their reversals, out of the unadjusted trial balance', async () => {
    const c = await company('P24-TB');
    await capital(c, '5000000');
    await P.post(c.token, '/accounting/management/leases', {
      title: 'Shop',
      lessorName: 'Landlord',
      commencementDate: TODAY,
      termMonths: 12,
      initialValueKobo: '1200000',
      monthlyPaymentKobo: '100000',
    }).expect(201);
    const lease = (await overview(c)).leases[0];
    await P.post(c.token, `/accounting/management/leases/${lease.id}/depreciation`, {
      date: TODAY,
      amountKobo: '100000',
    }).expect(201);
    const dep = async (stage: string) =>
      (await report(c, `trial-balance?from=${YEAR}-01-01&asOf=${TODAY}&view=${stage}`)).lines.some(
        (l: { code: string }) => l.code === '6501',
      );
    expect(await dep('unadjusted')).toBe(false);
    expect(await dep('adjusted')).toBe(true);
    await undo(c, 'lease_depreciation');
    expect(await dep('unadjusted')).toBe(false);
    await agrees(c);
  });

  it('takes money moved between companies out of the group cash flow', async () => {
    const [parent, child] = [await company('P24-Parent'), await company('P24-Child')];
    const join = (await P.post(child.token, '/accounting/group/code').expect(201)).body.code;
    await P.post(parent.token, '/accounting/group/companies', {
      code: join,
      ownershipBp: 10_000,
    }).expect(201);
    await capital(parent, '9000000');
    // the parent pays the child for goods
    const customerId = (
      await P.post(child.token, '/accounting/contacts', { name: 'Parent company' }).expect(201)
    ).body.id;
    const supplierId = await supplier(parent);
    const link = (c: Co, contactId: string, companyId: string) =>
      P.put(c.token, '/accounting/group/contacts', { contactId, companyId }).expect(200);
    await link(child, customerId, parent.id);
    await link(parent, supplierId, child.id);
    const flow = async () => {
      const r = (await P.get(parent.token, '/accounting/group/statements').expect(200)).body;
      const row = (key: string) =>
        r.cashFlow.find((x: { key?: string }) => x.key === key)?.amounts as string[] | undefined;
      return { operating: row('operating'), closing: row('closingCash'), way: row('onItsWay') };
    };
    await sale(child, customerId, '4000');
    await P.post(child.token, '/accounting/receipts', {
      contactId: customerId,
      receivedDate: TODAY,
      method: 'bank_transfer',
      amount: '400000',
    }).expect(201);
    const oneSide = await flow();
    // the child has it, the parent has not recorded paying it: no group cash came from outside
    expect(oneSide.operating!.at(-1)).toBe('0');
    expect(oneSide.way!.at(-1)).toBe('400000');
    expect(oneSide.closing!.at(-1)).toBe('9400000');

    const b = await bill(parent, supplierId, {
      unitPrice: '400000',
      accountId: await code(parent, '6201'),
    });
    const d = (
      await P.post(parent.token, '/accounting/supplier-payments', {
        paymentDate: TODAY,
        method: 'bank_transfer',
        contactId: supplierId,
        amount: '400000',
        allocations: [{ billId: b.id, amount: '400000' }],
      }).expect(201)
    ).body;
    await P.post(parent.token, `/workflow/instances/${d.workflowId}/submit`, {});
    await P.post(
      await member(parent, 'accountant'),
      `/workflow/instances/${d.workflowId}/approve`,
      {},
    );
    await P.post(parent.token, `/accounting/supplier-payments/${d.id}/post`, {}).expect(200);
    const both = await flow();
    expect(both.operating!.at(-1)).toBe('0');
    expect(both.way).toBeUndefined();
    expect(both.closing!.at(-1)).toBe('9000000');
  });

  it('holds extra cash in a till until someone says what it was', async () => {
    const c = await company('P24-Till');
    const other = await member(c, 'accountant');
    const t = (await P.post(c.token, '/accounting/till', { openingFloat: '0' }).expect(201)).body;
    await P.post(c.token, `/accounting/till/${t.id}/close`, {
      counted: '1500',
      note: 'More than there should be',
    }).expect(200);
    await P.post(other, `/accounting/till/${t.id}/decide`, { decision: 'approved' }).expect(200);
    expect(await balance(c, 'CASH_VARIANCE')).toBe(0n);
    expect(await balance(c, 'UNIDENTIFIED_RECEIPTS')).toBe(-1500n);
    await agrees(c);
    const classify = (accountId: string) =>
      P.post(other, `/accounting/till/${t.id}/classify`, { accountId, note: 'A sale not rung up' });
    await classify(await code(c, '6201')).then((r) => expect(r.status).toBe(422));
    const done = (await classify(await code(c, '4101')).expect(200)).body;
    expect(done.surplusHeld).toBe('0');
    expect(await balance(c, 'UNIDENTIFIED_RECEIPTS')).toBe(0n);
    await classify(await code(c, '4101')).then((r) => expect(r.status).toBe(409));
    await agrees(c);
  });
});

describe('the asset register follows valuations', () => {
  it('depreciates from the new value, and goes back when the valuation is reversed', async () => {
    const c = await company('P24-Asset');
    await capital(c, '20000000');
    const id = await asset(c);
    const value = async () => (await P.get(c.token, `/assets/${id}`).expect(200)).body;
    const change = (kind: string, amountKobo: string, over: object = {}) =>
      P.post(c.token, '/accounting/management/revaluations', {
        kind,
        assetId: id,
        date: TODAY,
        amountKobo,
        valuer: 'Valuer',
        basis: 'Market price',
        ...over,
      });
    await change('revaluation_up', '1400000', { monthsLeft: 25 }).expect(201);
    const up = await value();
    expect((up.asset ?? up).netBookValue).toBe('5000000');
    await agrees(c);
    const run = { periodYear: Number(YEAR), periodMonth: Number(TODAY.slice(5, 7)) };
    await P.post(c.token, '/assets/depreciation-runs', run).expect(200);
    const after = await value();
    expect((after.asset ?? after).netBookValue).toBe('4800000'); // 5,000,000 over 25 months
    await agrees(c);
    await change('impairment', '800000').expect(201);
    const down = await value();
    expect((down.asset ?? down).netBookValue).toBe('4000000');
    await agrees(c);
    await undo(c, 'asset_impairment');
    const back = await value();
    expect((back.asset ?? back).netBookValue).toBe('4800000');
    // what was depreciated on the higher value stays; the value it had without the valuation is the rest
    await undo(c, 'asset_revaluation');
    const plain = await value();
    expect((plain.asset ?? plain).netBookValue).toBe('3400000');
    await agrees(c);
  });
});

describe('putting entries right', () => {
  it('reverses a lease in order, and never twice', async () => {
    const c = await company('P24-Lease');
    await capital(c, '9000000');
    await P.post(c.token, '/accounting/management/leases', {
      title: 'Shop',
      lessorName: 'Landlord',
      commencementDate: TODAY,
      termMonths: 12,
      initialValueKobo: '1200000',
      monthlyPaymentKobo: '100000',
    }).expect(201);
    const { id } = (await overview(c)).leases[0];
    await P.post(c.token, `/accounting/management/leases/${id}/payments`, {
      date: TODAY,
      principalKobo: '100000',
      costKobo: '0',
    }).expect(201);
    const [first] = await entries(c, 'lease_recognition');
    expect((await reverse(c.token, first!)).body.code).toBe('USED_SINCE');
    const seen = (await P.get(c.token, `/accounting/journal-entries/${first}`).expect(200)).body;
    expect(seen).toMatchObject({ reversible: true, undoesRecord: true });
    const paid = await undo(c, 'lease_payment');
    expect((await reverse(c.token, paid)).status).toBe(409);
    expect((await overview(c)).leases[0].carryingLiabilityKobo).toBe('1200000');
    await undo(c, 'lease_recognition');
    expect((await overview(c)).leases[0].status).toBe('reversed');
    expect(await accBalance(c, await code(c, '2303'))).toBe(0n);
    await agrees(c);
  });

  it('waits for a second person when there is one', async () => {
    const c = await company('P24-Second');
    await capital(c, '9000000');
    const project = (
      await P.post(c.token, '/accounting/management/cwip', {
        title: 'Store',
        targetAccountId: await code(c, '1502'),
      }).expect(201)
    ).body;
    await P.post(c.token, `/accounting/management/cwip/${project.id}/spend`, {
      date: TODAY,
      amountKobo: '500000',
      description: 'Blocks',
    }).expect(201);
    const other = await member(c, 'accountant');
    const [spent] = await entries(c, 'cwip_spend');
    const asked = await reverse(c.token, spent!);
    expect(asked.body).toMatchObject({ requestId: expect.any(String) });
    expect(await accBalance(c, await code(c, '1511'))).toBe(500_000n);
    await P.post(other, `/accounting/posting-requests/${asked.body.requestId}/decide`, {
      decision: 'approved',
    }).expect(200);
    expect(await accBalance(c, await code(c, '1511'))).toBe(0n);
    expect((await overview(c)).cwipProjects[0].accumulatedKobo).toBe('0');
    await agrees(c);
  });

  it('opens a finished project again, and finishes it once more', async () => {
    const c = await company('P24-Project');
    await capital(c, '9000000');
    const { id } = (
      await P.post(c.token, '/accounting/management/cwip', {
        title: 'Store',
        targetAccountId: await code(c, '1502'),
      }).expect(201)
    ).body;
    const finish = () =>
      P.post(c.token, `/accounting/management/cwip/${id}/commission`, { date: TODAY }).expect(200);
    await P.post(c.token, `/accounting/management/cwip/${id}/spend`, {
      date: TODAY,
      amountKobo: '500000',
      description: 'Blocks',
    }).expect(201);
    await finish();
    expect((await reverse(c.token, (await entries(c, 'cwip_spend'))[0]!)).body.code).toBe(
      'USED_SINCE',
    );
    await undo(c, 'cwip_commission');
    expect((await overview(c)).cwipProjects[0]).toMatchObject({
      status: 'in_progress',
      assetId: null,
    });
    await agrees(c);
    await finish();
    expect(await accBalance(c, await code(c, '1502'))).toBe(500_000n);
    await agrees(c);
  });

  it('takes a production batch and development costs back step by step', async () => {
    const c = await company('P24-Batch');
    await capital(c, '9000000');
    const [raw, made] = [await stockItem(c, 'Dates'), await stockItem(c, 'Packs')];
    await P.post(c.token, '/inventory/stock-entries', {
      kind: 'opening',
      entryDate: TODAY,
      contraAccountId: await code(c, '3101'),
      lines: [{ itemId: raw, quantity: '100', unitCost: '50000' }],
    }).expect(201);
    const batch = (
      await P.post(c.token, '/accounting/v2-extras/production', {
        productItemId: made,
        date: TODAY,
        materials: [{ itemId: raw, quantity: '60' }],
      }).expect(201)
    ).body;
    await P.post(c.token, `/accounting/v2-extras/production/${batch.id}/overhead`, {
      date: TODAY,
      amountKobo: '1000000',
      description: 'Labour',
    }).expect(201);
    await P.post(c.token, `/accounting/v2-extras/production/${batch.id}/complete`, {
      date: TODAY,
      abnormalWasteKobo: '500000',
      finishedQuantity: '110',
    }).expect(200);
    expect((await reverse(c.token, (await entries(c, 'production_overhead'))[0]!)).body.code).toBe(
      'USED_SINCE',
    );
    await undo(c, 'production_complete');
    expect(await balance(c, 'INVENTORY')).toBe(2_000_000n);
    await agrees(c);
    await undo(c, 'production_overhead');
    const issued = await P.asBusiness(
      c.id,
      async (tx) =>
        (
          await tx.query(
            `SELECT s.journal_entry_id AS id FROM production_batches b JOIN stock_entries s ON s.id = b.materials_stock_entry_id`,
          )
        ).rows[0].id as string,
    );
    expect((await reverse(c.token, issued)).body).toMatchObject({
      reversalEntryId: expect.any(String),
    });
    expect(await balance(c, 'INVENTORY')).toBe(5_000_000n);
    await agrees(c);

    const dev = (
      await P.post(c.token, '/accounting/v2-extras/intangibles', {
        title: 'App',
        phase: 'development',
        criteriaMet: true,
        criteriaEvidence: 'Board paper on the plan',
        usefulLifeMonths: 36,
      }).expect(201)
    ).body;
    await P.post(c.token, `/accounting/v2-extras/intangibles/${dev.id}/spend`, {
      date: TODAY,
      amountKobo: '700000',
      description: 'Engineers',
    }).expect(201);
    await undo(c, 'intangible_spend');
    const all = (await P.get(c.token, '/accounting/v2-extras').expect(200)).body;
    expect(all.intangibleProjects[0].capitalised_kobo).toBe('0');
    expect(all.productionBatches[0].status).toBe('reversed');
    await agrees(c);
  });
});

describe('closing and signed-off reports', () => {
  it('asks for schedule lines that are due before a month is closed', async () => {
    const c = await company('P24-Close');
    await capital(c, '9000000');
    await P.post(c.token, '/accounting/schedules', {
      kind: 'prepayment',
      title: 'Rent',
      balanceAccountId: await code(c, '1210').catch(() => code(c, '1301')),
      recognitionAccountId: await code(c, '6201'),
      totalKobo: '1200000',
      startDate: TODAY,
      periods: 12,
      postInitial: true,
    }).expect(201);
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
    const list = (await P.get(c.token, `/accounting/fiscal-years/${pid}/checklist`).expect(200))
      .body;
    expect(list.checks.find((x: { key: string }) => x.key === 'schedules')).toMatchObject({
      status: expect.stringMatching(/attention|blocked/),
      detail: expect.stringContaining('1 period'),
    });
  });

  it('opens a signed-off report as it was, whatever is posted later', async () => {
    const c = await company('P24-Snap');
    await journal(c, 'J03', '1103', '4101', '1000000', 'Sale');
    const { id } = (
      await P.post(c.token, '/accounting/v2-extras/snapshots', {
        statementType: 'profit_and_loss',
        periodLabel: 'This year',
        fromDate: `${YEAR}-01-01`,
        asOfDate: TODAY,
      }).expect(201)
    ).body;
    const open = async () =>
      (await P.get(c.token, `/accounting/v2-extras/snapshots/${id}`).expect(200)).body;
    const signed = await open();
    expect(JSON.stringify(signed.payload)).toContain('1000000');
    await journal(c, 'J03', '1103', '4101', '2000000', 'Later sale');
    expect((await open()).payload).toEqual(signed.payload);
    const stranger = await company('P24-Other');
    await P.get(stranger.token, `/accounting/v2-extras/snapshots/${id}`).expect(404);
  });

  it('keeps the notes of each year', async () => {
    const c = await company('P24-Notes');
    await capital(c, '100000');
    const last = String(Number(YEAR) - 1);
    const save = (body: string, to: string) =>
      P.put(c.token, '/accounting/reports/notes/policies', { body, to }).expect(200);
    const note = async (y: string) =>
      (await report(c, `notes?from=${y}-01-01&to=${y}-12-31`)).notes.find(
        (n: { key: string }) => n.key === 'policies',
      );
    await save('Old words', `${last}-12-31`);
    expect(await note(YEAR)).toMatchObject({ body: 'Old words', carried: true });
    await save('New words', `${YEAR}-12-31`);
    expect(await note(YEAR)).toMatchObject({ body: 'New words', carried: false });
    expect(await note(last)).toMatchObject({ body: 'Old words', carried: false });
  });
});
