import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { lagosDate } from '../src/accounting/sales.service.js';
import { TokenService } from '../src/auth/token.service.js';
import { DbService } from '../src/db/db.service.js';
import { insertAccounts, insertMappings } from '../src/platform/provisioning/chart-setup.js';
import { CLASSIC_CHART, CLASSIC_MAPPINGS } from '../src/platform/provisioning/classic-chart.js';
import { liveSession } from './helpers.js';
import { bootPlatform, PASSWORD, type Platform } from './platform-helpers.js';

// The management accounting framework, phase 6: financiers and Islamic contracts, with the worked examples of
// appendix B4 and acceptance tests AT08 and AT09.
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

const D = (md: string) => `${YEAR}-${md}`;

const party = async (c: Co, name = 'Musa') =>
  (await P.post(c.token, '/islamic/financing/parties', { name, kind: 'friend' }).expect(201)).body
    .id as string;
/** Written by an accountant and approved by the owner. */
const contract = async (
  c: Co,
  type: string,
  side: 'received' | 'provided',
  amount: number,
  more: Record<string, unknown> = {},
) => {
  const partyId = (more.partyId as string) ?? (await party(c, `Party ${randomUUID().slice(0, 6)}`));
  const r = await P.post(c.token, '/islamic/financing/contracts', {
    type,
    side,
    partyId,
    title: `${type} for the test`,
    startDate: D('01-01'),
    amountKobo: N(amount),
    ...more,
  }).expect(201);
  await P.post(c.token, `/islamic/financing/contracts/${r.body.id}/approve`, {
    shariahApprovedBy: 'Sheikh Adviser',
    shariahReference: 'SR-1',
  }).expect(200);
  return r.body.id as string;
};
const event = (
  c: Co,
  id: string,
  kind: string,
  naira: number,
  more: Record<string, unknown> = {},
) =>
  P.post(c.token, `/islamic/financing/contracts/${id}/events`, {
    kind,
    amountKobo: N(naira),
    date: D('01-02'),
    ...more,
  });
const expenseAccount = (c: Co) =>
  P.asBusiness(
    c.id,
    async (tx) =>
      (
        await tx.query(
          `SELECT id FROM accounts WHERE type='expense' AND NOT is_control AND subtype <> 'header' AND is_active ORDER BY code LIMIT 1`,
        )
      ).rows[0].id as string,
  );
const share = (c: Co, naira: number, more: Record<string, unknown> = {}) =>
  P.post(c.token, '/islamic/financing/profit-bases', {
    from: D('01-01'),
    to: D('01-31'),
    resultKobo: N(naira),
    note: 'Agreed with the partners',
    ...more,
  });
const decide = (c: Co, id: string, decision = 'approved') =>
  P.post(c.token, `/islamic/financing/profit-bases/${id}/decide`, { decision });
/** The registers and the books say the same, and the books balance. */
const agrees = async (c: Co) => {
  const r = await P.get(c.token, '/accounting/control-checks').expect(200);
  expect(r.body.checks.filter((x: { agrees: boolean }) => !x.agrees)).toEqual([]);
  const net = await P.asBusiness(
    c.id,
    async (tx) =>
      (await tx.query(`SELECT COALESCE(SUM(debit-credit),0)::text AS v FROM journal_lines`)).rows[0]
        .v,
  );
  expect(net).toBe('0');
};

describe('financiers (AT08)', () => {
  it('the Mudarabah example: capital stays whole, profit is owed until paid, and none of it is a sale', async () => {
    const c = await company('Mudarabah');
    const partyId = await party(c);
    const id = await contract(c, 'mudarabah', 'received', 1_000_000, {
      partyId,
      shareBp: 3000,
      capitalTreatment: 'liability',
    });
    // an agreement on its own is not money
    expect(await balance(c, 'MUDARABAH_OBLIGATION')).toBe(0n);
    await event(c, id, 'capital_in', 1_000_000).expect(201);
    const basis = await share(c, 200_000).expect(201);
    expect(basis.body.shares).toMatchObject([{ amountKobo: N(60_000) }]);
    expect(await balance(c, 'FINANCIER_PROFIT')).toBe(0n);
    await decide(c, basis.body.id).expect(200);
    expect(await balance(c, 'FINANCIER_PROFIT')).toBe(-K(60_000));
    await event(c, id, 'profit_paid', 70_000, { date: D('02-01') }).expect(422);
    await event(c, id, 'profit_paid', 40_000, { date: D('02-01') }).expect(201);
    const b = await balances(c);
    expect(b.FINANCIER_PROFIT).toBe(N(-20_000));
    expect(b.MUDARABAH_OBLIGATION).toBe(N(-1_000_000));
    expect(b.FINANCIER_PROFIT_EXPENSE).toBe(N(60_000));
    const range = { from: D('01-01'), to: D('12-31') };
    const q = new URLSearchParams(range).toString();
    const pl = await P.get(c.token, `/accounting/reports/profit-and-loss?${q}`).expect(200);
    expect(pl.body.netProfit).toBe(N(-60_000));
    expect(
      pl.body.rows.find((r: { key: string }) => r.key === 'revenue')?.amounts?.[0] ?? '0',
    ).toBe('0');
    const cf = await P.get(c.token, `/accounting/reports/cash-flow?${q}`).expect(200);
    const flow = (key: string) =>
      cf.body.rows.find((r: { key: string }) => r.key === key)?.amounts?.[0];
    // capital is financing; the profit paid out is a cost of it, like the rest of what financing costs
    expect([flow('financing'), flow('operating')]).toEqual([N(1_000_000), N(-40_000)]);
    const parties = await P.get(c.token, '/islamic/financing/parties').expect(200);
    expect(parties.body.parties[0]).toMatchObject({
      holds_kobo: N(1_000_000),
      profit_owed_kobo: N(20_000),
    });
    const st = await P.get(c.token, `/islamic/financing/parties/${partyId}/statement`).expect(200);
    expect(st.body.events).toHaveLength(3);
    await agrees(c);
  });

  it('the Musharakah example: a loss follows capital, not the profit ratio, and profit follows the ratio', async () => {
    const c = await company('Musharakah');
    const id = await contract(c, 'musharakah', 'received', 400_000, {
      shareBp: 5000,
      capitalTreatment: 'equity',
    });
    await event(c, id, 'capital_in', 400_000).expect(201);
    const loss = await share(c, -100_000, { ownCapitalKobo: N(600_000) }).expect(201);
    await decide(c, loss.body.id).expect(200);
    expect(await balance(c, 'MUSHARAKAH_CAPITAL')).toBe(-K(360_000));
    const gain = await share(c, 100_000, { from: D('02-01'), to: D('02-28') }).expect(201);
    await decide(c, gain.body.id).expect(200);
    const b = await balances(c);
    expect(b.FINANCIER_PROFIT).toBe(N(-50_000));
    // equity: neither the loss nor the profit given to a partner is an expense
    expect(b.FINANCIER_PROFIT_EXPENSE ?? '0').toBe('0');
    await agrees(c);
  });

  it('shares nothing twice, explains a difference, and undoes the whole sharing', async () => {
    const c = await company('Sharing');
    const id = await contract(c, 'mudarabah', 'received', 100_000, {
      shareBp: 4000,
      capitalTreatment: 'liability',
    });
    expect((await share(c, 1000)).body.error?.code ?? (await share(c, 1000)).body.code).toBe(
      'NO_PARTNERS',
    );
    await event(c, id, 'capital_in', 100_000).expect(201);
    await share(c, 1000, { note: undefined }).expect(422);
    const one = await share(c, 1000).expect(201);
    await share(c, 1000, { from: D('01-20'), to: D('02-10') }).expect(409);
    await decide(c, one.body.id).expect(200);
    await decide(c, one.body.id).expect(409);
    const detail = await P.get(c.token, `/islamic/financing/contracts/${id}`).expect(200);
    const shared = detail.body.events.find((e: { kind: string }) => e.kind === 'profit_shared');
    await P.post(c.token, `/islamic/financing/events/${shared.id}/reverse`, {
      date: D('02-01'),
      reason: 'Wrong figure',
    }).expect(409);
    await P.post(c.token, `/islamic/financing/profit-bases/${one.body.id}/reverse`, {
      date: D('02-01'),
      reason: 'Wrong figure',
    }).expect(200);
    expect(await balance(c, 'FINANCIER_PROFIT')).toBe(0n);
    // the days are free again, and the reversed sharing does not count as a result
    const again = await share(c, 2000).expect(201);
    await decide(c, again.body.id, 'rejected').expect(200);
    await agrees(c);
  });

  it('refuses to approve a sharing once the books behind it have changed', async () => {
    const c = await company('Changed');
    const id = await contract(c, 'mudarabah', 'received', 100_000, {
      shareBp: 4000,
      capitalTreatment: 'liability',
    });
    await event(c, id, 'capital_in', 100_000).expect(201);
    const b = await share(c, 1000).expect(201);
    const lease = await contract(c, 'ijarah', 'received', 50_000);
    await event(c, lease, 'rent_paid', 5000, { accountId: await expenseAccount(c) }).expect(201);
    await decide(c, b.body.id).expect(409);
  });

  it('gives a partner their share even when the capital went back after the period', async () => {
    const c = await company('Left later');
    const id = await contract(c, 'mudarabah', 'received', 100_000, {
      shareBp: 4000,
      capitalTreatment: 'liability',
    });
    await event(c, id, 'capital_in', 100_000).expect(201);
    await event(c, id, 'capital_out', 100_000, { date: D('02-05') }).expect(201);
    const b = await share(c, 1000).expect(201);
    expect(b.body.shares).toMatchObject([{ amountKobo: N(400) }]);
    // a loss cannot take what is no longer there
    const loss = await P.post(c.token, '/islamic/financing/profit-bases/preview', {
      from: D('01-01'),
      to: D('01-31'),
      resultKobo: N(-1000),
    }).expect(200);
    expect(loss.body.shares).toMatchObject([{ amountKobo: '0' }]);
  });

  it('keeps a loss the business caused away from the partners', async () => {
    const c = await company('Fault');
    const id = await contract(c, 'mudarabah', 'received', 100_000, {
      shareBp: 4000,
      capitalTreatment: 'liability',
    });
    await event(c, id, 'capital_in', 100_000).expect(201);
    const b = await share(c, -5000, { businessBearsLoss: true }).expect(201);
    await decide(c, b.body.id).expect(200);
    expect(await balance(c, 'MUDARABAH_OBLIGATION')).toBe(-K(100_000));
  });

  it('a Qard Hasan received belongs to its financier', async () => {
    const c = await company('Qard party');
    const partyId = await party(c, 'Aisha');
    await P.post(c.token, '/islamic/qard-received', {
      lenderName: 'Aisha',
      partyId,
      amountKobo: N(50_000),
      receivedDate: D('01-02'),
      method: 'bank_transfer',
      purpose: 'Working money',
    }).expect(201);
    const st = await P.get(c.token, `/islamic/financing/parties/${partyId}/statement`).expect(200);
    expect(st.body.qard).toMatchObject([{ owed_kobo: N(50_000) }]);
  });
});

describe('Islamic contracts (AT09)', () => {
  it('Murabaha we sell: cost, disclosed profit and payments settle to nothing', async () => {
    const c = await company('Murabaha sale');
    const id = await contract(c, 'murabaha', 'provided', 100_000, { profitKobo: N(20_000) });
    await event(c, id, 'goods_bought', 100_000).expect(422); // proof of ownership first
    await event(c, id, 'goods_bought', 100_000, { proof: 'Receipt 12' }).expect(201);
    await event(c, id, 'goods_sold', 60_000, { proof: 'Agreement' }).expect(422);
    await event(c, id, 'payment', 10_000).expect(409);
    await event(c, id, 'goods_sold', 100_000, { proof: 'Agreement' }).expect(201);
    await event(c, id, 'payment', 60_000).expect(201);
    expect(await balance(c, 'MURABAHA_PROFIT')).toBe(-K(10_000));
    await agrees(c);
    await P.post(c.token, `/islamic/financing/contracts/${id}/close`, { reason: 'Done' }).expect(
      409,
    );
    await event(c, id, 'payment', 61_000).expect(422);
    await event(c, id, 'rebate', 5000).expect(201);
    const last = await event(c, id, 'payment', 55_000).expect(201);
    expect(last.body).toMatchObject({ outstandingKobo: '0', profitLeftKobo: '0' });
    const b = await balances(c);
    expect(b.MURABAHA_PROFIT).toBe(N(-15_000));
    expect(b.MURABAHA_GOODS).toBe('0');
    await agrees(c);
    await P.post(c.token, `/islamic/financing/contracts/${id}/close`, { reason: 'Done' }).expect(
      200,
    );
  });

  it('Murabaha we buy: profit counted before payment, taken back by a rebate, and never raised', async () => {
    const c = await company('Murabaha purchase');
    const id = await contract(c, 'murabaha', 'received', 100_000, { profitKobo: N(20_000) });
    const accountId = await expenseAccount(c);
    await event(c, id, 'goods_received', 100_000, { proof: 'Title', accountId }).expect(201);
    await event(c, id, 'profit_due', 20_000).expect(201);
    expect(await balance(c, 'MURABAHA_PAYABLE')).toBe(-K(120_000));
    await event(c, id, 'rebate', 5000).expect(201);
    expect(await balance(c, 'MURABAHA_EXPENSE')).toBe(K(15_000));
    await P.post(c.token, `/islamic/financing/contracts/${id}/amend`, {
      profitKobo: N(30_000),
      reason: 'Paid late',
    }).expect(422);
    await event(c, id, 'payment', 115_000).expect(201);
    expect(await balance(c, 'MURABAHA_PAYABLE')).toBe(0n);
    await agrees(c);
  });

  it('every other contract posts by its own rules and agrees with the books', async () => {
    const c = await company('Every contract');
    const expense = await expenseAccount(c);
    const run = async (
      type: string,
      side: 'received' | 'provided',
      steps: Array<[string, number, Record<string, unknown>?]>,
      more: Record<string, unknown> = {},
    ) => {
      const id = await contract(c, type, side, 100_000, more);
      for (const [kind, amount, extra] of steps) {
        const r = await event(c, id, kind, amount, { proof: 'Shown', ...extra });
        expect(r.status, `${type} ${side} ${kind}: ${JSON.stringify(r.body)}`).toBe(201);
      }
      return id;
    };
    await run(
      'diminishing_musharakah',
      'received',
      [
        ['share_funded', 100_000],
        ['rent_paid', 2000],
        ['share_bought', 40_000],
      ],
      { capitalTreatment: 'liability' },
    );
    await run('diminishing_musharakah', 'provided', [
      ['share_funded', 100_000],
      ['rent_received', 2000],
      ['share_sold', 45_000, { valueKobo: N(40_000) }],
    ]);
    await run(
      'ijarah',
      'received',
      [
        ['lease_recognised', 100_000],
        ['use_charge', 25_000],
        ['payment', 55_000],
      ],
      { profitKobo: N(10_000) },
    );
    await run('ijarah', 'provided', [
      ['asset_bought', 100_000],
      ['rent_received', 9000],
      ['upkeep', 1000],
      ['use_charge', 20_000],
      ['asset_sold', 70_000, { valueKobo: N(80_000) }],
    ]);
    await run('salam', 'received', [
      ['advance_in', 100_000],
      ['delivered', 100_000],
    ]);
    await run('salam', 'provided', [
      ['advance_out', 100_000],
      ['goods_received', 90_000, { accountId: expense }],
      ['refund_in', 10_000],
    ]);
    await run('istisna', 'received', [
      ['advance_in', 100_000],
      ['milestone', 60_000],
    ]);
    await run('istisna', 'provided', [
      ['advance_out', 50_000],
      ['goods_received', 50_000, { accountId: expense }],
    ]);
    await run('wakala', 'received', [
      ['funds_in', 100_000],
      ['funds_used', 80_000],
      ['fee_kept', 5000],
    ]);
    await run('wakala', 'provided', [
      ['invested', 100_000],
      ['fee_paid', 1000],
      ['income', 3000],
    ]);
    await run('sukuk', 'received', [
      ['capital_in', 100_000],
      ['distribution_due', 5000],
      ['profit_paid', 5000],
      ['capital_out', 100_000],
    ]);
    await run('sukuk', 'provided', [
      ['invested', 100_000],
      ['income', 4000],
      ['gain', 1000],
    ]);
    await run('islamic_fund', 'provided', [
      ['invested', 100_000],
      ['returned', 0, { valueKobo: N(100_000) }],
    ]);
    await run('takaful', 'provided', [
      ['contribution', 100_000],
      ['cover_used', 25_000],
      ['claim_agreed', 8000],
      ['claim_paid', 8000],
    ]);
    await run('jualah', 'provided', [['reward_out', 1000, { accountId: expense }]]);
    await run('mudarabah', 'provided', [
      ['invested', 100_000],
      ['income', 9000],
      ['loss', 10_000],
      ['returned', 95_000, { valueKobo: N(90_000) }],
    ]);
    await run('musharakah', 'provided', [
      ['invested', 100_000],
      ['income', 1000],
    ]);
    const b = await balances(c);
    expect(b.CLIENT_FUNDS).toBe(N(-15_000));
    expect(b.IJARAH_ASSETS).toBe('0');
    expect(b.MUDARABAH_INVESTMENT).toBe('0');
    await agrees(c);
    // a guarantee has its own events, and a payment on a debt is not one of them
    const g = await contract(c, 'kafala', 'provided', 100_000);
    await event(c, g, 'payment', 1000).expect(422);
  });

  it('questions a repeat, holds to what was agreed, and reverses in order', async () => {
    const c = await company('Guards');
    const id = await contract(c, 'sukuk', 'provided', 100_000);
    await event(c, id, 'invested', 50_000, { date: `${Number(YEAR) - 1}-12-31` }).expect(422);
    const first = await event(c, id, 'invested', 50_000).expect(201);
    await event(c, id, 'invested', 50_000).expect(409);
    await event(c, id, 'invested', 50_000, { confirmDuplicate: true }).expect(201);
    await event(c, id, 'invested', 1).expect(422);
    await event(c, id, 'returned', 80_000, { valueKobo: N(80_000) }).expect(201);
    const undo = (eventId: string) =>
      P.post(c.token, `/islamic/financing/events/${eventId}/reverse`, {
        date: D('01-03'),
        reason: 'Recorded by mistake',
      });
    await undo(first.body.id).expect(409);
    const detail = await P.get(c.token, `/islamic/financing/contracts/${id}`).expect(200);
    const sold = detail.body.events.find((e: { kind: string }) => e.kind === 'returned');
    await undo(sold.id).expect(200);
    await undo(first.body.id).expect(200);
    await undo(first.body.id).expect(409);
    expect(await balance(c, 'SUKUK_INVESTMENT')).toBe(K(50_000));
    await agrees(c);
  });

  it('needs approval, by someone else when there is someone else, and by a person who may', async () => {
    const c = await company('Approval');
    const accountant = await member(c, 'accountant');
    const reader = await member(c, 'read_only');
    const partyId = await party(c);
    const body = {
      type: 'sukuk',
      side: 'provided',
      partyId,
      title: 'Sukuk one',
      startDate: D('01-01'),
      amountKobo: N(1000),
    };
    const ok = { shariahApprovedBy: 'Adviser', shariahReference: 'SR-9' };
    await P.post(reader, '/islamic/financing/contracts', body).expect(403);
    const mine = await P.post(accountant, '/islamic/financing/contracts', body).expect(201);
    const path = `/islamic/financing/contracts/${mine.body.id}`;
    await event(c, mine.body.id, 'invested', 1000).expect(409);
    await P.post(accountant, `${path}/approve`, ok).expect(403);
    await P.post(c.token, `${path}/approve`, {}).expect(400);
    await P.post(c.token, `${path}/approve`, ok).expect(200);
    await member(c, 'owner');
    const own = await P.post(c.token, '/islamic/financing/contracts', body).expect(201);
    await P.post(c.token, `/islamic/financing/contracts/${own.body.id}/approve`, ok).expect(403);
    const other = await company('Outsider');
    await P.get(other.token, path).expect(404);
  });

  it('keeps every change to the terms, with the reason', async () => {
    const c = await company('Amend');
    const id = await contract(c, 'murabaha', 'received', 100_000, { profitKobo: N(20_000) });
    await P.post(c.token, `/islamic/financing/contracts/${id}/amend`, {
      profitKobo: N(15_000),
      reason: 'Agreed a lower price',
    }).expect(200);
    const d = await P.get(c.token, `/islamic/financing/contracts/${id}`).expect(200);
    expect(d.body.changes).toMatchObject([
      {
        reason: 'Agreed a lower price',
        changes: { profit_kobo: { from: N(20_000), to: N(15_000) } },
      },
    ]);
  });

  it('works for a business still on its old chart, and keeps its accounts out of manual journals', async () => {
    const c = await classic('Classic financing');
    const id = await contract(c, 'mudarabah', 'received', 100_000, {
      shareBp: 4000,
      capitalTreatment: 'liability',
    });
    await event(c, id, 'capital_in', 100_000).expect(201);
    await agrees(c);
    const control = await P.asBusiness(
      c.id,
      async (tx) =>
        (
          await tx.query(
            `SELECT a.is_control FROM accounts a JOIN account_mappings m ON m.account_id = a.id WHERE m.key = 'MUDARABAH_OBLIGATION'`,
          )
        ).rows[0].is_control,
    );
    expect(control).toBe(true);
  });
});
