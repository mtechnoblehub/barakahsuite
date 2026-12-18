import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootPlatform, PASSWORD, type Platform } from './platform-helpers.js';

let P: Platform;

describe('the language saved on an account', () => {
  beforeAll(async () => {
    P = await bootPlatform();
  });
  afterAll(async () => {
    await P.close();
  });

  it('can be English, Hausa or Arabic, and nothing else', async () => {
    const biz = await P.business(`Locale Stores ${P.stamp}`, { confirm: true });
    const token = (
      await P.http.post('/auth/login').send({ email: biz.email, password: PASSWORD }).expect(200)
    ).body.accessToken as string;
    const save = (locale: string) =>
      P.http.patch('/me').set('authorization', `Bearer ${token}`).send({ locale });
    for (const locale of ['ar', 'ha', 'en', 'ar']) {
      await save(locale).expect(204);
      expect((await P.get(token, '/me').expect(200)).body.locale).toBe(locale);
    }
    await save('fr').expect(422);
  });
});
