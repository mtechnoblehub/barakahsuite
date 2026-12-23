import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { vendorMayUse } from '../src/access/vendor-only.js';
import { bootPlatform, PASSWORD, type Platform } from './platform-helpers.js';

let P: Platform;

describe('what a standalone vendor account may reach', () => {
  it('is the vendor portal and what it needs, nothing of the business app', () => {
    for (const ok of [
      '/vendor/me',
      '/vendor/products',
      '/me',
      '/me/access',
      '/org/profile',
      '/amanah/kyc',
      '/amanah/kyc/123',
      '/attachments/kyc/abc',
      '/support/tickets',
      '/notifications/unread-count',
      '/workflow/inbox',
    ])
      expect(vendorMayUse(ok), ok).toBe(true);
    for (const no of [
      '/accounting/invoices',
      '/inventory/items',
      '/hr/employees',
      '/amanah/score',
      '/attachments/invoice/abc',
      '/workflow/inbox/x',
      '/vendors',
      '/organisation',
      '/projects',
    ])
      expect(vendorMayUse(no), no).toBe(false);
  });
});

describe('a vendor account on the server', () => {
  beforeAll(async () => {
    P = await bootPlatform();
  });
  afterAll(async () => {
    await P.close();
  });

  it('is kept to the vendor portal until it upgrades to Barakah Suite', async () => {
    const email = `vendor.${P.stamp}@dir.test`;
    const reg = await P.http.post('/auth/register').send({
      state: 'Lagos',
      lga: 'Ikeja',
      businessName: `Kano Grains ${P.stamp}`,
      ownerName: 'Vendor One',
      email,
      phone: '+234 803 000 0001',
      password: PASSWORD,
      accountType: 'vendor',
    });
    expect(reg.status).toBe(201);
    await P.http
      .post('/auth/verify-email')
      .send({ token: P.mail.last('verify_email', email)!.token })
      .expect(204);
    const token = (await P.http.post('/auth/login').send({ email, password: PASSWORD }).expect(200))
      .body.accessToken as string;

    expect((await P.get(token, '/me/access').expect(200)).body.vendorOnly).toBe(true);
    await P.get(token, '/vendor/me').expect(200);
    await P.get(token, '/org/profile').expect(200);
    const refused = await P.get(token, '/accounting/invoices').expect(403);
    expect(refused.body.code).toBe('VENDOR_ONLY');
    expect((await P.get(token, '/accounting/contacts').expect(403)).body.code).toBe('VENDOR_ONLY');

    // upgrading opens the business app
    await P.post(token, '/vendor/upgrade-to-erp').expect(201);
    expect((await P.get(token, '/me/access').expect(200)).body.vendorOnly).toBe(false);
    await P.get(token, '/accounting/invoices').expect(200);
  });

  it('leaves an ordinary business untouched', async () => {
    const biz = await P.business(`Normal Shop ${P.stamp}`, { confirm: true });
    const token = (
      await P.http.post('/auth/login').send({ email: biz.email, password: PASSWORD }).expect(200)
    ).body.accessToken as string;
    expect((await P.get(token, '/me/access').expect(200)).body.vendorOnly).toBe(false);
    await P.get(token, '/accounting/invoices').expect(200);
  });
});
