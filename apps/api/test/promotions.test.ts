import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migratorPool } from './helpers.js';
import { bootPlatform, PASSWORD, type Platform } from './platform-helpers.js';

let P: Platform;
let su: string;
const db = migratorPool();
const DAY = 86_400_000;
let n = 0;
// growth-standard is a paid plan seeded for tests, ₦21,756 a month
const PLAN = 'growth-standard';

beforeAll(async () => {
  P = await bootPlatform();
  su = (await P.staff('super_admin')).token;
});
afterAll(async () => {
  await P.close();
  await db.end();
});

const code = (r: { body: { code?: string } }) => r.body.code;
const uniq = (stem: string) => `${stem}${P.stamp.slice(-6)}${++n}`.toUpperCase();

async function owner(name: string) {
  const b = await P.business(`${name} ${P.stamp}${++n}`, { confirm: true });
  const l = await P.http
    .post('/auth/login')
    .send({ email: b.email, password: PASSWORD })
    .expect(200);
  return { ...b, auth: { authorization: `Bearer ${l.body.accessToken}` } };
}
type Owner = Awaited<ReturnType<typeof owner>>;

async function promo(body: Record<string, unknown>, publish = true) {
  const id = (await P.post(su, '/admin/promotions', { name: 'Test campaign', ...body }).expect(201))
    .body.id as string;
  if (publish)
    await P.http
      .patch(`/admin/promotions/${id}`)
      .set({ Authorization: `Bearer ${su}` })
      .send({ status: 'active' })
      .expect(200);
  return id;
}
const checkout = (o: Owner, body: object) =>
  P.http
    .post('/billing/checkout')
    .set(o.auth)
    .send({ planKey: PLAN, period: 'monthly', ...body });
async function payInvoice(reference: string) {
  const r = await P.http.post(`/dev/fake-gateway/${reference}/pay`).expect(201);
  expect(r.body.outcome).toBe('applied');
}
const sub = async (o: Owner) =>
  (await P.http.get('/billing/subscription').set(o.auth).expect(200)).body;

describe('promo codes', () => {
  it('take a percentage off once they are published, once per business, and show in the campaign figures', async () => {
    const c = uniq('RAMADAN');
    const id = await promo({ code: c, kind: 'percent', percent: 20 }, false);
    const o = await owner('Promo');
    // a draft code is not live
    expect(code(await checkout(o, { promoCode: c }).expect(422))).toBe('PROMO_INVALID');
    await P.http
      .patch(`/admin/promotions/${id}`)
      .set({ Authorization: `Bearer ${su}` })
      .send({ status: 'active' })
      .expect(200);

    const check = (
      await P.http
        .post('/billing/promo/check')
        .set(o.auth)
        .send({ code: c.toLowerCase(), planKey: PLAN, period: 'monthly' })
        .expect(200)
    ).body;
    expect(BigInt(check.discount)).toBe(BigInt(check.listPrice) / 5n);
    const out = (await checkout(o, { promoCode: ` ${c.toLowerCase()} ` }).expect(200)).body;
    expect(out.invoice.total).toBe(check.total);
    await payInvoice(out.invoice.reference);

    // used: a second time is refused, and the campaign counts it
    expect(code(await checkout(o, { promoCode: c }).expect(422))).toBe('PROMO_ALREADY_USED');
    const row = (await P.get(su, '/admin/promotions').expect(200)).body.promotions.find(
      (p: { id: string }) => p.id === id,
    );
    expect(row).toMatchObject({ uses: 1, businesses: 1, redeemedCount: 1, revenue: check.total });
    expect(row.discountGiven).toBe(check.discount);
    const used = (await P.get(su, `/admin/promotions/${id}/redemptions`).expect(200)).body
      .redemptions;
    expect(used[0]).toMatchObject({ status: 'applied', business: o.name });
  });

  it('gives free months on top of a yearly plan, and refuses other periods', async () => {
    const c = uniq('PAY12GET3');
    await promo({ code: c, kind: 'free_time', bonusMonths: 3, periods: ['yearly'] });
    const o = await owner('Bonus');
    expect(code(await checkout(o, { promoCode: c }).expect(422))).toBe('PROMO_NOT_FOR_PERIOD');
    const out = (await checkout(o, { period: 'yearly', promoCode: c }).expect(200)).body;
    await payInvoice(out.invoice.reference);
    const s = await sub(o);
    const start = new Date(s.currentPeriodStart ?? s.periodStart ?? Date.now()).getTime();
    const end = new Date(s.currentPeriodEnd ?? s.periodEnd).getTime();
    // 15 months, give or take the length of the months
    expect((end - start) / DAY).toBeGreaterThan(450);
    expect((end - start) / DAY).toBeLessThan(462);
  });

  it('a code that covers the whole price activates the plan with nothing to pay', async () => {
    const c = uniq('FULLYFREE');
    await promo({ code: c, kind: 'percent', percent: 100 });
    const o = await owner('Free');
    const out = (await checkout(o, { promoCode: c }).expect(200)).body;
    expect(out.applied).toBe(true);
    expect((await sub(o)).status).toBe('active');
  });

  it('stops at its total limit and its end date, and is kept to its plans and customers', async () => {
    const limited = uniq('ONEONLY');
    await promo({ code: limited, kind: 'amount', amountKobo: '100000', maxRedemptions: 1 });
    const a = await owner('First');
    const out = (await checkout(a, { promoCode: limited }).expect(200)).body;
    await payInvoice(out.invoice.reference);
    const b = await owner('Second');
    expect(code(await checkout(b, { promoCode: limited }).expect(422))).toBe('PROMO_USED_UP');

    const over = uniq('OVER');
    const overId = await promo({ code: over, kind: 'percent', percent: 10 });
    await db.query(
      `UPDATE promo_codes SET ends_at = now() - interval '1 day', starts_at = now() - interval '5 days' WHERE id = $1`,
      [overId],
    );
    expect(code(await checkout(b, { promoCode: over }).expect(422))).toBe('PROMO_ENDED');

    const otherPlan = uniq('OTHERPLAN');
    await promo({ code: otherPlan, kind: 'percent', percent: 10, planKeys: ['no-such-plan'] });
    expect(code(await checkout(b, { promoCode: otherPlan }).expect(422))).toBe(
      'PROMO_NOT_FOR_PLAN',
    );

    const oldOnly = uniq('LOYAL');
    await promo({ code: oldOnly, kind: 'percent', percent: 10, audience: 'existing' });
    expect(code(await checkout(b, { promoCode: oldOnly }).expect(422))).toBe('PROMO_EXISTING_ONLY');
    expect(code(await checkout(b, { promoCode: 'NOSUCHCODE' }).expect(422))).toBe('PROMO_INVALID');
  });

  it("credits a partner's code to that partner, and works on a bank transfer staff record", async () => {
    const partner = (
      await P.http
        .post('/partner/auth/apply')
        .send({
          locationState: 'Kano',
          locationLga: 'Fagge',
          name: 'Promo Partner',
          email: `promo.partner.${P.stamp}@partner.test`,
          password: PASSWORD,
          category: 'referral',
        })
        .expect(201)
    ).body;
    const pid =
      partner.partner?.id ?? (await P.get(partner.accessToken, '/partner/me')).body.partner.id;
    const ref = (await db.query(`SELECT referral_code FROM platform_agents WHERE id = $1`, [pid]))
      .rows[0].referral_code as string;
    await db.query(`UPDATE platform_agents SET status = 'active' WHERE id = $1`, [pid]);
    const c = uniq('PARTNER');
    await promo({ code: c, kind: 'percent', percent: 15, partnerId: pid });
    const o = await owner('Referred');
    await P.post(su, `/admin/companies/${o.id}/subscription/offline-payment`, {
      planKey: PLAN,
      period: 'monthly',
      bankReference: `TRF-${P.stamp}-promo`,
      promoCode: c,
    }).expect(201);
    const t = (await db.query(`SELECT referral_code FROM tenants WHERE id = $1`, [o.id])).rows[0];
    expect(t.referral_code).toBe(ref);
    const inv = (
      await db.query(
        `SELECT promo_code, discount_amount, total FROM billing_invoices WHERE tenant_id = $1`,
        [o.id],
      )
    ).rows[0];
    expect(inv.promo_code).toBe(c);
    expect(BigInt(inv.discount_amount)).toBeGreaterThan(0n);
    // a code and a typed amount together is refused
    expect(
      code(
        await P.post(su, `/admin/companies/${o.id}/subscription/offline-payment`, {
          planKey: PLAN,
          period: 'monthly',
          bankReference: `TRF-${P.stamp}-both`,
          promoCode: c,
          amountKobo: '100',
        }).expect(422),
      ),
    ).toBe('PROMO_WITH_AMOUNT');
  });

  it('is managed only by staff who may manage plans', async () => {
    const support = (await P.staff('support', 'Support Staff')).token;
    await P.post(support, '/admin/promotions', {
      code: uniq('NOPE'),
      name: 'Not allowed',
      kind: 'percent',
      percent: 5,
    }).expect(403);
    // an offer that makes no sense is refused
    expect(
      code(
        await P.post(su, '/admin/promotions', {
          code: uniq('EMPTY'),
          name: 'Empty',
          kind: 'percent',
        }).expect(422),
      ),
    ).toBe('VALIDATION_FAILED');
  });
});

describe('free time for many businesses', () => {
  it('gives months to the ticked businesses, and to everyone after a confirmation of how many', async () => {
    const a = await owner('BulkA');
    const b = await owner('BulkB');
    const before = new Date((await sub(a)).trialEndsAt).getTime();
    const r = (
      await P.post(su, '/admin/companies-bulk/free-time', {
        ids: [a.id, b.id],
        months: 1,
        reason: 'Sorry for the outage',
      }).expect(200)
    ).body;
    expect(r).toEqual({ given: 2, failed: [] });
    const after = new Date((await sub(a)).currentPeriodEnd ?? (await sub(a)).periodEnd).getTime();
    expect((after - before) / DAY).toBeGreaterThanOrEqual(28);
    expect(P.mail.last('notification', a.email)!.subject).toMatch(/Free time added/);

    const { count } = (
      await P.get(su, '/admin/companies/free-time-all/preview?audience=trialing').expect(200)
    ).body;
    expect(count).toBeGreaterThan(0);
    // a count that does not match what is there now is refused, so nothing surprising happens
    expect(
      code(
        await P.post(su, '/admin/companies/free-time-all', {
          audience: 'trialing',
          days: 2,
          reason: 'Downtime on Monday',
          confirmCount: count + 1000,
        }).expect(409),
      ),
    ).toBe('COUNT_CHANGED');
    const support = (await P.staff('support', 'Support Bulk')).token;
    await P.post(support, '/admin/companies-bulk/free-time', {
      ids: [a.id],
      days: 1,
      reason: 'Not allowed',
    }).expect(403);
  });
});
