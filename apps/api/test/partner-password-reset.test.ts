import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migratorPool } from './helpers.js';
import { bootPlatform, PASSWORD, type Platform } from './platform-helpers.js';

let P: Platform;
const migrator = migratorPool();
const NEW = 'Sahel-breeze-2027';
beforeAll(async () => {
  P = await bootPlatform();
});
afterAll(async () => {
  await P.close();
  await migrator.end();
});

const apply = async (tag: string) => {
  const email = `reset.${tag}.${P.stamp}@partner.test`;
  const token = (
    await P.http
      .post('/partner/auth/apply')
      .send({
        locationState: 'Kano',
        locationLga: 'Fagge',
        name: 'Fatima Bello',
        email,
        password: PASSWORD,
        category: 'referral',
      })
      .expect(201)
  ).body.accessToken as string;
  return { email, token };
};
const linkFor = (email: string) => P.mail.last('reset_password', email)?.token;

describe('a partner who forgot their password', () => {
  it('gets a link by e-mail, sets a new password once, and is signed out everywhere', async () => {
    const { email, token } = await apply('ok');
    const r = await P.http
      .post('/partner/auth/forgot-password')
      .send({ email: email.toUpperCase() })
      .expect(202);
    const link = linkFor(email)!;
    expect(link).toBeTruthy();
    expect(P.mail.sent.at(-1)!.text).toContain(`/reset-password?token=${link}`);

    await P.http
      .post('/partner/auth/reset-password')
      .send({ token: link, password: 'short1' })
      .expect(422);
    await P.http
      .post('/partner/auth/reset-password')
      .send({ token: link, password: NEW })
      .expect(204);
    await P.http
      .post('/partner/auth/reset-password')
      .send({ token: link, password: NEW })
      .expect(400);

    await P.http.post('/partner/auth/login').send({ email, password: PASSWORD }).expect(401);
    await P.http.post('/partner/auth/login').send({ email, password: NEW }).expect(200);
    // sessions from before the reset cannot be renewed
    const live = await migrator.query(
      `SELECT count(*)::int AS n FROM partner_sessions s JOIN platform_agents a ON a.id = s.partner_id
        WHERE lower(a.email) = $1 AND s.revoked_at IS NULL`,
      [email],
    );
    expect(live.rows[0].n).toBe(1); // only the sign-in just made
    expect(r.body.message).toBeTruthy();
    expect(token).toBeTruthy();
  });

  it('answers the same for an unknown address, and sends nothing', async () => {
    const before = P.mail.sent.length;
    const r = await P.http
      .post('/partner/auth/forgot-password')
      .send({ email: `nobody.${P.stamp}@x.test` })
      .expect(202);
    expect(r.body.message).toMatch(/If that address/);
    expect(P.mail.sent.length).toBe(before);
  });

  it('refuses an expired link, and a new request cancels the older link', async () => {
    const { email } = await apply('old');
    await P.http.post('/partner/auth/forgot-password').send({ email }).expect(202);
    const first = linkFor(email)!;
    await P.http.post('/partner/auth/forgot-password').send({ email }).expect(202);
    const second = linkFor(email)!;
    expect(second).not.toBe(first);
    await P.http
      .post('/partner/auth/reset-password')
      .send({ token: first, password: NEW })
      .expect(400);

    await migrator.query(
      `UPDATE partner_password_resets SET expires_at = now() - interval '1 minute'
        WHERE partner_id = (SELECT id FROM platform_agents WHERE lower(email) = $1)`,
      [email],
    );
    await P.http
      .post('/partner/auth/reset-password')
      .send({ token: second, password: NEW })
      .expect(400);
  });

  it('unlocks an account locked by wrong passwords', async () => {
    const { email } = await apply('lock');
    for (let i = 0; i < 5; i++)
      await P.http.post('/partner/auth/login').send({ email, password: 'wrong-pass-123' });
    await P.http.post('/partner/auth/login').send({ email, password: PASSWORD }).expect(423);
    await P.http.post('/partner/auth/forgot-password').send({ email }).expect(202);
    await P.http
      .post('/partner/auth/reset-password')
      .send({ token: linkFor(email), password: NEW })
      .expect(204);
    await P.http.post('/partner/auth/login').send({ email, password: NEW }).expect(200);
  });
});
