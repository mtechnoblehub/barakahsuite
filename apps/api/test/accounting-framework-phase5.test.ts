import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { lagosDate } from '../src/accounting/sales.service.js';
import { TokenService } from '../src/auth/token.service.js';
import { DbService } from '../src/db/db.service.js';
import { insertAccounts, insertMappings } from '../src/platform/provisioning/chart-setup.js';
import { CLASSIC_CHART, CLASSIC_MAPPINGS } from '../src/platform/provisioning/classic-chart.js';
import { liveSession } from './helpers.js';
import { bootPlatform, PASSWORD, type Platform } from './platform-helpers.js';

// The management accounting framework, phase 5: Zakah, Waqf, Qard Hasan and Sadaqah, with the worked examples of
// appendix B4 and acceptance tests AT10 to AT13, AT15 and AT33 to AT35.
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
const N = (naira: number) => String(naira * 100);
const K = (naira: number) => BigInt(naira) * 100n;

const fund = async (c: Co, fundType: string, more: Record<string, unknown> = {}) =>
  (
    await P.post(c.token, '/islamic/funds', {
      code: `F${randomUUID().slice(0, 6).toUpperCase()}`,
      name: `${fundType} fund`,
      fundType,
      purpose: 'For the test',
      ...more,
    }).expect(201)
  ).body.id as string;
const give = (c: Co, fundId: string, naira: number, more: Record<string, unknown> = {}) =>
  P.post(c.token, '/islamic/donations', {
    fundId,
    amountKobo: N(naira),
    donationDate: TODAY,
    method: 'bank_transfer',
    ...more,
  });
const beneficiary = async (c: Co, category = 'faqir') =>
  (
    await P.post(c.token, '/islamic/beneficiaries', {
      name: `Person ${randomUUID().slice(0, 5)}`,
      category,
    }).expect(201)
  ).body.id as string;
/** Asked for by the owner, approved and paid by someone else. */
const pay = async (
  c: Co,
  approver: string,
  fundId: string,
  naira: number,
  method = 'bank_transfer',
) => {
  const d = await P.post(c.token, '/islamic/disbursements', {
    fundId,
    beneficiaryId: await beneficiary(c),
    amountKobo: N(naira),
    purpose: 'Help',
    disbursementDate: TODAY,
    method,
  }).expect(201);
  await P.post(approver, `/islamic/disbursements/${d.body.id}/decide`, {
    decision: 'approved',
  }).expect((r) => expect(r.status).toBeLessThan(300));
  await P.post(approver, `/islamic/disbursements/${d.body.id}/pay`).expect((r) =>
    expect(r.status).toBeLessThan(300),
  );
};
const statement = async (c: Co, id: string) =>
  (
    await P.get(c.token, `/islamic/funds/${id}/statement?from=${YEAR}-01-01&to=${TODAY}`).expect(
      200,
    )
  ).body;
/** Every register agrees with the books. */
const agree = async (c: Co) => {
  const r = (await P.get(c.token, '/accounting/control-checks').expect(200)).body;
  expect(r.checks.filter((x: { agrees: boolean }) => !x.agrees)).toEqual([]);
  return r.checks as Array<{ key: string; records: string }>;
};
const assess = async (c: Co, more: Record<string, unknown> = {}) => {
  const a = await P.post(c.token, '/islamic/zakah/assessments', {
    mode: 'manual',
    assessmentDate: TODAY,
    cashAndBankKobo: N(20_000_000),
    receivablesKobo: N(10_000_000),
    inventoryKobo: N(30_000_000),
    deductibleLiabilitiesKobo: N(10_000_000),
    ...more,
  }).expect(201);
  await P.post(c.token, `/islamic/zakah/assessments/${a.body.id}/approve`).expect((r) =>
    expect(r.status).toBeLessThan(300),
  );
  return a.body as { id: string; zakahDueKobo: string; zakatableBaseKobo: string };
};
const payZakah = (c: Co, id: string, kobo: string, more: Record<string, unknown> = {}) =>
  P.post(c.token, `/islamic/zakah/assessments/${id}/payments`, {
    amountKobo: kobo,
    paidDate: TODAY,
    method: 'bank_transfer',
    recipientName: 'A foundation',
    ...more,
  });

describe('Zakah of the business (B4, AT10)', () => {
  it('is an expense once, and nothing is owed after it is paid', async () => {
    const c = await company('Zakah');
    // the example of the framework, ten times larger so that it reaches the nisab
    const a = await assess(c);
    expect(a.zakatableBaseKobo).toBe(N(50_000_000));
    expect(a.zakahDueKobo).toBe(N(1_250_000));
    expect(await balance(c, 'ZAKAH_PAYABLE')).toBe(-K(1_250_000));
    const p = await payZakah(c, a.id, N(1_250_000)).expect(201);
    expect(await balance(c, 'ZAKAH_PAYABLE')).toBe(0n);
    expect(await balance(c, 'ZAKAH_DISTRIBUTION')).toBe(K(1_250_000));
    expect(await balance(c, 'BANK_DEFAULT')).toBe(-K(1_250_000));
    await agree(c);

    // a payment made by mistake is taken back once, and the Zakah is owed again
    const back = { date: TODAY, reason: 'Sent to the wrong account' };
    const r = await P.post(c.token, `/islamic/zakah/payments/${p.body.id}/reverse`, back).expect(
      200,
    );
    expect(r.body.status).toBe('approved');
    await P.post(c.token, `/islamic/zakah/payments/${p.body.id}/reverse`, back).expect(409);
    expect(await balance(c, 'ZAKAH_PAYABLE')).toBe(-K(1_250_000));
    await agree(c);
  });

  it('takes the owner’s own Zakah as drawings, never as an expense', async () => {
    const c = await company('Owner zakah');
    const a = await assess(c, { payer: 'owner' });
    expect(await balance(c, 'ZAKAH_PAYABLE')).toBe(0n);
    await payZakah(c, a.id, a.zakahDueKobo).expect(201);
    expect(await balance(c, 'OWNER_DRAWINGS')).toBe(K(1_250_000));
    expect(await balance(c, 'ZAKAH_DISTRIBUTION')).toBe(0n);
    await agree(c);
  });

  it('takes adjustments with their reasons, and Zakah paid in kind from the account that held it', async () => {
    const c = await company('Zakah in kind');
    const a = await assess(c, {
      adjustments: [
        { label: 'Gold', amountKobo: N(4_000_000), effect: 'add', reason: 'Valued today' },
        {
          label: 'Bad debt',
          amountKobo: N(2_000_000),
          effect: 'deduct',
          reason: 'Customer closed',
        },
      ],
    });
    expect(a.zakatableBaseKobo).toBe(N(52_000_000));
    const refused = await payZakah(c, a.id, N(1000), { method: 'in_kind' }).expect(422);
    expect(refused.body.error?.code ?? refused.body.code).toBe('GIVEN_FROM_REQUIRED');
    const [stock, plain] = await P.asBusiness(c.id, async (tx) => [
      (await tx.query(`SELECT account_id FROM account_mappings WHERE key='INVENTORY'`)).rows[0]
        .account_id,
      (await tx.query(`SELECT account_id FROM account_mappings WHERE key='COGS'`)).rows[0]
        .account_id,
    ]);
    await payZakah(c, a.id, N(1000), { method: 'in_kind', givenFromAccountId: stock }).expect(422);
    await payZakah(c, a.id, N(1000), { method: 'in_kind', givenFromAccountId: plain }).expect(201);
    expect(await balance(c, 'COGS')).toBe(-K(1000));
    await agree(c);
  });

  it('pays the assessment when Zakah is sent to a foundation, and leaves held money out of the base', async () => {
    const c = await company('Remit');
    const listed = (await P.get(c.token, '/islamic/zakah/foundations').expect(200)).body
      .foundations;
    const to = listed[0].id as string;
    const a = await assess(c);
    const send = {
      assessmentId: a.id,
      foundationId: to,
      amountKobo: N(1_000_000),
      method: 'bank_transfer',
      paymentDate: TODAY,
      hijriYear: 1448,
      evidenceReference: 'FT1',
    };
    await P.post(c.token, '/islamic/zakah/remittances', send).expect(201);
    expect(await balance(c, 'ZAKAH_PAYABLE')).toBe(-K(250_000));
    // more than is left on the assessment is refused, and nothing is recorded
    await P.post(c.token, '/islamic/zakah/remittances', send).expect(400);
    expect((await P.get(c.token, '/islamic/zakah/remittances')).body.remittances).toHaveLength(1);
    await agree(c);
    const bank = await P.asBusiness(
      c.id,
      async (tx) =>
        (await tx.query(`SELECT id FROM bank_accounts LIMIT 1`)).rows[0]?.id as string | undefined,
    );
    const f = await fund(c, 'zakah', {
      treatment: 'agency',
      ...(bank ? { bankAccountId: bank } : {}),
    });
    const before = (
      await P.post(c.token, '/islamic/zakah/assessments', {
        mode: 'ledger',
        assessmentDate: TODAY,
      }).expect(201)
    ).body.zakatableBaseKobo;
    await give(c, f, 90_000_000).expect(201);
    const after = (
      await P.post(c.token, '/islamic/zakah/assessments', {
        mode: 'ledger',
        assessmentDate: TODAY,
      }).expect(201)
    ).body.zakatableBaseKobo;
    expect(after).toBe(before);
  });
});

describe('money held for others, and an organisation’s own funds (B4, AT10, AT13, AT15, AT33)', () => {
  let c: Co;
  let approver: string;
  beforeAll(async () => {
    c = await company('Agent');
    approver = await member(c, 'foundation_admin');
  });

  it('holds collected Zakah and Sadaqah as a liability beside its own cash', async () => {
    const z = await fund(c, 'zakah', { treatment: 'agency', ownerName: 'The donors' });
    await give(c, z, 500_000).expect(201);
    await pay(c, approver, z, 300_000);
    expect(await balance(c, 'AGENCY_ZAKAH')).toBe(-K(200_000));
    expect(await balance(c, 'ZAKAH_CASH')).toBe(K(200_000));
    const s = await fund(c, 'sadaqah', { treatment: 'agency' });
    await give(c, s, 200_000).expect(201);
    await pay(c, approver, s, 150_000);
    expect(await balance(c, 'AGENCY_SADAQAH')).toBe(-K(50_000));
    expect(await balance(c, 'SADAQAH_CASH')).toBe(K(50_000));
    // never both: nothing reached the organisation's own funds or its income
    const b = await balances(c);
    expect([b.FUND_ZAKAH, b.FUND_SADAQAH, b.FUND_RESTRICTED_NET, b.BANK_DEFAULT]).toEqual([
      '0',
      '0',
      '0',
      '0',
    ]);
    const st = await statement(c, z);
    expect(st).toMatchObject({ openingKobo: '0', closingKobo: N(200_000) });
    expect(st.today).toMatchObject({ cashKobo: N(200_000), agrees: true });
    await agree(c);
  });

  it('keeps an organisation’s own Zakah fund in its equity', async () => {
    const z = await fund(c, 'zakah', {
      treatment: 'own',
      openingBalanceKobo: N(40_000),
      openingInBooks: true,
    });
    await give(c, z, 60_000).expect(201);
    expect(await balance(c, 'FUND_ZAKAH')).toBe(-K(100_000));
    // the opening money was already in the bank and counted as the owner's
    expect(await balance(c, 'BANK_DEFAULT')).toBe(-K(40_000));
    expect(await balance(c, 'OWNER_CAPITAL')).toBe(K(40_000));
    expect((await statement(c, z)).today.agrees).toBe(true);
    await agree(c);
  });

  it('refuses Zakah for ordinary costs unless an authority is written down, someone else agrees, and it shows', async () => {
    const z = await fund(c, 'zakah', { treatment: 'own' });
    const s = await fund(c, 'sadaqah', { treatment: 'own' });
    await give(c, z, 10_000).expect(201);
    const ask = {
      kind: 'administration',
      fundId: z,
      amountKobo: N(1_000),
      date: TODAY,
      reason: 'Office rent',
    };
    await P.post(c.token, '/islamic/fund-movements', ask).expect(422);
    await P.post(c.token, '/islamic/fund-movements', {
      ...ask,
      kind: 'transfer',
      toFundId: s,
      authority: 'Even with one',
    }).expect(422);
    const m = await P.post(c.token, '/islamic/fund-movements', {
      ...ask,
      authority: 'Shariah board, share of those who collect it',
    }).expect(201);
    expect(m.body.flagged).toBe(true);
    await P.post(c.token, `/islamic/fund-movements/${m.body.id}/decide`, {
      decision: 'approved',
    }).expect(403);
    await P.post(approver, `/islamic/fund-movements/${m.body.id}/decide`, {
      decision: 'approved',
    }).expect(200);
    expect(await balance(c, 'SOCIAL_FINANCE_ADMIN')).toBe(K(1_000));
    expect((await statement(c, z)).closingKobo).toBe(N(9_000));
    await agree(c);
    const periods = (await P.get(c.token, '/accounting/fiscal-years').expect(200)).body.periods;
    const period = periods.find(
      (p: { start_date: string; end_date: string }) => p.start_date <= TODAY && p.end_date >= TODAY,
    );
    const list = (
      await P.get(c.token, `/accounting/fiscal-years/${period.id}/checklist`).expect(200)
    ).body.checks;
    expect(list.find((x: { key: string }) => x.key === 'restricted_funds').status).toBe(
      'attention',
    );
    // and a journal cannot go around it
    const ids = await P.asBusiness(c.id, async (tx) =>
      Object.fromEntries(
        (await tx.query(`SELECT key, account_id FROM account_mappings`)).rows.map((x) => [
          x.key,
          x.account_id,
        ]),
      ),
    );
    const j = await P.post(c.token, '/accounting/journals', {
      entryDate: TODAY,
      memo: 'Rent from Zakah',
      lines: [
        { accountId: ids.DEPRECIATION_EXPENSE, debit: N(500) },
        { accountId: ids.ZAKAH_CASH, credit: N(500) },
      ],
    });
    expect(j.status).toBeGreaterThanOrEqual(400);
  });

  it('moves money between funds of the same kind, and values donated goods until they are given out', async () => {
    const a = await fund(c, 'sadaqah', { treatment: 'own' });
    const b = await fund(c, 'sadaqah', { treatment: 'own' });
    await give(c, a, 5_000).expect(201);
    await give(c, a, 3_000, { method: undefined, kind: 'other', description: 'Blankets' }).expect(
      201,
    );
    const move = { kind: 'transfer', fundId: a, toFundId: b, date: TODAY, reason: 'Ramadan' };
    // the goods are not money
    await P.post(c.token, '/islamic/fund-movements', { ...move, amountKobo: N(6_000) }).expect(409);
    const m = await P.post(c.token, '/islamic/fund-movements', {
      ...move,
      amountKobo: N(2_000),
    }).expect(201);
    expect(m.body.flagged).toBe(false);
    await P.post(approver, `/islamic/fund-movements/${m.body.id}/decide`, {
      decision: 'approved',
    }).expect(200);
    await pay(c, approver, a, 1_000, 'in_kind');
    const [x, y] = [await statement(c, a), await statement(c, b)];
    expect(x.today).toMatchObject({
      balanceKobo: N(5_000),
      cashKobo: N(3_000),
      inKindKobo: N(2_000),
      agrees: true,
    });
    expect(y.today).toMatchObject({ balanceKobo: N(2_000), agrees: true });
    await agree(c);
  });

  it('records Sadaqah and Waqf the business gives as its expenses', async () => {
    const d = await company('Giver');
    const g = { recipient: 'A mosque', amountKobo: N(7_000), date: TODAY, method: 'bank_transfer' };
    await P.post(d.token, '/islamic/charity', { ...g, kind: 'sadaqah' }).expect(201);
    await P.post(d.token, '/islamic/charity', { ...g, kind: 'waqf' }).expect(201);
    expect(await balance(d, 'CHARITY_DISTRIBUTION')).toBe(K(7_000));
    expect(await balance(d, 'WAQF_CONTRIBUTION')).toBe(K(7_000));
    expect(await balance(d, 'BANK_DEFAULT')).toBe(-K(14_000));
  });
});

describe('Waqf (B4, AT11, AT34)', () => {
  it('keeps capital and income apart through investing, spending, valuation, sale and the year end', async () => {
    const c = await company('Waqf');
    const w = await fund(c, 'waqf', { treatment: 'own' });
    await give(c, w, 1_000_000).expect(201);
    const asset = {
      assetCode: 'INV1',
      name: 'Shares',
      assetType: 'investment',
      capitalValueKobo: N(800_000),
      purpose: 'Grow the Waqf',
      acquiredDate: TODAY,
      acquisitionType: 'purchased',
      fundId: w,
    };
    await P.post(c.token, '/islamic/waqf/assets', {
      ...asset,
      capitalValueKobo: N(1_100_000),
    }).expect(409);
    const id = (await P.post(c.token, '/islamic/waqf/assets', asset).expect(201)).body.id;
    const txn = (txnType: string, naira: number, more = {}) =>
      P.post(c.token, `/islamic/waqf/assets/${id}/transactions`, {
        txnType,
        amountKobo: N(naira),
        txnDate: TODAY,
        description: 'For the test',
        ...more,
      });
    await txn('income', 120_000).expect(201);
    await txn('distribution', 70_000).expect(201);
    expect(await balance(c, 'WAQF_CORPUS')).toBe(-K(1_000_000));
    expect(await balance(c, 'WAQF_CASH')).toBe(K(250_000));
    expect(await balance(c, 'WAQF_INVESTMENTS')).toBe(K(800_000));
    let st = await statement(c, w);
    expect(st.today).toMatchObject({
      balanceKobo: N(1_000_000),
      incomeLeftKobo: N(50_000),
      cashKobo: N(250_000),
      agrees: true,
    });
    await agree(c);

    // naming the cash that is left does not count it a second time
    const cashWaqf = {
      ...asset,
      assetCode: 'CASH1',
      name: 'Cash',
      assetType: 'cash_waqf',
      acquisitionType: 'donated',
    };
    await P.post(c.token, '/islamic/waqf/assets', {
      ...cashWaqf,
      capitalValueKobo: N(200_001),
    }).expect(409);
    await P.post(c.token, '/islamic/waqf/assets', {
      ...cashWaqf,
      capitalValueKobo: N(200_000),
    }).expect(201);
    expect(await balance(c, 'WAQF_CORPUS')).toBe(-K(1_000_000));

    // capital cannot be given away, and upkeep beyond the income needs an authority
    await txn('distribution', 50_001).expect(409);
    await txn('expense', 60_000).expect(422);
    await txn('expense', 60_000, { authority: 'Trustees, to save the asset' }).expect(201);
    await P.post(c.token, '/islamic/disbursements', {
      fundId: w,
      beneficiaryId: await beneficiary(c),
      amountKobo: N(1),
      purpose: 'Help',
      disbursementDate: TODAY,
      method: 'cash',
    }).expect(409);

    await txn('impairment', 100_000).expect(201);
    expect(await balance(c, 'WAQF_CORPUS')).toBe(-K(900_000));
    await txn('disposal', 750_000).expect(201);
    expect(await balance(c, 'WAQF_CORPUS')).toBe(-K(950_000));
    expect(await balance(c, 'WAQF_INVESTMENTS')).toBe(0n);
    st = await statement(c, w);
    expect(st.today).toMatchObject({ cashKobo: N(940_000), agrees: true });
    await txn('income', 1).expect(409);
    await agree(c);
  });

  it('records only the money of Waqf held for others', async () => {
    const c = await company('Trustee');
    const approver = await member(c, 'foundation_admin');
    const w = await fund(c, 'waqf', { treatment: 'agency' });
    const id = (
      await P.post(c.token, '/islamic/waqf/assets', {
        assetCode: 'B1',
        name: 'Shop',
        assetType: 'building',
        capitalValueKobo: N(5_000_000),
        purpose: 'Rent for orphans',
        acquiredDate: TODAY,
        fundId: w,
      }).expect(201)
    ).body.id;
    await P.post(c.token, `/islamic/waqf/assets/${id}/transactions`, {
      txnType: 'income',
      amountKobo: N(120_000),
      txnDate: TODAY,
      description: 'Rent',
    }).expect(201);
    expect(await balance(c, 'WAQF_PROPERTY')).toBe(0n);
    expect(await balance(c, 'AGENCY_WAQF')).toBe(-K(120_000));
    await pay(c, approver, w, 20_000);
    expect(await balance(c, 'WAQF_CASH')).toBe(K(100_000));
    await agree(c);
  });
});

describe('Qard Hasan (B4, AT12, AT35)', () => {
  const lend = async (c: Co, naira: number, more: Record<string, unknown> = {}) =>
    (
      await P.post(c.token, '/islamic/qard-hasan', {
        beneficiaryId: await beneficiary(c),
        principalKobo: N(naira),
        tenureMonths: 10,
        disbursedDate: TODAY,
        firstDueDate: TODAY,
        purpose: 'Small trade',
        ...more,
      }).expect(201)
    ).body.id as string;
  const repay = (c: Co, id: string, naira: number) =>
    P.post(c.token, `/islamic/qard-hasan/${id}/repayments`, {
      amountKobo: N(naira),
      paidDate: TODAY,
      method: 'bank_transfer',
    });

  it('revolves a fund, sets aside, forgives and is repaid, and never grows', async () => {
    const c = await company('Qard');
    const q = await fund(c, 'qard_hasan', { treatment: 'own' });
    await give(c, q, 1_000_000).expect(201);
    const id = await lend(c, 600_000, { fundId: q });
    await repay(c, id, 200_000).expect(201);
    expect(await balance(c, 'QARD_CASH')).toBe(K(600_000));
    expect(await balance(c, 'QARD_RECEIVABLE')).toBe(K(400_000));
    expect(await balance(c, 'FUND_QARD')).toBe(-K(1_000_000));
    await P.post(c.token, '/islamic/qard-hasan', {
      beneficiaryId: await beneficiary(c),
      fundId: q,
      principalKobo: N(600_001),
      tenureMonths: 10,
      disbursedDate: TODAY,
      firstDueDate: TODAY,
      purpose: 'Too much',
    }).expect(409);
    await agree(c);

    const why = { date: TODAY, reason: 'Shop burnt down' };
    const act = (what: string, body: object) =>
      P.post(c.token, `/islamic/qard-hasan/${id}/${what}`, { ...why, ...body });
    await act('allowance', { allowanceKobo: N(150_000) }).expect(200);
    expect(await balance(c, 'QARD_ALLOWANCE')).toBe(-K(150_000));
    expect(await balance(c, 'QARD_IMPAIRMENT')).toBe(K(150_000));
    // 200,000 forgiven: 150,000 was set aside already, so only 50,000 is a new cost
    await act('waive', { amountKobo: N(200_000) }).expect(200);
    expect(await balance(c, 'QARD_ALLOWANCE')).toBe(0n);
    expect(await balance(c, 'QARD_IMPAIRMENT')).toBe(K(200_000));
    expect(await balance(c, 'QARD_RECEIVABLE')).toBe(K(200_000));
    const st = await statement(c, q);
    expect(st.today).toMatchObject({
      balanceKobo: N(800_000),
      lentKobo: N(200_000),
      cashKobo: N(600_000),
      agrees: true,
    });
    await agree(c);

    const re = await P.post(c.token, `/islamic/qard-hasan/${id}/reschedule`, {
      monthlyRepaymentKobo: N(50_000),
      firstDueDate: TODAY,
      reason: 'More time',
    }).expect(200);
    expect(re.body.schedule).toHaveLength(4);
    // what was set aside is given back when the loan is repaid after all
    await act('allowance', { allowanceKobo: N(100_000) }).expect(200);
    await repay(c, id, 200_001).expect(400);
    await repay(c, id, 200_000).expect(201);
    expect(await balance(c, 'QARD_ALLOWANCE')).toBe(0n);
    expect(await balance(c, 'QARD_IMPAIRMENT')).toBe(K(200_000));
    expect((await statement(c, q)).today).toMatchObject({
      balanceKobo: N(800_000),
      cashKobo: N(800_000),
      agrees: true,
    });
    const h = (await P.get(c.token, `/islamic/qard-hasan/${id}/history`).expect(200)).body.history;
    expect(h.map((x: { kind: string }) => x.kind).sort()).toEqual([
      'allowance',
      'allowance',
      'allowance',
      'repayment',
      'repayment',
      'reschedule',
      'waiver',
    ]);
    await agree(c);
  });

  it('lends the business’s own money, and brings an old loan into the books', async () => {
    const c = await company('Own qard');
    const id = await lend(c, 1_000);
    expect(await balance(c, 'BANK_DEFAULT')).toBe(-K(1_000));
    // as it was before phase 5: a loan with no entry
    const old = randomUUID();
    await P.asBusiness(c.id, async (tx) => {
      await tx.query(
        `INSERT INTO qard_hasan_loans (id, tenant_id, loan_no, beneficiary_id, principal_kobo, repaid_kobo, tenure_months, disbursed_date, first_due_date, schedule, purpose)
         SELECT $1, tenant_id, 'QH-OLD', beneficiary_id, 50000, 10000, 5, $3::date, $3::date, '[]', 'Old' FROM qard_hasan_loans WHERE id = $2`,
        [old, id, TODAY],
      );
    });
    await agree(c);
    await P.post(c.token, `/islamic/qard-hasan/${old}/waive`, {
      amountKobo: '100',
      date: TODAY,
      reason: 'Not yet',
    }).expect(409);
    await P.post(c.token, `/islamic/qard-hasan/${old}/into-books`, { date: TODAY }).expect(200);
    expect(await balance(c, 'QARD_RECEIVABLE')).toBe(K(1_400));
    await repay(c, old, 400).expect(201);
    expect(await balance(c, 'QARD_RECEIVABLE')).toBe(K(1_000));
    await agree(c);
  });

  it('owes Qard Hasan it received until it is repaid or forgiven', async () => {
    const c = await company('Borrower');
    const r = await P.post(c.token, '/islamic/qard-received', {
      lenderName: 'A friend',
      amountKobo: N(500_000),
      receivedDate: TODAY,
      purpose: 'Working capital',
      method: 'bank_transfer',
    }).expect(201);
    const settle = (body: object) =>
      P.post(c.token, `/islamic/qard-received/${r.body.id}/settle`, { date: TODAY, ...body });
    await settle({ kind: 'repayment', amountKobo: N(150_000) }).expect(200);
    expect(await balance(c, 'QARD_PAYABLE')).toBe(-K(350_000));
    await settle({ kind: 'waiver', amountKobo: N(50_000) }).expect(400);
    await settle({ kind: 'waiver', amountKobo: N(50_000), note: 'His letter' }).expect(200);
    await settle({ kind: 'repayment', amountKobo: N(300_001) }).expect(422);
    expect(await balance(c, 'QARD_PAYABLE')).toBe(-K(300_000));
    expect(await balance(c, 'BANK_DEFAULT')).toBe(K(350_000));
    await agree(c);
  });
});

describe('funds made before they had accounts', () => {
  it('keep posting as before, and move across whole when they are set up', async () => {
    const c = await classic('Older charity');
    const approver = await member(c, 'foundation_admin');
    const id = await fund(c, 'zakah');
    // as the app made it: an opening balance that was never posted, and the shared account
    await P.asBusiness(c.id, (tx) =>
      tx.query(
        `UPDATE islamic_funds SET posting='shared', opening_balance_kobo=1000000, current_balance_kobo=1000000 WHERE id=$1`,
        [id],
      ),
    );
    await give(c, id, 20_000).expect(201);
    await give(c, id, 4_000, { method: undefined, kind: 'other', description: 'Rice' }).expect(201);
    await pay(c, approver, id, 5_000);
    expect(await balance(c, 'FUND_RESTRICTED_NET')).toBe(-K(15_000));
    expect(await balance(c, 'BANK_DEFAULT')).toBe(K(15_000));
    await agree(c);
    await P.post(c.token, `/islamic/funds/${id}/set-up`, {
      treatment: 'agency',
      date: TODAY,
    }).expect(200);
    await P.post(c.token, `/islamic/funds/${id}/set-up`, { treatment: 'own', date: TODAY }).expect(
      409,
    );
    expect(await balance(c, 'FUND_RESTRICTED_NET')).toBe(0n);
    expect(await balance(c, 'AGENCY_ZAKAH')).toBe(-K(29_000));
    expect(await balance(c, 'ZAKAH_CASH')).toBe(K(25_000));
    expect(await balance(c, 'IN_KIND_ASSETS')).toBe(K(4_000));
    expect(await balance(c, 'OWNER_CAPITAL')).toBe(K(10_000));
    expect(await balance(c, 'BANK_DEFAULT')).toBe(-K(10_000));
    expect((await statement(c, id)).today).toMatchObject({ balanceKobo: N(29_000), agrees: true });
    await agree(c);
  });

  it('uses the Waqf, Sadaqah and Qard accounts the classic chart already had', async () => {
    const c = await classic('Classic funds');
    for (const [type, key, code] of [
      ['waqf', 'WAQF_CORPUS', '3310'],
      ['sadaqah', 'FUND_SADAQAH', '3320'],
      ['qard_hasan', 'FUND_QARD', '3330'],
    ]) {
      await give(c, await fund(c, type!), 100).expect(201);
      const used = await P.asBusiness(
        c.id,
        async (tx) =>
          (
            await tx.query(
              `SELECT a.code FROM account_mappings m JOIN accounts a ON a.id=m.account_id WHERE m.key=$1`,
              [key],
            )
          ).rows[0].code,
      );
      expect(used).toBe(code);
    }
    await agree(c);
  });

  it('remembers how the organisation usually treats its funds', async () => {
    const c = await company('Default');
    const r = await P.http
      .patch('/islamic/fund-settings')
      .set('Authorization', `Bearer ${c.token}`)
      .send({ defaultTreatment: 'agency' });
    expect(r.status).toBe(200);
    await give(c, await fund(c, 'zakah'), 100).expect(201);
    expect(await balance(c, 'AGENCY_ZAKAH')).toBe(-K(100));
  });
});

describe('closing a year', () => {
  it('moves the result of each fund into that fund, never into the owner’s profit', async () => {
    const c = await company('Year end');
    const last = Number(YEAR) - 1;
    const day = (md: string) => `${last}-${md}`;
    const period = (
      await P.post(c.token, '/accounting/fiscal-years', {
        name: `FY ${last}`,
        startDate: day('01-01'),
        endDate: day('12-31'),
      }).expect(201)
    ).body;
    const w = await fund(c, 'waqf');
    const q = await fund(c, 'qard_hasan', { restricted: false });
    await give(c, w, 1_000, { donationDate: day('02-01') }).expect(201);
    await give(c, q, 1_000, { donationDate: day('02-01') }).expect(201);
    const shop = await P.post(c.token, '/islamic/waqf/assets', {
      assetCode: 'S1',
      name: 'Shop',
      assetType: 'building',
      capitalValueKobo: N(5_000),
      purpose: 'Rent',
      acquiredDate: day('03-01'),
      fundId: w,
    }).expect(201);
    for (const [txnType, naira] of [
      ['income', 400],
      ['expense', 100],
      ['distribution', 50],
    ] as const)
      await P.post(c.token, `/islamic/waqf/assets/${shop.body.id}/transactions`, {
        txnType,
        amountKobo: N(naira),
        txnDate: day('06-01'),
        description: 'Shop',
      }).expect(201);
    const loan = await P.post(c.token, '/islamic/qard-hasan', {
      beneficiaryId: await beneficiary(c),
      fundId: q,
      principalKobo: N(300),
      tenureMonths: 3,
      disbursedDate: day('05-01'),
      firstDueDate: day('06-01'),
      purpose: 'Trade',
    }).expect(201);
    await P.post(c.token, `/islamic/qard-hasan/${loan.body.id}/waive`, {
      amountKobo: N(100),
      date: day('07-01'),
      reason: 'Illness',
    }).expect(200);
    const id = period.id ?? period.periods?.[0]?.id;
    await P.post(c.token, `/accounting/fiscal-years/${id}/close`, {
      note: 'Checked for the test',
    }).expect((r) => expect(r.status).toBeLessThan(300));
    const closed = await P.post(c.token, '/accounting/year-end/close', { yearEnd: day('12-31') });
    expect(closed.status).toBe(201);
    expect(await balance(c, 'WAQF_CORPUS')).toBe(-K(6_000));
    expect(await balance(c, 'WAQF_INCOME_FUND')).toBe(-K(250));
    expect(await balance(c, 'FUND_QARD')).toBe(-K(900));
    expect(await balance(c, 'RETAINED_EARNINGS')).toBe(0n);
    for (const f of [w, q]) expect((await statement(c, f)).today.agrees).toBe(true);
    await agree(c);
  });
});
