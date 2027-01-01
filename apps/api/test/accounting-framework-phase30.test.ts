// Accrued rent and investment profit, guarantees, pledges, transfers of debt, regular donations and donor statements.
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  agrees,
  balance,
  bill,
  type Co,
  company,
  customer,
  P,
  sale,
  supplier,
  TODAY,
  trial,
} from './framework-helpers.js';
import { migratorPool } from './helpers.js';

const N = (naira: number) => String(naira * 100);
const K = (naira: number) => BigInt(naira) * 100n;

const party = async (c: Co, contactId?: string) =>
  (
    await P.post(c.token, '/islamic/financing/parties', {
      name: `Party ${randomUUID().slice(0, 6)}`,
      kind: 'business',
      contactId,
    }).expect(201)
  ).body.id as string;
const contract = async (c: Co, type: string, side: string, amount: number, partyId?: string) => {
  const r = await P.post(c.token, '/islamic/financing/contracts', {
    type,
    side,
    partyId: partyId ?? (await party(c)),
    title: `${type} for the test`,
    startDate: TODAY,
    amountKobo: N(amount),
    ...(type === 'diminishing_musharakah' && side === 'received'
      ? { capitalTreatment: 'liability' }
      : {}),
  }).expect(201);
  await P.post(c.token, `/islamic/financing/contracts/${r.body.id}/approve`, {
    shariahApprovedBy: 'Sheikh Adviser',
    shariahReference: 'SR-1',
  }).expect(200);
  return r.body.id as string;
};
const event = (c: Co, id: string, kind: string, naira: number, more: object = {}) =>
  P.post(c.token, `/islamic/financing/contracts/${id}/events`, {
    kind,
    amountKobo: N(naira),
    date: TODAY,
    proof: 'Seen and filed',
    ...more,
  });
const undo = (c: Co, eventId: string) =>
  P.post(c.token, `/islamic/financing/events/${eventId}/reverse`, {
    date: TODAY,
    reason: 'Recorded by mistake',
  });
const books = async (c: Co, want: Record<string, number>) => {
  const got: Record<string, string> = {};
  for (const k of Object.keys(want)) got[k] = (await balance(c, k)).toString();
  expect(got).toEqual(
    Object.fromEntries(Object.entries(want).map(([k, v]) => [k, K(v).toString()])),
  );
  await agrees(c);
  expect(await trial(c)).toBe('0');
};
const accountOf = (c: Co, type: string) =>
  P.asBusiness(
    c.id,
    async (tx) =>
      (
        await tx.query(
          `SELECT id FROM accounts WHERE type=$1 AND NOT is_control AND subtype <> 'header' AND is_active ORDER BY code LIMIT 1`,
          [type],
        )
      ).rows[0].id as string,
  );

describe('rent and investment profit counted when due', () => {
  it('rent is earned when due, collected once, and the rest can be given up', async () => {
    const c = await company('Rent due');
    const id = await contract(c, 'ijarah', 'provided', 1_000_000);
    await event(c, id, 'asset_bought', 1_000_000).expect(201);
    await event(c, id, 'rent_due', 60_000, { proof: undefined }).expect(422);
    await event(c, id, 'rent_due', 60_000).expect(201);
    await books(c, { RENT_RECEIVABLE: 60_000, IJARAH_INCOME: -60_000 });
    await event(c, id, 'rent_collected', 60_001).expect(422);
    await event(c, id, 'rent_collected', 50_000).expect(201);
    await event(c, id, 'rent_written_off', 10_000).expect(201);
    await books(c, { RENT_RECEIVABLE: 0, IJARAH_INCOME: -60_000, INVESTMENT_LOSS: 10_000 });
  });

  it('profit declared to us is not profit we owe', async () => {
    const c = await company('Profit due');
    const partyId = await party(c);
    const id = await contract(c, 'mudarabah', 'provided', 500_000, partyId);
    await event(c, id, 'invested', 500_000).expect(201);
    await event(c, id, 'income_due', 40_000).expect(201);
    const list = await P.get(c.token, '/islamic/financing/parties').expect(200);
    expect(list.body.parties.find((p: { id: string }) => p.id === partyId)).toMatchObject({
      profit_owed_kobo: '0',
      profit_due_kobo: N(40_000),
      provided_kobo: N(500_000),
    });
    await books(c, {
      INVESTMENT_INCOME_DUE: 40_000,
      MUDARABAH_PROFIT: -40_000,
      FINANCIER_PROFIT: 0,
    });
    await P.post(c.token, `/islamic/financing/contracts/${id}/close`, {
      reason: 'Finished',
    }).expect(409);
    await event(c, id, 'income_collected', 40_000).expect(201);
    await books(c, { INVESTMENT_INCOME_DUE: 0, MUDARABAH_PROFIT: -40_000 });
  });

  it('rent we owe a partner is a cost when due, and owed until paid', async () => {
    const c = await company('Rent owed');
    const id = await contract(c, 'diminishing_musharakah', 'received', 300_000);
    await event(c, id, 'share_funded', 300_000).expect(201);
    await event(c, id, 'rent_due', 9_000).expect(201);
    await books(c, { FINANCING_COST: 9_000, FINANCIER_PROFIT: -9_000 });
    await event(c, id, 'rent_due_paid', 9_000).expect(201);
    await books(c, { FINANCING_COST: 9_000, FINANCIER_PROFIT: 0 });
  });
});

describe('Kafala', () => {
  it('a guarantee is only noted until we expect to pay, then a cost, and can be claimed back', async () => {
    const c = await company('Guarantee given');
    const id = await contract(c, 'kafala', 'provided', 100_000);
    const notes = async () =>
      (await P.get(c.token, `/accounting/reports/notes?to=${TODAY}`).expect(200)).body
        .contingencies;
    expect(await notes()).toMatchObject([{ amountKobo: N(100_000) }]);
    await event(c, id, 'call_expected', 30_000).expect(201);
    await books(c, { GUARANTEE_OBLIGATION: -30_000, GUARANTEE_COST: 30_000 });
    expect(await notes()).toMatchObject([{ amountKobo: N(70_000) }]);
    await event(c, id, 'claim_back', 1_000).expect(422);
    const paid = await event(c, id, 'expected_paid', 30_000).expect(201);
    await event(c, id, 'claim_back', 30_001).expect(422);
    await event(c, id, 'claim_back', 20_000).expect(201);
    await undo(c, paid.body.id).expect(409);
    await event(c, id, 'paid_for_them', 70_001).expect(422);
    await event(c, id, 'paid_for_them', 70_000).expect(201);
    expect(await notes()).toEqual([]);
    await event(c, id, 'paid_back', 85_000).expect(201);
    await event(c, id, 'loss', 5_000).expect(201);
    await books(c, { GUARANTEE_OBLIGATION: 0, GUARANTEE_RECEIVABLE: 0, GUARANTEE_COST: 15_000 });
  });

  it('a guarantor who pays our supplier is owed instead of the supplier', async () => {
    const c = await company('Guaranteed');
    const s = await supplier(c);
    await bill(c, s, { unitPrice: N(80000), accountId: await accountOf(c, 'expense') });
    const id = await contract(c, 'kafala', 'received', 100_000);
    await event(c, id, 'paid_supplier', 80_000).expect(422);
    await event(c, id, 'paid_supplier', 80_001, { contactId: s }).expect(422);
    const e = await event(c, id, 'paid_supplier', 80_000, { contactId: s }).expect(201);
    await books(c, { AP_CONTROL: 0, GUARANTOR_OWED: -80_000 });
    await undo(c, e.body.id).expect(200);
    await books(c, { AP_CONTROL: -80_000, GUARANTOR_OWED: 0 });
    await event(c, id, 'paid_other', 5_000, { accountId: await accountOf(c, 'expense') }).expect(
      201,
    );
    await event(c, id, 'repaid', 5_000).expect(201);
    await books(c, { GUARANTOR_OWED: 0 });
  });
});

describe('Rahn', () => {
  it('pledged goods stay out of the books until sold, and the money settles only what is owed', async () => {
    const c = await company('Pledge held');
    const who = await customer(c);
    await sale(c, who, '50000');
    const id = await contract(c, 'rahn', 'received', 90_000);
    await event(c, id, 'goods_in', 90_000).expect(201);
    await books(c, { PLEDGE_RECEIVED: 0, AR_CONTROL: 50_000 });
    const notes = await P.get(c.token, `/accounting/reports/notes?to=${TODAY}`).expect(200);
    expect(notes.body.contingencies).toMatchObject([{ amountKobo: N(90_000) }]);
    await event(c, id, 'goods_sold', 75_000).expect(422);
    await event(c, id, 'goods_sold', 75_000, { valueKobo: N(90_000) }).expect(201);
    await books(c, { PLEDGE_RECEIVED: -75_000 });
    await event(c, id, 'applied', 60_000, { contactId: who }).expect(422);
    await event(c, id, 'applied', 50_000, { contactId: who }).expect(201);
    await event(c, id, 'cash_back', 25_000).expect(201);
    await books(c, { PLEDGE_RECEIVED: 0, AR_CONTROL: 0 });
    await P.post(c.token, `/islamic/financing/contracts/${id}/close`, { reason: 'Settled' }).expect(
      200,
    );
  });

  it('money we pledge stays ours until it is given back or kept', async () => {
    const c = await company('Pledge given');
    const id = await contract(c, 'rahn', 'provided', 20_000);
    await event(c, id, 'cash_out', 20_000).expect(201);
    await books(c, { PLEDGE_PAID: 20_000 });
    await event(c, id, 'cash_returned', 15_000).expect(201);
    await event(c, id, 'lost', 5_000).expect(201);
    await books(c, { PLEDGE_PAID: 0, INVESTMENT_LOSS: 5_000 });
  });
});

describe('Hawala', () => {
  it('a customer pays our supplier from what they owe us', async () => {
    const c = await company('Debt passed on');
    const who = await customer(c);
    const s = await supplier(c);
    await sale(c, who, '70000');
    await bill(c, s, { unitPrice: N(60000), accountId: await accountOf(c, 'expense') });
    const loose = await contract(c, 'hawala', 'provided', 60_000);
    const refused = await event(c, loose, 'passed_to_debtor', 60_000, { contactId: s }).expect(422);
    expect(refused.body.code).toBe('PARTY_NOT_LINKED');
    const id = await contract(c, 'hawala', 'provided', 60_000, await party(c, who));
    await event(c, id, 'passed_to_debtor', 60_000, { contactId: s }).expect(201);
    await books(c, { AR_CONTROL: 10_000, AP_CONTROL: 0, HAWALA_PAYABLE: 0 });
  });

  it('a debt we take over is paid by us and collected from the debtor', async () => {
    const c = await company('Debt taken over');
    const who = await customer(c);
    await sale(c, who, '30000');
    const id = await contract(c, 'hawala', 'received', 90_000);
    await event(c, id, 'took_over_claim', 40_000).expect(201);
    await event(c, id, 'payer_changed', 30_000, { contactId: who }).expect(201);
    await books(c, { AR_CONTROL: 0, HAWALA_PAYABLE: -40_000 });
    await event(c, id, 'paid', 40_000).expect(201);
    await event(c, id, 'collected', 65_000).expect(201);
    await event(c, id, 'loss', 5_000).expect(201);
    await books(c, { HAWALA_PAYABLE: 0, HAWALA_RECEIVABLE: 0, INVESTMENT_LOSS: 5_000 });
  });
});

describe('regular donations and donor statements', () => {
  it('a promise is not money; what arrives is a donation, once', async () => {
    const c = await company('Regular giving');
    const admin = migratorPool();
    await admin.query(
      `UPDATE subscriptions SET plan_version_id = (SELECT pv.id FROM plan_versions pv JOIN plans p ON p.id = pv.plan_id
         WHERE p.key = 'zakah-waqf-foundation' AND pv.is_current) WHERE tenant_id = $1`,
      [c.id],
    );
    await admin.end();
    const fund = await P.post(c.token, '/islamic/funds', {
      fundType: 'sadaqah',
      code: 'SAD',
      name: 'Sadaqah',
      purpose: 'Relief for families',
    });
    expect(fund.status, JSON.stringify(fund.body)).toBe(201);
    const donor = await P.post(c.token, '/islamic/donors', {
      donorType: 'individual',
      name: 'Aisha',
      anonymous: false,
    });
    expect(donor.status, JSON.stringify(donor.body)).toBe(201);
    const lastWeek = new Date(Date.parse(TODAY) - 7 * 86_400_000).toISOString().slice(0, 10);
    const plan = await P.post(c.token, '/foundation/giving-plans', {
      donorId: donor.body.id,
      fundId: fund.body.id,
      amountKobo: N(5_000),
      method: 'bank_transfer',
      frequency: 'weekly',
      firstDate: lastWeek,
    }).expect(201);
    const plans = async () =>
      (await P.get(c.token, `/foundation/giving-plans?donorId=${donor.body.id}`).expect(200)).body;
    expect(await plans()).toMatchObject({ waitingCount: 2, waitingKobo: N(10_000) });
    const settle = (body: object) =>
      P.post(c.token, `/foundation/giving-plans/${plan.body.id}/settle`, body);
    await settle({ dueDate: lastWeek, outcome: 'missed' }).expect(201);
    await settle({ dueDate: '2020-01-01', outcome: 'missed' }).expect(422);
    const both = await Promise.all(
      [1, 2].map(() => settle({ dueDate: TODAY, outcome: 'received', amountKobo: N(4_000) })),
    );
    expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
    const after = await plans();
    expect(after).toMatchObject({ waitingCount: 0 });
    expect(after.plans[0]).toMatchObject({
      received_count: 1,
      missed_count: 1,
      received_kobo: N(4_000),
    });
    const st = `/foundation/donors/${donor.body.id}/statement?from=${TODAY}&to=${TODAY}`;
    const json = await P.get(c.token, st).expect(200);
    expect(json.body).toMatchObject({
      donor: { name: 'Aisha' },
      moneyKobo: N(4_000),
      goodsKobo: '0',
      funds: [{ gifts: 1, moneyKobo: N(4_000) }],
    });
    const pdf = await P.get(c.token, `${st}&format=pdf`).expect(200);
    expect(pdf.headers['content-type']).toContain('application/pdf');

    // what fell while it was paused is not asked for afterwards
    const status = (s: string) =>
      P.post(c.token, `/foundation/giving-plans/${plan.body.id}/status`, { status: s }).expect(201);
    await status('paused');
    expect((await plans()).plans[0]).toMatchObject({ waiting: [], next_date: null });
    await status('active');
    expect((await plans()).plans[0].next_date).not.toBeNull();
    await status('ended');
    await P.post(c.token, `/foundation/giving-plans/${plan.body.id}/status`, {
      status: 'active',
    }).expect(409);
    await agrees(c);
  });
});

describe('a pension contract and payroll share one account', () => {
  it('is counted under pension to pay, so the checks still agree', async () => {
    const c = await company('Pension Contract');
    const id = await contract(c, 'non_interest_pension', 'received', 1_000);
    await event(c, id, 'accrue', 300).expect(201);
    await books(c, { PENSION_PAYABLE: -300, EMPLOYER_PENSION_EXPENSE: 300 });
    await event(c, id, 'remit', 100).expect(201);
    await books(c, { PENSION_PAYABLE: -200, EMPLOYER_PENSION_EXPENSE: 300 });
  });
});
