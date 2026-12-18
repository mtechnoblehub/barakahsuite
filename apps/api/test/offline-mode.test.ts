import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootPlatform, PASSWORD, type Platform } from './platform-helpers.js';

let P: Platform;

async function login(email: string): Promise<string> {
  const res = await P.http.post('/auth/login').send({ email, password: PASSWORD }).expect(200);
  return res.body.accessToken as string;
}

describe('offline mode', () => {
  beforeAll(async () => {
    P = await bootPlatform();
  });
  afterAll(async () => {
    await P.close();
  });

  it('is turned on by the owner for chosen roles, and shows in each person’s access', async () => {
    const biz = await P.business(`Corner Shop ${P.stamp}`, { confirm: true });
    const owner = await login(biz.email);
    const roles = (await P.get(owner, '/org/roles').expect(200)).body.roles as Array<{
      id: string;
      key: string;
    }>;
    const ownerRole = roles.find((r) => r.key === 'owner')!;
    const other = roles.find((r) => r.key !== 'owner')!;

    // a second person, in a role that is not the owner
    const email = `cashier.${P.stamp}@dir.test`;
    await P.post(owner, '/org/invitations', { email, roleId: other.id }).expect(201);
    await P.http
      .post('/org/invitations/accept')
      .send({ token: P.mail.last('invitation', email)!.token, name: 'Cashier', password: PASSWORD })
      .expect(201);
    const cashier = await login(email);

    expect((await P.get(owner, '/org/offline-mode').expect(200)).body).toEqual({
      enabled: false,
      roleIds: [],
    });
    expect((await P.get(owner, '/me/access').expect(200)).body.offlineMode).toBe(false);

    // on needs at least one role
    await P.http
      .put('/org/offline-mode')
      .set({ Authorization: `Bearer ${owner}` })
      .send({ enabled: true, roleIds: [] })
      .expect(422);
    await P.http
      .put('/org/offline-mode')
      .set({ Authorization: `Bearer ${owner}` })
      .send({ enabled: true, roleIds: [other.id] })
      .expect(204);

    expect((await P.get(cashier, '/me/access').expect(200)).body.offlineMode).toBe(true);
    expect((await P.get(owner, '/me/access').expect(200)).body.offlineMode).toBe(false);

    // only the owner changes it
    await P.http
      .put('/org/offline-mode')
      .set({ Authorization: `Bearer ${cashier}` })
      .send({ enabled: false, roleIds: [] })
      .expect(403);

    await P.http
      .put('/org/offline-mode')
      .set({ Authorization: `Bearer ${owner}` })
      .send({ enabled: true, roleIds: [ownerRole.id] })
      .expect(204);
    expect((await P.get(cashier, '/me/access').expect(200)).body.offlineMode).toBe(false);
    expect((await P.get(owner, '/me/access').expect(200)).body.offlineMode).toBe(true);

    await P.http
      .put('/org/offline-mode')
      .set({ Authorization: `Bearer ${owner}` })
      .send({ enabled: false, roleIds: [ownerRole.id] })
      .expect(204);
    expect((await P.get(owner, '/me/access').expect(200)).body.offlineMode).toBe(false);
  });

  it('records a contact sent twice with the same key only once', async () => {
    const biz = await P.business(`Market Stall ${P.stamp}`, { confirm: true });
    const owner = await login(biz.email);
    const send = () =>
      P.http
        .post('/accounting/contacts')
        .set({ Authorization: `Bearer ${owner}`, 'Idempotency-Key': `web-offline-${P.stamp}-c1` })
        .send({ name: 'Mama Nkechi Provisions', isCustomer: true });
    const first = await send().expect(201);
    const again = await send().expect(201);
    expect(again.body.id).toBe(first.body.id);
    const list = (await P.get(owner, '/accounting/contacts?search=Mama%20Nkechi').expect(200)).body;
    const rows = (list.contacts ?? list.items ?? []) as Array<{ name: string }>;
    expect(rows.filter((c) => c.name === 'Mama Nkechi Provisions')).toHaveLength(1);
  });
});
