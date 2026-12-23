import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootPlatform, type Platform } from './platform-helpers.js';

let P: Platform;
let su: string;
const STAFF_SET = '123456789aaa';
beforeAll(async () => {
  P = await bootPlatform();
  su = (await P.staff('super_admin')).token;
});
afterAll(async () => {
  await P.close();
});

describe('a business onboarded by staff', () => {
  it('gets its login and password by e-mail, can sign in at once, and must set its own password', async () => {
    const email = `onboarded.${P.stamp}@biz.test`;
    await P.post(su, '/admin/companies', {
      state: 'Lagos',
      lga: 'Ikeja',
      businessName: 'Onboarded Traders',
      ownerName: 'Musa Bala',
      email,
      phone: '+234 803 000 0000',
      password: STAFF_SET,
    }).expect(201);

    // one welcome e-mail with the login and the password, and no separate confirmation link
    expect(P.mail.last('verify_email', email)).toBeUndefined();
    const welcome = P.mail.last('notification', email)!;
    expect(welcome.subject).toMatch(/account for Onboarded Traders is ready/);
    expect(welcome.text).toContain(`Login (your e-mail address): ${email}`);
    expect(welcome.text).toContain(`Password: ${STAFF_SET}`);
    expect(welcome.text).toMatch(/change this password immediately/);

    // signs in straight away, and is told to change the password
    const login = await P.http.post('/auth/login').send({ email, password: STAFF_SET }).expect(200);
    const auth = { authorization: `Bearer ${login.body.accessToken}` };
    expect((await P.http.get('/me').set(auth).expect(200)).body.credentialsChangeRequired).toBe(
      true,
    );

    await P.http
      .post('/me/password')
      .set(auth)
      .send({ currentPassword: STAFF_SET, newPassword: 'Harmattan-wind-2027' })
      .expect(200);
    expect((await P.http.get('/me').set(auth).expect(200)).body.credentialsChangeRequired).toBe(
      false,
    );
    await P.http.post('/auth/login').send({ email, password: STAFF_SET }).expect(401);
  });

  it('is not asked to change a password it chose itself at sign-up', async () => {
    const b = await P.business(`Self ${P.stamp}`, { confirm: true });
    const login = await P.http
      .post('/auth/login')
      .send({ email: b.email, password: 'Harmattan-wind-2026' })
      .expect(200);
    const me = (
      await P.http
        .get('/me')
        .set({ authorization: `Bearer ${login.body.accessToken}` })
        .expect(200)
    ).body;
    expect(me.credentialsChangeRequired).toBe(false);
  });
});
