import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakeGateway } from '../src/billing/fake.gateway.js';
import { PaymentGateway } from '../src/billing/payment-gateway.js';
import { VendorBillingService } from '../src/vendor/vendor-billing.service.js';
import { bootPlatform, PASSWORD, type Platform } from './platform-helpers.js';

let P: Platform;
let gateway: FakeGateway;
let plans: VendorBillingService;

async function loginTenant(email: string): Promise<string> {
  const r = await P.http.post('/auth/login').send({ email, password: PASSWORD }).expect(200);
  return r.body.accessToken as string;
}

async function newVendor(name: string, tier: 'basic' | 'standard' | 'premium' = 'basic') {
  const biz = await P.business(`${name} ${P.stamp}`, { confirm: true });
  const token = await loginTenant(biz.email);
  await P.post(token, '/vendor/onboard', {
    tradingName: name,
    category: 'Food & Commodities',
    state: 'Kano',
    tier,
  }).expect(201);
  return { biz, token };
}

const plan = async (token: string) =>
  (await P.get(token, '/vendor/subscription').expect(200)).body.subscription as {
    status: string;
    tier: string;
    current_period_end: string;
  };
const profileStatus = (tenantId: string) =>
  P.asBusiness(
    tenantId,
    async (c) =>
      (
        await c.query(
          `SELECT subscription_status, tier FROM vendor_profiles WHERE tenant_id = $1`,
          [tenantId],
        )
      ).rows[0] as { subscription_status: string; tier: string },
  );
const backdate = (tenantId: string, periodEndDaysAgo: number, graceEndDaysAgo: number) =>
  P.asBusiness(tenantId, (c) =>
    c.query(
      `UPDATE vendor_subscriptions
          SET current_period_end = now() - make_interval(days => $2),
              grace_ends_at = now() - make_interval(days => $3)
        WHERE tenant_id = $1`,
      [tenantId, periodEndDaysAgo, graceEndDaysAgo],
    ),
  );
const titles = (tenantId: string) =>
  P.asBusiness(tenantId, async (c) =>
    (await c.query(`SELECT title FROM notifications ORDER BY created_at`)).rows.map(
      (r) => r.title as string,
    ),
  );

describe('paying for a vendor plan', () => {
  beforeAll(async () => {
    P = await bootPlatform();
    gateway = P.app.get(PaymentGateway) as FakeGateway;
    plans = P.app.get(VendorBillingService);
  });
  afterAll(async () => {
    await P.close();
  });

  it('starts a new vendor on a 14-day trial, listed meanwhile', async () => {
    const { biz, token } = await newVendor('Trial Grains');
    const s = await plan(token);
    expect(s.status).toBe('trialing');
    const days = (Date.parse(s.current_period_end) - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(13.9);
    expect(days).toBeLessThanOrEqual(14);
    expect((await profileStatus(biz.id)).subscription_status).toBe('active');
  });

  it('never changes the tier without a payment, by the old route or by onboarding again', async () => {
    const { biz, token } = await newVendor('Free Rider Foods');
    await P.post(token, '/vendor/subscription/activate', { tier: 'premium' }).expect(404);
    await P.post(token, '/vendor/onboard', {
      tradingName: 'Free Rider Foods',
      category: 'Food & Commodities',
      tier: 'premium',
    }).expect(201);
    expect((await profileStatus(biz.id)).tier).toBe('basic');
    expect((await plan(token)).tier).toBe('basic');
  });

  it('refuses a payment for a different amount than was asked', async () => {
    const { token } = await newVendor('Short Pay Stores');
    const { reference } = (
      await P.post(token, '/vendor/subscription/checkout', { tier: 'premium' }).expect(201)
    ).body as { reference: string };
    gateway.succeed(reference, { amountKobo: 100n });
    const r = await P.post(token, '/vendor/subscription/confirm', { reference }).expect(200);
    expect(r.body.outcome).toBe('rejected');
    expect((await plan(token)).status).toBe('trialing');
  });

  it('applies a paid period once, and paying again for the same tier adds to it', async () => {
    const { biz, token } = await newVendor('Twice Paid Mills', 'standard');
    const pay = async () => {
      const { reference } = (
        await P.post(token, '/vendor/subscription/checkout', { tier: 'standard' }).expect(201)
      ).body as { reference: string };
      gateway.succeed(reference);
      return reference;
    };
    const first = await pay();
    expect(
      (await P.post(token, '/vendor/subscription/confirm', { reference: first })).body.outcome,
    ).toBe('applied');
    expect(
      (await P.post(token, '/vendor/subscription/confirm', { reference: first })).body.outcome,
    ).toBe('already_paid');
    const end1 = Date.parse((await plan(token)).current_period_end);
    expect((end1 - Date.now()) / 86_400_000).toBeGreaterThan(29.9);
    await P.post(token, '/vendor/subscription/confirm', { reference: await pay() }).expect(200);
    const end2 = Date.parse((await plan(token)).current_period_end);
    expect(Math.round((end2 - end1) / 86_400_000)).toBe(30);
    expect((await profileStatus(biz.id)).subscription_status).toBe('active');
  });

  it('moves an unpaid plan to grace, then hides the listing, and tells the vendor each time', async () => {
    const { biz, token } = await newVendor('Lapsed Traders');
    await backdate(biz.id, 1, -6); // the trial ended yesterday; the grace runs 6 more days
    await plans.tick();
    expect((await plan(token)).status).toBe('grace');
    expect((await profileStatus(biz.id)).subscription_status).toBe('grace');
    expect(await titles(biz.id)).toContain('Your vendor trial has ended');

    await backdate(biz.id, 8, 1); // and the grace ended yesterday
    await plans.tick();
    expect((await plan(token)).status).toBe('expired');
    expect((await profileStatus(biz.id)).subscription_status).toBe('expired');
    expect(await titles(biz.id)).toContain('Your vendor listing is hidden');

    // paying lists them again at once
    const { reference } = (
      await P.post(token, '/vendor/subscription/checkout', { tier: 'basic' }).expect(201)
    ).body as { reference: string };
    gateway.succeed(reference);
    await P.post(token, '/vendor/subscription/confirm', { reference }).expect(200);
    expect((await plan(token)).status).toBe('active');
    expect((await profileStatus(biz.id)).subscription_status).toBe('active');
  });

  it('reminds the vendor once, a few days before the trial ends', async () => {
    const { biz } = await newVendor('Reminded Stores');
    await backdate(biz.id, -2, -9); // two days left
    await plans.tick();
    await plans.tick();
    const t = await titles(biz.id);
    expect(t.filter((x) => x.startsWith('Your vendor trial ends in'))).toHaveLength(1);
  });

  it('applies a payment whose webhook never came, when the job checks it later', async () => {
    const { biz, token } = await newVendor('Quiet Webhook Ltd');
    const { reference } = (
      await P.post(token, '/vendor/subscription/checkout', { tier: 'basic' }).expect(201)
    ).body as { reference: string };
    gateway.succeed(reference);
    await P.asBusiness(biz.id, (c) =>
      c.query(
        `UPDATE vendor_subscription_payments SET created_at = now() - interval '20 minutes' WHERE reference = $1`,
        [reference],
      ),
    );
    expect((await plans.tick()).reconciled).toBeGreaterThanOrEqual(1);
    expect((await plan(token)).status).toBe('active');
  });

  it('starts the vendor plan trial for a vendor who joins through Join as a Vendor', async () => {
    const email = `vendor.plan.${P.stamp}@dir.test`;
    await P.http
      .post('/auth/register')
      .send({
        state: 'Lagos',
        lga: 'Ikeja',
        businessName: `Joined Vendor ${P.stamp}`,
        ownerName: 'Vendor Joiner',
        email,
        phone: '+234 803 000 0002',
        password: PASSWORD,
        accountType: 'vendor',
      })
      .expect(201);
    await P.http
      .post('/auth/verify-email')
      .send({ token: P.mail.last('verify_email', email)!.token })
      .expect(204);
    const token = await loginTenant(email);
    // a vendor-only account may pay for its vendor plan, though it can open nothing of the business app
    const s = await plan(token);
    expect(s.status).toBe('trialing');
    await P.post(token, '/vendor/subscription/checkout', { tier: 'basic' }).expect(201);
  });

  it('starts a trial for a vendor profile made before vendor plans were paid for', async () => {
    const biz = await P.business(`Old Vendor ${P.stamp}`, { confirm: true });
    await P.asBusiness(biz.id, (c) =>
      c.query(
        `INSERT INTO vendor_profiles (tenant_id, vendor_code, trading_name, business_type, category, tier, created_by)
         VALUES ($1, $2, 'Old Vendor', 'wholesaler', 'General', 'standard', $3)`,
        [biz.id, `VND-OLD${P.stamp}`.slice(0, 20), biz.userId],
      ),
    );
    expect((await plans.tick()).trialsStarted).toBeGreaterThanOrEqual(1);
    const token = await loginTenant(biz.email);
    const s = await plan(token);
    expect(s.status).toBe('trialing');
    expect(s.tier).toBe('standard');
  });
});
