import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootPlatform, PASSWORD, type Platform } from './platform-helpers.js';

let P: Platform;
let staff: string;
let partner: string;
let business: { authorization: string };

beforeAll(async () => {
  P = await bootPlatform();
  staff = (await P.staff('super_admin')).token;
  partner = (
    await P.http
      .post('/partner/auth/apply')
      .send({
        locationState: 'Kano',
        locationLga: 'Fagge',
        name: 'Ibrahim Lawal',
        email: `pin.${P.stamp}@partner.test`,
        password: PASSWORD,
        category: 'referral',
      })
      .expect(201)
  ).body.accessToken;
  const b = await P.business('Pinned Co', { confirm: true });
  const l = await P.http
    .post('/auth/login')
    .send({ email: b.email, password: PASSWORD })
    .expect(200);
  business = { authorization: `Bearer ${l.body.accessToken}` };
});
afterAll(async () => {
  await P.close();
});

const forBusiness = async () =>
  (await P.http.get('/announcements/pinned').set(business).expect(200)).body.announcements;
const forPartner = async () =>
  (await P.get(partner, '/partner/announcements/pinned').expect(200)).body.announcements;

describe('pinned announcements', () => {
  it('stay at the top for their audience until staff end them', async () => {
    const promo = (
      await P.post(staff, '/admin/pinned-announcements', {
        audience: 'partners',
        style: 'news',
        title: 'Ramadan Barakah',
        body: 'Bring in new businesses for the Ramadan promo and earn up to ₦500,000.',
        link: { url: '/referrals', label: 'Share your link' },
      }).expect(201)
    ).body.announcements[0];
    await P.post(staff, '/admin/pinned-announcements', {
      audience: 'everyone',
      style: 'update',
      title: 'New version',
      body: 'Refresh the page to load the latest version.',
    }).expect(201);

    expect((await forPartner()).map((a: { title: string }) => a.title)).toEqual([
      'New version',
      'Ramadan Barakah',
    ]);
    expect((await forPartner())[1]).toMatchObject({
      linkUrl: '/referrals',
      linkLabel: 'Share your link',
    });
    // the partners' promotion is not shown to businesses
    expect((await forBusiness()).map((a: { title: string }) => a.title)).toEqual(['New version']);

    await P.post(staff, `/admin/pinned-announcements/${promo.id}/end`).expect(200);
    expect((await forPartner()).map((a: { title: string }) => a.title)).toEqual(['New version']);
    await P.post(staff, `/admin/pinned-announcements/${promo.id}/end`).expect(404);

    const list = (await P.get(staff, '/admin/pinned-announcements').expect(200)).body.announcements;
    expect(list.find((a: { id: string }) => a.id === promo.id)).toMatchObject({ live: false });
  });

  it('refuses a link that is not https or a page of the app', async () => {
    await P.post(staff, '/admin/pinned-announcements', {
      audience: 'businesses',
      title: 'Bad link',
      body: 'Body text',
      link: { url: 'javascript:alert(1)', label: 'Click' },
    }).expect(422);
  });

  it('is kept from staff without the broadcast permission', async () => {
    const kyc = (await P.staff('kyc_reviewer', 'KYC Reviewer')).token;
    await P.post(kyc, '/admin/pinned-announcements', {
      audience: 'businesses',
      title: 'Nope',
      body: 'Not allowed',
    }).expect(403);
  });
});
