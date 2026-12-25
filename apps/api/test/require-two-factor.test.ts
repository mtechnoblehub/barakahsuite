import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { base32Decode, totp } from '../src/auth/totp.js';
import { migratorPool } from './helpers.js';
import { bootPlatform, PASSWORD, type Platform } from './platform-helpers.js';

// SEC-09: a business can require two-step sign-in for every member.
let P: Platform;
const admin = migratorPool();
beforeAll(async () => {
  P = await bootPlatform();
});
afterAll(async () => {
  await P.close();
  await admin.end();
});

const code = (secret: string) => totp(base32Decode(secret), Math.floor(Date.now() / 1000));
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const login = async (email: string) =>
  (await P.http.post('/auth/login').send({ email, password: PASSWORD }).expect(200)).body
    .accessToken as string;
async function enrol(token: string) {
  const setup = await P.http.post('/me/2fa/enable').set(auth(token)).expect(200);
  await P.http
    .post('/me/2fa/confirm')
    .set(auth(token))
    .send({ code: code(setup.body.secret as string) })
    .expect(200);
}

describe('requiring two-step sign-in for the whole company [SEC-09]', () => {
  it('the owner must use it before requiring it, so nobody is locked out', async () => {
    const biz = await P.business(`Lockout Safe ${Date.now()}`, { confirm: true });
    const owner = await login(biz.email);
    const r = await P.http
      .patch('/org/settings')
      .set(auth(owner))
      .send({ requireTwoFactor: true })
      .expect(409);
    expect(r.body.code).toBe('TWO_FACTOR_NOT_SET_UP');
  });

  it('a member without it reaches nothing but setting it up, then carries on', async () => {
    const biz = await P.business(`Strict Co ${Date.now()}`, { confirm: true });
    const owner = await login(biz.email);
    await enrol(owner);
    await P.http
      .patch('/org/settings')
      .set(auth(owner))
      .send({ requireTwoFactor: true })
      .expect(204);
    expect((await P.http.get('/org/settings').set(auth(owner)).expect(200)).body).toMatchObject({
      requireTwoFactor: true,
    });

    // a colleague joins without two-step sign-in
    const roles = await P.http.get('/org/roles').set(auth(owner)).expect(200);
    const roleId = roles.body.roles.find((x: { key: string }) => x.key === 'accountant').id;
    const email = `colleague.${Date.now()}@dir.test`;
    await P.http.post('/org/invitations').set(auth(owner)).send({ email, roleId }).expect(201);
    await P.http
      .post('/org/invitations/accept')
      .send({
        token: P.mail.last('invitation', email)!.token,
        name: 'Ade Colleague',
        password: PASSWORD,
      })
      .expect(201);
    const colleague = await login(email);

    const blocked = await P.http.get('/support/tickets').set(auth(colleague)).expect(403);
    expect(blocked.body.code).toBe('TWO_FACTOR_REQUIRED');
    const access = await P.http.get('/me/access').set(auth(colleague)).expect(200);
    expect(access.body.twoFactorRequired).toBe(true);

    await enrol(colleague);
    await P.http.get('/support/tickets').set(auth(colleague)).expect(200);
    const after = await P.http.get('/me/access').set(auth(colleague)).expect(200);
    expect(after.body.twoFactorRequired).toBe(false);
  });
});

describe('owners and admins must use two-step sign-in, after 14 days to set it up', () => {
  const dueNow = (tenantId: string) =>
    admin.query(
      `UPDATE tenant_users SET two_factor_due_at = now() - interval '1 minute' WHERE tenant_id = $1`,
      [tenantId],
    );

  it('reminds an owner until the due date, then asks for it before anything else', async () => {
    const biz = await P.business(`Owner Due ${Date.now()}`, { confirm: true });
    const owner = await login(biz.email);
    const early = (await P.http.get('/me/access').set(auth(owner)).expect(200)).body;
    expect(early.twoFactorRequired).toBe(false);
    const days = (Date.parse(early.twoFactorDueAt) - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(13.9);
    expect(days).toBeLessThanOrEqual(14);
    await P.http.get('/support/tickets').set(auth(owner)).expect(200);

    await dueNow(biz.id);
    const blocked = await P.http.get('/support/tickets').set(auth(owner)).expect(403);
    expect(blocked.body.code).toBe('TWO_FACTOR_REQUIRED');
    expect(blocked.body.detail).toMatch(/Owners and admins/);
    const access = (await P.http.get('/me/access').set(auth(owner)).expect(200)).body;
    expect(access).toMatchObject({ twoFactorRequired: true, twoFactorReason: 'role' });

    await enrol(owner);
    await P.http.get('/support/tickets').set(auth(owner)).expect(200);
    expect((await P.http.get('/me/access').set(auth(owner)).expect(200)).body).toMatchObject({
      twoFactorRequired: false,
      twoFactorDueAt: null,
    });
  });

  it('leaves other roles alone, and gives a member made an admin their own 14 days', async () => {
    const biz = await P.business(`Team Due ${Date.now()}`, { confirm: true });
    const owner = await login(biz.email);
    await enrol(owner);
    const roles = (await P.http.get('/org/roles').set(auth(owner)).expect(200)).body
      .roles as Array<{
      id: string;
      key: string;
    }>;
    const email = `teammate.${Date.now()}@dir.test`;
    await P.http
      .post('/org/invitations')
      .set(auth(owner))
      .send({ email, roleId: roles.find((r) => r.key === 'accountant')!.id })
      .expect(201);
    await P.http
      .post('/org/invitations/accept')
      .send({
        token: P.mail.last('invitation', email)!.token,
        name: 'Ada Teammate',
        password: PASSWORD,
      })
      .expect(201);
    const mate = await login(email);
    await dueNow(biz.id);
    // an accountant past the date is not asked
    await P.http.get('/support/tickets').set(auth(mate)).expect(200);

    // made an admin: 14 days from now, not blocked straight away
    const members = (await P.http.get('/org/users').set(auth(owner)).expect(200)).body;
    const list = (members.users ?? members.members ?? members) as Array<{
      id: string;
      email: string;
    }>;
    const m = list.find((x) => x.email === email)!;
    await P.http
      .patch(`/org/users/${m.id}`)
      .set(auth(owner))
      .send({ roleId: roles.find((r) => r.key === 'admin')!.id })
      .expect(200);
    const access = (await P.http.get('/me/access').set(auth(mate)).expect(200)).body;
    expect(access.twoFactorRequired).toBe(false);
    expect(access.twoFactorDueAt).not.toBeNull();
  });
});
