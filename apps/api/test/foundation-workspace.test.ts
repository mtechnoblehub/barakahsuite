import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migratorPool } from './helpers.js';
import { bootPlatform, PASSWORD, type Platform } from './platform-helpers.js';

let P: Platform;
const admin = migratorPool();
const today = new Date().toISOString().slice(0, 10);

async function loginTenant(email: string): Promise<string> {
  const res = await P.http.post('/auth/login').send({ email, password: PASSWORD }).expect(200);
  return res.body.accessToken as string;
}

async function moveToPlan(tenantId: string, planKey: string) {
  await admin.query(
    `UPDATE subscriptions SET plan_version_id = (
       SELECT pv.id FROM plan_versions pv JOIN plans p ON p.id = pv.plan_id
        WHERE p.key = $2 AND pv.is_current)
      WHERE tenant_id = $1`,
    [tenantId, planKey],
  );
}

describe('Zakah & Waqf plan: the charity workspace', () => {
  beforeAll(async () => {
    P = await bootPlatform();
  });
  afterAll(async () => {
    await P.close();
    await admin.end();
  });

  it('is its own tier with charity modules, not the Growth modules', async () => {
    const r = await P.http.get('/billing/plans').expect(200);
    const plan = (r.body.plans as Array<{ key: string; tier: string; modules: string[] }>).find(
      (p) => p.key === 'zakah-waqf-foundation',
    )!;
    expect(plan.tier).toBe('foundation');
    expect(plan.modules).toEqual(
      expect.arrayContaining([
        'foundation',
        'islamic',
        'accounting',
        'hr',
        'payroll',
        'projects',
        'funding',
      ]),
    );
    for (const m of ['inventory', 'crm', 'assets', 'documents'])
      expect(plan.modules).not.toContain(m);
  });

  it('keeps the workspace to the Zakah & Waqf plan', async () => {
    const biz = await P.business(`Growth Co ${P.stamp}`, { confirm: true });
    const token = await loginTenant(biz.email);
    const r = await P.get(token, '/foundation/overview').expect(402);
    expect(r.body.code).toBe('MODULE_NOT_IN_PLAN');
  });

  it('runs donors, donations, beneficiaries, asnaf rules, allocation and reports', async () => {
    const biz = await P.business(`Al-Khair Foundation ${P.stamp}`, { confirm: true });
    await moveToPlan(biz.id, 'zakah-waqf-foundation');
    const owner = await loginTenant(biz.email);

    const access = await P.get(owner, '/me/access').expect(200);
    expect(access.body.plan.modules).toContain('foundation');
    expect(access.body.plan.modules).not.toContain('inventory');

    // a second approver for the four-eyes disbursement rule
    const roles = await P.get(owner, '/org/roles').expect(200);
    const ownerRole = (roles.body.roles as Array<{ id: string; key: string }>).find(
      (x) => x.key === 'owner',
    )!;
    const approverEmail = `trustee.${P.stamp}@dir.test`;
    await P.post(owner, '/org/invitations', { email: approverEmail, roleId: ownerRole.id }).expect(
      201,
    );
    await P.http
      .post('/org/invitations/accept')
      .send({
        token: P.mail.last('invitation', approverEmail)!.token,
        name: 'Trustee',
        password: PASSWORD,
      })
      .expect(201);
    const trustee = await loginTenant(approverEmail);

    // standard funds, once
    const setup = await P.post(owner, '/foundation/setup').expect(201);
    expect(setup.body.created).toEqual([
      'Zakah Fund',
      'Cash Waqf Fund',
      'Sadaqah Fund',
      'General Donations Fund',
    ]);
    expect((await P.post(owner, '/foundation/setup').expect(201)).body.created).toEqual([]);
    const funds = (await P.get(owner, '/islamic/funds').expect(200)).body.funds as Array<{
      id: string;
      fund_type: string;
    }>;
    const zakahFund = funds.find((f) => f.fund_type === 'zakah')!.id;
    const waqfFund = funds.find((f) => f.fund_type === 'waqf')!.id;

    // donor and donation
    const donor = await P.post(owner, '/islamic/donors', {
      donorType: 'individual',
      name: 'Aisha Bello',
      email: 'aisha@example.ng',
    }).expect(201);
    await P.post(owner, '/islamic/donations', {
      donorId: donor.body.id,
      fundId: zakahFund,
      amountKobo: '1000000',
      donationDate: today,
      method: 'bank_transfer',
    }).expect(201);
    await P.http
      .patch(`/foundation/donors/${donor.body.id}`)
      .set({ Authorization: `Bearer ${owner}` })
      .send({ phone: '+234 803 111 2222' })
      .expect(200);
    const donors = await P.get(owner, '/foundation/donors').expect(200);
    const d = (donors.body.donors as Array<Record<string, unknown>>).find(
      (x) => x.id === donor.body.id,
    )!;
    expect(d).toMatchObject({ gifts: 1, total_kobo: '1000000', phone: '+234 803 111 2222' });
    const donorDetail = await P.get(owner, `/foundation/donors/${donor.body.id}`).expect(200);
    expect(donorDetail.body.donations).toHaveLength(1);
    const filtered = await P.http
      .get('/foundation/donations')
      .query({ fundType: 'zakah', from: today, to: today })
      .set({ Authorization: `Bearer ${owner}` })
      .expect(200);
    expect(filtered.body).toMatchObject({ count: 1, totalKobo: '1000000' });

    // Zakah goes only to the eight asnaf
    const welfare = await P.post(owner, '/islamic/beneficiaries', {
      name: 'Community Borehole Committee',
      category: 'general_welfare',
    }).expect(201);
    const blocked = await P.post(owner, '/islamic/disbursements', {
      fundId: zakahFund,
      beneficiaryId: welfare.body.id,
      amountKobo: '100000',
      purpose: 'Borehole repair',
      disbursementDate: today,
      method: 'bank_transfer',
    }).expect(422);
    expect(blocked.body.code).toBe('ZAKAH_ASNAF_ONLY');
    const needy = await P.post(owner, '/islamic/beneficiaries', {
      name: 'Hauwa Musa Household',
      category: 'miskin',
      householdSize: 5,
    }).expect(201);

    // Waqf capital is never paid out or allocated for spending
    const waqfOut = await P.post(owner, '/islamic/disbursements', {
      fundId: waqfFund,
      beneficiaryId: needy.body.id,
      amountKobo: '100',
      purpose: 'Should not leave the endowment',
      disbursementDate: today,
      method: 'cash',
    }).expect(409);
    expect(waqfOut.body.code).toBe('WAQF_CAPITAL_PROTECTED');

    // allocate part of the Zakah fund to a programme
    const prog = await P.post(owner, '/projects', {
      code: 'PRG-FOOD',
      name: 'Ramadan Food Packs',
      startDate: today,
      budget: '5000000',
    }).expect(201);
    const waqfAlloc = await P.post(owner, '/foundation/allocations', {
      fundId: waqfFund,
      projectId: prog.body.id,
      amountKobo: '100',
      allocationDate: today,
    }).expect(409);
    expect(waqfAlloc.body.code).toBe('WAQF_CAPITAL_PROTECTED');
    const over = await P.post(owner, '/foundation/allocations', {
      fundId: zakahFund,
      projectId: prog.body.id,
      amountKobo: '2000000',
      allocationDate: today,
    }).expect(409);
    expect(over.body.code).toBe('ALLOCATION_EXCEEDS_BALANCE');
    await P.post(owner, '/foundation/allocations', {
      fundId: zakahFund,
      projectId: prog.body.id,
      amountKobo: '600000',
      allocationDate: today,
      note: 'Ramadan 1448',
    }).expect(201);

    // the allocated part is reserved for that programme
    const reserved = await P.post(owner, '/islamic/disbursements', {
      fundId: zakahFund,
      beneficiaryId: needy.body.id,
      amountKobo: '500000',
      purpose: 'Rent support',
      disbursementDate: today,
      method: 'bank_transfer',
    }).expect(409);
    expect(reserved.body.code).toBe('INSUFFICIENT_FUND_BALANCE');
    const disb = await P.post(owner, '/islamic/disbursements', {
      fundId: zakahFund,
      beneficiaryId: needy.body.id,
      amountKobo: '500000',
      purpose: 'Food pack',
      disbursementDate: today,
      method: 'bank_transfer',
      projectId: prog.body.id,
    }).expect(201);
    await P.post(trustee, `/islamic/disbursements/${disb.body.id}/decide`, {
      decision: 'approved',
    }).expect(201);
    await P.post(trustee, `/islamic/disbursements/${disb.body.id}/pay`).expect(201);

    const alloc = await P.get(owner, '/foundation/allocations').expect(200);
    const zRow = (alloc.body.funds as Array<Record<string, string>>).find(
      (f) => f.id === zakahFund,
    )!;
    expect(zRow).toMatchObject({
      balance_kobo: '500000',
      reserved_kobo: '100000',
      unallocated_kobo: '400000',
    });
    expect(alloc.body.programmes[0]).toMatchObject({
      project_name: 'Ramadan Food Packs',
      allocated_kobo: '600000',
      spent_kobo: '500000',
      remaining_kobo: '100000',
    });

    // Zakah fund summary by asnaf
    const zakah = await P.get(owner, '/foundation/funds/zakah').expect(200);
    expect(zakah.body.totals).toMatchObject({ balanceKobo: '500000', distributedKobo: '500000' });
    expect(zakah.body.byCategory).toEqual([
      expect.objectContaining({ category: 'miskin', total_kobo: '500000', beneficiaries: 1 }),
    ]);
    await P.get(owner, '/foundation/funds/not-a-fund').expect(404);

    // beneficiaries: totals, history, and an inactive one cannot be paid
    const bens = await P.get(owner, '/foundation/beneficiaries').expect(200);
    expect(
      (bens.body.beneficiaries as Array<Record<string, unknown>>).find(
        (b) => b.id === needy.body.id,
      ),
    ).toMatchObject({ received_kobo: '500000', payments: 1 });
    const benDetail = await P.get(owner, `/foundation/beneficiaries/${needy.body.id}`).expect(200);
    expect(benDetail.body.disbursements[0]).toMatchObject({ project_name: 'Ramadan Food Packs' });
    await P.http
      .patch(`/foundation/beneficiaries/${needy.body.id}`)
      .set({ Authorization: `Bearer ${owner}` })
      .send({ status: 'inactive' })
      .expect(200);
    const inactive = await P.post(owner, '/islamic/disbursements', {
      fundId: zakahFund,
      beneficiaryId: needy.body.id,
      amountKobo: '10000',
      purpose: 'Follow-up support',
      disbursementDate: today,
      method: 'cash',
      projectId: prog.body.id,
    }).expect(409);
    expect(inactive.body.code).toBe('BENEFICIARY_INACTIVE');

    // overview and reports
    const ov = await P.get(owner, '/foundation/overview').expect(200);
    expect(ov.body).toMatchObject({
      zakahBalanceKobo: '500000',
      receivedThisYearKobo: '1000000',
      distributedThisYearKobo: '500000',
      beneficiariesReachedThisYear: 1,
    });
    const rep = await P.get(owner, '/foundation/reports').expect(200);
    expect(rep.body.totals).toMatchObject({
      received_kobo: '1000000',
      distributed_kobo: '500000',
      donors: 1,
      beneficiaries: 1,
    });
    expect(rep.body.distributionsByProgramme[0]).toMatchObject({
      programme: 'Ramadan Food Packs',
      total_kobo: '500000',
    });
    await P.http
      .get('/foundation/reports')
      .query({ from: today, to: '2000-01-01' })
      .set({ Authorization: `Bearer ${owner}` })
      .expect(400);
  });

  it('counts donated items without prices, and gives them to a person or a group', async () => {
    const biz = await P.business(`Al-Birr Foundation ${P.stamp}`, { confirm: true });
    await moveToPlan(biz.id, 'zakah-waqf-foundation');
    const owner = await loginTenant(biz.email);
    await P.post(owner, '/foundation/setup').expect(201);
    const funds = (await P.get(owner, '/islamic/funds').expect(200)).body.funds as Array<{
      id: string;
      fund_type: string;
    }>;
    const sadaqah = funds.find((f) => f.fund_type === 'sadaqah')!.id;

    // an item already on the list, and a new one added as it arrives
    const blankets = await P.post(owner, '/foundation/items', {
      name: 'Blankets',
      unit: 'pieces',
    }).expect(201);
    await P.post(owner, '/foundation/items', { name: 'blankets', unit: 'PIECES' }).expect(409);
    const gift = await P.post(owner, '/islamic/donations', {
      fundId: sadaqah,
      kind: 'items',
      donationDate: today,
      description: 'Stored in the back room',
      items: [
        { itemId: blankets.body.id, quantity: 40 },
        { name: 'Rice', unit: 'bags', quantity: '12.5' },
      ],
    }).expect(201);
    expect(gift.body.entryId).toBeNull(); // items are not posted to the books
    // the same new item again is counted in, not listed twice
    await P.post(owner, '/islamic/donations', {
      fundId: sadaqah,
      kind: 'items',
      donationDate: today,
      items: [{ name: 'rice', unit: 'Bags', quantity: 2.5 }],
    }).expect(201);
    await P.post(owner, '/islamic/donations', {
      fundId: sadaqah,
      kind: 'items',
      donationDate: today,
    }).expect(400);
    await P.post(owner, '/islamic/donations', {
      fundId: sadaqah,
      kind: 'other',
      donationDate: today,
      description: 'Free use of the hall for the Eid meal',
    }).expect(201);

    let items = (await P.get(owner, '/foundation/items').expect(200)).body.items as Array<{
      id: string;
      name: string;
      onHand: number;
    }>;
    const rice = items.find((i) => i.name === 'Rice')!;
    expect(rice.onHand).toBe(15);
    expect(items.find((i) => i.name === 'Blankets')!.onHand).toBe(40);

    const donations = (await P.get(owner, '/foundation/donations').expect(200)).body
      .donations as Array<{
      donation_kind: string;
      amount_kobo: string;
      items_summary: string | null;
    }>;
    const itemsGift = donations.find((d) => d.items_summary?.includes('Blankets'))!;
    expect(itemsGift.donation_kind).toBe('items');
    expect(itemsGift.amount_kobo).toBe('0');
    expect(itemsGift.items_summary).toBe('40 pieces Blankets, 12.5 bags Rice');

    // to a group: its name and size are kept
    const camp = await P.post(owner, '/foundation/item-issues', {
      recipientType: 'cluster',
      clusterName: 'Kofar Mata camp',
      clusterSize: 120,
      issueDate: today,
      purpose: 'Harmattan relief',
      lines: [
        { itemId: blankets.body.id, quantity: 30 },
        { itemId: rice.id, quantity: 10 },
      ],
    }).expect(201);
    expect(camp.body.issueNo).toMatch(/^ISS-/);
    // to one person, who must be a beneficiary
    const person = await P.post(owner, '/islamic/beneficiaries', {
      name: 'Hauwa Musa',
      category: 'miskin',
    }).expect(201);
    await P.post(owner, '/foundation/item-issues', {
      recipientType: 'individual',
      issueDate: today,
      purpose: 'Winter support',
      lines: [{ itemId: blankets.body.id, quantity: 2 }],
    }).expect(400);
    await P.post(owner, '/foundation/item-issues', {
      recipientType: 'individual',
      beneficiaryId: person.body.id,
      issueDate: today,
      purpose: 'Winter support',
      lines: [{ itemId: blankets.body.id, quantity: 2 }],
    }).expect(201);
    // never more than is on hand
    const short = await P.post(owner, '/foundation/item-issues', {
      recipientType: 'individual',
      beneficiaryId: person.body.id,
      issueDate: today,
      purpose: 'Winter support',
      lines: [{ itemId: blankets.body.id, quantity: 9 }],
    }).expect(409);
    expect(short.body.code).toBe('NOT_ENOUGH_STOCK');

    items = (await P.get(owner, '/foundation/items').expect(200)).body.items;
    expect(items.find((i) => i.name === 'Blankets')!.onHand).toBe(8);
    expect(items.find((i) => i.name === 'Rice')!.onHand).toBe(5);
    const issues = (await P.get(owner, '/foundation/item-issues').expect(200)).body
      .issues as Array<{
      recipientType: string;
      clusterSize: number | null;
      beneficiaryName: string | null;
    }>;
    expect(issues.map((i) => i.recipientType).sort()).toEqual(['cluster', 'individual']);
    expect(issues.find((i) => i.recipientType === 'cluster')!.clusterSize).toBe(120);
    expect(issues.find((i) => i.recipientType === 'individual')!.beneficiaryName).toBe(
      'Hauwa Musa',
    );

    // a Waqf asset says whether it was donated, bought or built
    await P.post(owner, '/islamic/waqf/assets', {
      assetCode: 'WQF-LAND-1',
      name: 'Farmland at Dawakin Tofa',
      assetType: 'land',
      capitalValueKobo: '2500000000',
      purpose: 'Income for orphans',
      acquiredDate: today,
      acquisitionType: 'donated',
      donorName: 'Alhaji Sani',
    }).expect(201);
    await P.post(owner, '/islamic/waqf/assets', {
      assetCode: 'WQF-BLD-1',
      name: 'Shop block',
      assetType: 'building',
      capitalValueKobo: '1500000000',
      purpose: 'Rental income',
      acquiredDate: today,
      acquisitionType: 'built',
    }).expect(201);
    const waqf = (await P.get(owner, '/islamic/waqf').expect(200)).body.assets as Array<{
      asset_code: string;
      acquisition_type: string;
      donor_name: string | null;
    }>;
    expect(waqf.find((w) => w.asset_code === 'WQF-LAND-1')).toMatchObject({
      acquisition_type: 'donated',
      donor_name: 'Alhaji Sani',
    });
    expect(waqf.find((w) => w.asset_code === 'WQF-BLD-1')).toMatchObject({
      acquisition_type: 'built',
      donor_name: null,
    });
  });
});
