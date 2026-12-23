import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PartnerTierJobs } from '../src/partners/partner-tier.jobs.js';
import { migratorPool } from './helpers.js';
import { bootPlatform, PASSWORD, type Platform } from './platform-helpers.js';

let P: Platform;
const migrator = migratorPool();
beforeAll(async () => {
  P = await bootPlatform();
});
afterAll(async () => {
  await P.close();
  await migrator.end();
});

describe('a partner’s tier', () => {
  it('counts only businesses that have really paid, on the dashboard and in the tier alike', async () => {
    const applied = await P.http
      .post('/partner/auth/apply')
      .send({
        locationLga: 'Zaria',
        name: 'Hauwa Sani',
        email: `hauwa.${P.stamp}@partner.test`,
        password: PASSWORD,
        category: 'referral',
        locationState: 'Kaduna',
      })
      .expect(201);
    const partner = applied.body.accessToken as string;
    const code = (await P.get(partner, '/partner/dashboard').expect(200)).body.partner
      .referralCode as string;

    // a business the partner referred
    const email = `ref.${P.stamp}@biz.test`;
    const reg = await P.http
      .post('/auth/register')
      .send({
        state: 'Lagos',
        lga: 'Ikeja',
        businessName: 'Sani Fabrics',
        ownerName: 'Bala Sani',
        email,
        phone: '+234 803 000 0000',
        password: PASSWORD,
        referralCode: code,
      })
      .expect(201);
    const tenantId = reg.body.tenantId as string;

    // switched to active without any payment (by staff, or a demo plan): it does not count, so no "reached Bronze"
    await migrator.query(`UPDATE subscriptions SET status = 'active' WHERE tenant_id = $1`, [
      tenantId,
    ]);
    let dash = (await P.get(partner, '/partner/dashboard').expect(200)).body;
    expect(dash.stats.activeSubscribers).toBe(0);
    expect(dash.partner.tier).toBe('registered');

    // the business pays: now it counts, and the tier says so at once
    await P.http
      .post('/auth/verify-email')
      .send({ token: P.mail.last('verify_email', email)!.token })
      .expect(204);
    const login = await P.http.post('/auth/login').send({ email, password: PASSWORD }).expect(200);
    const out = (
      await P.http
        .post('/billing/checkout')
        .set({ authorization: `Bearer ${login.body.accessToken}` })
        .send({ planKey: 'growth-standard', period: 'monthly' })
        .expect(200)
    ).body;
    const paid = await P.http.post(`/dev/fake-gateway/${out.invoice.reference}/pay`).expect(201);
    expect(paid.body.outcome).toBe('applied');
    dash = (await P.get(partner, '/partner/dashboard').expect(200)).body;
    expect(dash.stats.activeSubscribers).toBe(1);
    expect(dash.partner.tier).toBe('bronze');

    // the business stops paying: the daily pass moves the tier back down without waiting for another payment
    await migrator.query(`UPDATE subscriptions SET status = 'expired' WHERE tenant_id = $1`, [
      tenantId,
    ]);
    await P.app.get(PartnerTierJobs).tick(true);
    const row = await migrator.query(`SELECT tier FROM platform_agents WHERE referral_code = $1`, [
      code,
    ]);
    expect(row.rows[0].tier).toBe('registered');
  });
});
