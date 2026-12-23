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

const login = (email: string, password: string) =>
  P.http.post('/auth/login').send({ email, password });
const bearer = (t: string) => ({ authorization: `Bearer ${t}` });

describe('a business user changing their password', () => {
  it('needs the current password, keeps this session and signs out the others', async () => {
    const b = await P.business('Password Co', { confirm: true });
    const here = (await login(b.email, PASSWORD).expect(200)).body.accessToken as string;
    const elsewhere = (await login(b.email, PASSWORD).expect(200)).body.accessToken as string;

    const wrong = await P.http
      .post('/me/password')
      .set(bearer(here))
      .send({ currentPassword: 'not-it-1234', newPassword: NEW })
      .expect(422);
    expect(wrong.body.code ?? wrong.body.error?.code).toBe('CURRENT_PASSWORD_WRONG');
    await P.http
      .post('/me/password')
      .set(bearer(here))
      .send({ currentPassword: PASSWORD, newPassword: 'short1' })
      .expect(422);
    await P.http
      .post('/me/password')
      .set(bearer(here))
      .send({ currentPassword: PASSWORD, newPassword: PASSWORD })
      .expect(422);

    const ok = await P.http
      .post('/me/password')
      .set(bearer(here))
      .send({ currentPassword: PASSWORD, newPassword: NEW })
      .expect(200);
    expect(ok.body.otherSessionsEnded).toBe(1);

    await P.http.get('/me').set(bearer(here)).expect(200);
    await P.http.get('/me').set(bearer(elsewhere)).expect(401);
    await login(b.email, PASSWORD).expect(401);
    await login(b.email, NEW).expect(200);
    expect(
      P.mail.sent.some((m) => m.to === b.email && /password was changed/.test(m.subject ?? '')),
    ).toBe(true);
  });
});

describe('a partner updating their profile and password', () => {
  it('saves their details, keeps the name once identity is approved, and changes the password', async () => {
    const email = `pw.${P.stamp}@partner.test`;
    const token = (
      await P.http
        .post('/partner/auth/apply')
        .send({
          locationState: 'Kano',
          locationLga: 'Fagge',
          name: 'Zainab Musa',
          email,
          password: PASSWORD,
          category: 'referral',
        })
        .expect(201)
    ).body.accessToken as string;

    const saved = await P.http
      .patch('/partner/me')
      .set(bearer(token))
      .send({
        name: 'Zainab A. Musa',
        phone: '+234 803 111 2222',
        locationCity: 'Kano',
        organizationName: 'ZM Ventures',
      })
      .expect(200);
    expect(saved.body.partner).toMatchObject({
      name: 'Zainab A. Musa',
      phone: '+234 803 111 2222',
    });

    await migrator.query(
      `UPDATE platform_agents SET kyc_status = 'approved' WHERE lower(email) = $1`,
      [email],
    );
    await P.http.patch('/partner/me').set(bearer(token)).send({ name: 'Someone Else' }).expect(422);
    await P.http
      .patch('/partner/me')
      .set(bearer(token))
      .send({ phone: '+234 803 999 0000' })
      .expect(200);

    await P.http
      .post('/partner/me/password')
      .set(bearer(token))
      .send({ currentPassword: 'wrong-pass-123', newPassword: NEW })
      .expect(422);
    await P.http
      .post('/partner/me/password')
      .set(bearer(token))
      .send({ currentPassword: PASSWORD, newPassword: NEW })
      .expect(200);
    await P.http.post('/partner/auth/login').send({ email, password: PASSWORD }).expect(401);
    await P.http.post('/partner/auth/login').send({ email, password: NEW }).expect(200);
  });
});
