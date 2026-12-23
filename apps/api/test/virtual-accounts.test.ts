import { createHmac, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadEnv } from '../src/config/env.js';
import { MtechProvider } from '../src/virtual-accounts/mtech.provider.js';
import { VirtualAccountJobs } from '../src/virtual-accounts/virtual-accounts.jobs.js';
import { VirtualAccountsService } from '../src/virtual-accounts/virtual-accounts.service.js';
import { migratorPool, testEnv } from './helpers.js';
import { bootPlatform, PASSWORD, type Platform } from './platform-helpers.js';

const BASE = 'https://mtech.test';
const SHARED_KEY = 'sk_test_shared_123456';
const JAIZ_KEY = 'sk_test_jaiz_654321';
const HOOK_SECRET = 'whsec_test_secret_abc';

/**
 * A stand-in for the Mtech Public API, answering the real client's fetch calls: accounts and payments are kept per
 * API key, as Mtech keeps them per merchant.
 */
const mtech = {
  accounts: [] as Array<{
    key: string;
    id: string;
    name: string;
    number: string;
    reference: string;
  }>,
  payments: [] as Array<{ key: string; [k: string]: unknown }>,
  /** the next account creation answers with this status (and body), once */
  failNext: null as null | { status: number; body: object },
  calls: [] as Array<{ key: string; method: string; path: string }>,
};
const realFetch = globalThis.fetch;
const fakeFetch = async (input: string | URL | Request, init?: RequestInit) => {
  const u = String(input instanceof Request ? input.url : input);
  if (!u.startsWith(BASE)) return realFetch(input, init);
  const path = u.slice(BASE.length);
  const key = String((init?.headers as Record<string, string>)?.authorization ?? '').replace(
    'Bearer ',
    '',
  );
  const method = init?.method ?? 'GET';
  mtech.calls.push({ key, method, path });
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  if (![SHARED_KEY, JAIZ_KEY].includes(key)) return json(401, { error: 'Invalid API key' });
  if (method === 'POST' && path === '/v1/accounts') {
    if (mtech.failNext) {
      const f = mtech.failNext;
      mtech.failNext = null;
      return json(f.status, f.body);
    }
    const b = JSON.parse(String(init!.body));
    const a = {
      key,
      id: `cmt_${randomUUID().slice(0, 8)}`,
      name: b.name,
      number: `10${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`,
      reference: b.reference,
    };
    mtech.accounts.push(a);
    return json(201, {
      ...a,
      key: undefined,
      type: 'static',
      status: 'good',
      statusLabel: 'Active',
    });
  }
  if (method === 'GET' && path === '/v1/payments')
    return json(
      200,
      mtech.payments
        .filter((p) => p.key === key)
        .map(({ key: _k, ...p }) => p)
        .reverse(),
    );
  return json(404, { error: 'Not found' });
};

const signed = (body: object, timestamp = Date.now(), secret = HOOK_SECRET) => {
  const raw = JSON.stringify(body);
  const sig = createHmac('sha256', secret).update(`${timestamp}.${raw}`).digest('hex');
  return {
    raw,
    headers: {
      'content-type': 'application/json',
      'x-mtech-event': String((body as { event?: string }).event ?? ''),
      'x-mtech-timestamp': String(timestamp),
      'x-mtech-signature': `sha256=${sig}`,
    },
  };
};

const ENV = {
  VIRTUAL_ACCOUNT_PROVIDER: 'mtech',
  MTECH_BASE_URL: BASE,
  MTECH_SECRET_KEY: SHARED_KEY,
  MTECH_BANK_KEYS: JSON.stringify({ jaiz: JAIZ_KEY }),
  MTECH_WEBHOOK_SECRETS: `other_secret,${HOOK_SECRET}`,
};

let P: Platform;
let va: VirtualAccountsService;
let staffToken: string;
const migrator = migratorPool();
let n = 0;

beforeAll(async () => {
  vi.stubGlobal('fetch', fakeFetch);
  P = await bootPlatform(ENV);
  va = P.app.get(VirtualAccountsService);
  staffToken = (await P.staff('super_admin')).token;
});
afterAll(async () => {
  await P.close();
  await migrator.end();
  vi.unstubAllGlobals();
});
beforeEach(async () => {
  mtech.failNext = null;
  await migrator.query(`UPDATE virtual_account_banks SET enabled = true`);
});

const signup = (extra: object = {}) => {
  const email = `va.${P.stamp}${++n}@example.ng`;
  return P.http
    .post('/auth/register')
    .send({
      state: 'Lagos',
      lga: 'Ikeja',
      businessName: `Halal Traders ${n}`,
      ownerName: 'Aisha Bello',
      email,
      phone: '+234 803 000 0000',
      password: PASSWORD,
      ...extra,
    })
    .then((r) => ({ r, email }));
};

async function signIn(email: string) {
  await P.http
    .post('/auth/verify-email')
    .send({ token: P.mail.last('verify_email', email)!.token })
    .expect(204);
  const l = await P.http.post('/auth/login').send({ email, password: PASSWORD }).expect(200);
  return { authorization: `Bearer ${l.body.accessToken}` };
}

/** Sign-up opens the account in the background; wait for that attempt to finish. */
async function settled(tenantId: string) {
  for (let i = 0; i < 50; i++) {
    const r = await migrator.query(
      `SELECT status, attempts, next_attempt_at > now() + interval '1 minute' AS leased FROM virtual_accounts WHERE tenant_id = $1`,
      [tenantId],
    );
    const row = r.rows[0];
    if (row && (row.status !== 'pending' || (row.attempts > 0 && !row.leased))) return row.status;
    await new Promise((res) => setTimeout(res, 50));
  }
  throw new Error('virtual account attempt did not finish');
}

describe('MtechProvider', () => {
  const provider = new MtechProvider(loadEnv(testEnv(ENV)));

  it('uses a bank’s own key when it has one, and the shared key otherwise', () => {
    expect(provider.connectionFor('jaiz')).toBe('jaiz');
    expect(provider.connectionFor('lotus')).toBe('default');
    expect(provider.connections().sort()).toEqual(['default', 'jaiz']);
  });

  it('accepts a genuine webhook signed with any configured secret', () => {
    const now = Date.now();
    const s = signed({ event: 'payment.received', account: '1098234471', amount: 25000 }, now);
    const notice = provider.verifyWebhook(Buffer.from(s.raw), s.headers, new Date(now));
    expect(notice).toMatchObject({ type: 'payment.received', accountNumber: '1098234471' });
  });

  it('refuses a forged, altered or stale webhook', () => {
    const now = Date.now();
    const body = { event: 'payment.received', account: '1098234471', amount: 25000 };
    const forged = signed(body, now, 'not_the_secret');
    expect(
      provider.verifyWebhook(Buffer.from(forged.raw), forged.headers, new Date(now)),
    ).toBeNull();
    const s = signed(body, now);
    const altered = Buffer.from(s.raw.replace('25000', '99999'));
    expect(provider.verifyWebhook(altered, s.headers, new Date(now))).toBeNull();
    const old = signed(body, now - 10 * 60_000);
    expect(provider.verifyWebhook(Buffer.from(old.raw), old.headers, new Date(now))).toBeNull();
    expect(provider.verifyWebhook(Buffer.from(s.raw), {}, new Date(now))).toBeNull();
  });

  it('reads whole-naira amounts as kobo', async () => {
    mtech.payments.push({
      key: SHARED_KEY,
      id: 'pay_unit_1',
      customer: 'Bello Stores',
      ref: 'INV-1',
      accountNumber: '1000000001',
      amountValue: 25000,
      status: 'good',
      receivedAt: '2026-12-01T09:00:00.000Z',
    });
    const list = await provider.listPayments('default');
    expect(list.find((p) => p.providerPaymentId === 'pay_unit_1')).toMatchObject({
      amountKobo: 2_500_000n,
      status: 'received',
      payerName: 'Bello Stores',
    });
  });
});

describe('virtual account at sign-up', () => {
  it('lists the partner banks that are switched on', async () => {
    const r = await P.http.get('/virtual-account/banks').expect(200);
    expect(r.body.banks.map((b: { key: string }) => b.key)).toEqual([
      'lotus',
      'jaiz',
      'taj',
      'alternative',
    ]);
    expect(r.body.banks[0]).toEqual({ key: 'lotus', name: 'Lotus Bank' });
  });

  it('asks for a bank, and refuses one that is not offered', async () => {
    const none = (await signup()).r;
    expect(none.status).toBe(422);
    expect(none.body.code ?? none.body.error?.code).toBe('VIRTUAL_ACCOUNT_BANK_REQUIRED');
    await migrator.query(`UPDATE virtual_account_banks SET enabled = false WHERE key = 'taj'`);
    const off = (await signup({ virtualAccountBank: 'taj' })).r;
    expect(off.status).toBe(422);
    const made = (await signup({ virtualAccountBank: 'nosuchbank' })).r;
    expect(made.status).toBe(422);
  });

  it('opens the account with the chosen bank’s Mtech connection straight after sign-up', async () => {
    const { r, email } = await signup({ virtualAccountBank: 'jaiz' });
    expect(r.status).toBe(201);
    const tenantId = r.body.tenantId as string;
    expect(await settled(tenantId)).toBe('active');
    const call = mtech.calls.filter((c) => c.method === 'POST').at(-1)!;
    expect(call.key).toBe(JAIZ_KEY);
    expect(mtech.accounts.at(-1)!.reference).toBe(`BVA-${tenantId}`);

    const me = await P.http
      .get('/virtual-account')
      .set(await signIn(email))
      .expect(200);
    expect(me.body.account).toMatchObject({
      bankKey: 'jaiz',
      bankName: 'Jaiz Bank',
      status: 'active',
      accountNumber: mtech.accounts.at(-1)!.number,
    });
  });

  it('still signs the business up when Mtech is down, and retries in the background', async () => {
    mtech.failNext = { status: 503, body: { error: 'Service unavailable' } };
    const { r } = await signup({ virtualAccountBank: 'lotus' });
    expect(r.status).toBe(201);
    const tenantId = r.body.tenantId as string;
    expect(await settled(tenantId)).toBe('pending');
    // the retry falls due
    await migrator.query(
      `UPDATE virtual_accounts SET next_attempt_at = now() - interval '1 second' WHERE tenant_id = $1`,
      [tenantId],
    );
    await P.app.get(VirtualAccountJobs).tick();
    const row = (
      await migrator.query(
        `SELECT status, account_number, attempts FROM virtual_accounts WHERE tenant_id = $1`,
        [tenantId],
      )
    ).rows[0];
    expect(row).toMatchObject({ status: 'active', attempts: 2 });
    expect(row.account_number).toMatch(/^\d{10}$/);
  });

  it('marks a refused account as failed, and lets the business choose again', async () => {
    mtech.failNext = { status: 400, body: { error: 'Validation failed' } };
    const { r, email } = await signup({ virtualAccountBank: 'lotus' });
    const tenantId = r.body.tenantId as string;
    expect(await settled(tenantId)).toBe('failed');
    const auth = await signIn(email);
    const before = await P.http.get('/virtual-account').set(auth).expect(200);
    expect(before.body.account).toMatchObject({ status: 'failed', accountNumber: null });
    expect(before.body.account.problem).toBeTruthy();
    const after = await P.http
      .post('/virtual-account')
      .set(auth)
      .send({ bankKey: 'taj' })
      .expect(200);
    expect(after.body.account).toMatchObject({ status: 'active', bankKey: 'taj' });
    await P.http.post('/virtual-account').set(auth).send({ bankKey: 'lotus' }).expect(409);
  });

  it('lets a business sign up without one while no partner bank is live', async () => {
    await migrator.query(`UPDATE virtual_account_banks SET enabled = false`);
    expect((await P.http.get('/virtual-account/banks').expect(200)).body.banks).toEqual([]);
    const { r } = await signup();
    expect(r.status).toBe(201);
    const row = await migrator.query(`SELECT 1 FROM virtual_accounts WHERE tenant_id = $1`, [
      r.body.tenantId,
    ]);
    expect(row.rowCount).toBe(0);
  });
});

describe('payments into a virtual account', () => {
  let tenantId: string;
  let number: string;
  let auth: { authorization: string };
  let otherAuth: { authorization: string };

  beforeAll(async () => {
    // runs before the per-test beforeEach, so switch the banks back on here too
    await migrator.query(`UPDATE virtual_account_banks SET enabled = true`);
    const a = await signup({ virtualAccountBank: 'lotus' });
    tenantId = a.r.body.tenantId;
    await settled(tenantId);
    number = (
      await migrator.query(`SELECT account_number FROM virtual_accounts WHERE tenant_id = $1`, [
        tenantId,
      ])
    ).rows[0].account_number;
    auth = await signIn(a.email);
    const b = await signup({ virtualAccountBank: 'lotus' });
    await settled(b.r.body.tenantId);
    otherAuth = await signIn(b.email);
  });

  const pay = (id: string, naira: number, status = 'good') =>
    mtech.payments.push({
      key: SHARED_KEY,
      id,
      merchantId: 'm1',
      customer: 'Musa Ibrahim',
      ref: 'INV-77',
      accountId: 'a1',
      accountNumber: number,
      amountValue: naira,
      status,
      statusLabel: 'Matched',
      receivedAt: new Date().toISOString(),
    });

  it('records a payment when Mtech sends a signed webhook, once', async () => {
    pay('pay_hook_1', 25000);
    const s = signed({
      event: 'payment.received',
      reference: 'INV-77',
      account: number,
      amount: 25000,
      status: 'Matched',
    });
    const r = await P.http.post('/webhooks/mtech').set(s.headers).send(s.raw).expect(200);
    expect(r.body.status).toBe('processed');
    // the same delivery again changes nothing
    const again = await P.http.post('/webhooks/mtech').set(s.headers).send(s.raw).expect(200);
    expect(again.body.status).toBe('duplicate');

    const me = await P.http.get('/virtual-account').set(auth).expect(200);
    expect(me.body.payments).toHaveLength(1);
    expect(me.body.payments[0]).toMatchObject({
      amount: '2500000',
      status: 'received',
      payerName: 'Musa Ibrahim',
    });
    expect(me.body.totals).toMatchObject({ received: '2500000', count: 1 });
    // another business sees none of it
    const other = await P.http.get('/virtual-account').set(otherAuth).expect(200);
    expect(other.body.payments).toEqual([]);
  });

  it('refuses a webhook that is not signed by Mtech', async () => {
    const s = signed(
      { event: 'payment.received', account: number, amount: 1 },
      Date.now(),
      'forged',
    );
    await P.http.post('/webhooks/mtech').set(s.headers).send(s.raw).expect(401);
  });

  it('picks up a payment whose webhook never came, and a later reversal', async () => {
    pay('pay_missed_1', 4000);
    await va.sync();
    let me = await P.http.get('/virtual-account').set(auth).expect(200);
    expect(me.body.payments.map((p: { amount: string }) => p.amount)).toContain('400000');

    const p = mtech.payments.find((x) => x.id === 'pay_missed_1')!;
    p.status = 'bad';
    await va.sync();
    await va.sync(); // nothing new
    me = await P.http.get('/virtual-account').set(auth).expect(200);
    expect(me.body.payments.find((x: { amount: string }) => x.amount === '400000').status).toBe(
      'reversed',
    );
    expect(me.body.totals).toMatchObject({ received: '2500000', count: 1 });
  });
});

describe('virtual accounts in the Admin Console', () => {
  const as = () => ({ Authorization: `Bearer ${staffToken}` });

  it('shows which banks are on and connected, and switches one off', async () => {
    const r = await P.http.get('/admin/virtual-accounts/banks').set(as()).expect(200);
    expect(r.body.provider).toBe('mtech');
    expect(r.body.banks.find((b: { key: string }) => b.key === 'jaiz')).toMatchObject({
      enabled: true,
      connected: true,
    });
    await P.http
      .patch('/admin/virtual-accounts/banks/taj')
      .set(as())
      .send({ enabled: false })
      .expect(200);
    const banks = (await P.http.get('/virtual-account/banks').expect(200)).body.banks;
    expect(banks.map((b: { key: string }) => b.key)).not.toContain('taj');
  });

  it('lists the businesses’ accounts and retries a failed one', async () => {
    mtech.failNext = { status: 400, body: { error: 'Validation failed' } };
    const { r } = await signup({ virtualAccountBank: 'lotus', businessName: 'Retry Me Ltd' });
    const tenantId = r.body.tenantId as string;
    expect(await settled(tenantId)).toBe('failed');
    const list = await P.http.get('/admin/virtual-accounts?status=failed').set(as()).expect(200);
    expect(list.body.accounts.map((a: { tenantId: string }) => a.tenantId)).toContain(tenantId);
    const retried = await P.http
      .post(`/admin/virtual-accounts/${tenantId}/retry`)
      .set(as())
      .expect(200);
    expect(retried.body.outcome).toBe('active');
  });

  it('keeps the bank list away from staff without the permission', async () => {
    const support = (await P.staff('support', 'Support Staff')).token;
    await P.http
      .patch('/admin/virtual-accounts/banks/lotus')
      .set({ Authorization: `Bearer ${support}` })
      .send({ enabled: false })
      .expect(403);
  });
});
