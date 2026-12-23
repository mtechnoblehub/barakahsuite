import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migratorPool } from './helpers.js';
import { bootPlatform, PASSWORD, type Platform } from './platform-helpers.js';

let P: Platform;
let su: { token: string };
const db = migratorPool();
beforeAll(async () => {
  P = await bootPlatform();
  su = await P.staff('super_admin');
});
afterAll(async () => {
  await P.close();
  await db.end();
});

const owner = (n: string) => ({
  businessName: `Placed ${P.stamp} ${n}`,
  ownerName: 'Owner One',
  email: `placed.${P.stamp}.${n}@biz.test`,
  phone: '+234 803 000 0000',
  password: PASSWORD,
});

describe('where a business is', () => {
  it('is asked for at sign-up: a State and one of its LGAs', async () => {
    const none = await P.http.post('/auth/register').send(owner('a')).expect(422);
    expect(JSON.stringify(none.body)).toContain('state');
    const wrong = await P.http
      .post('/auth/register')
      .send({ ...owner('b'), state: 'Kano', lga: 'Ikeja' })
      .expect(422);
    expect(JSON.stringify(wrong.body)).toContain('lga');
    const ok = await P.http
      .post('/auth/register')
      .send({ ...owner('c'), state: 'Kano', lga: 'Fagge' })
      .expect(201);
    const row = (await db.query(`SELECT state, lga FROM tenants WHERE id=$1`, [ok.body.tenantId]))
      .rows[0];
    expect(row).toEqual({ state: 'Kano', lga: 'Fagge' });
  });

  it('is asked of an existing business that has none, until someone gives it', async () => {
    const b = await P.business(`Placed ${P.stamp} old`, { confirm: true });
    await db.query(`UPDATE tenants SET state = NULL, lga = NULL WHERE id=$1`, [b.id]);
    const token = (
      await P.http.post('/auth/login').send({ email: b.email, password: PASSWORD }).expect(200)
    ).body.accessToken as string;
    const me = async () => (await P.get(token, '/me').expect(200)).body.tenant;
    expect((await me()).locationNeeded).toBe(true);
    await P.http
      .patch('/org/profile')
      .set({ Authorization: `Bearer ${token}` })
      .send({ state: 'Oyo', lga: 'Ibadan North' })
      .expect(204);
    expect((await me()).locationNeeded).toBe(false);
  });

  it('lets staff count businesses by State, then by the LGAs of one State', async () => {
    const count = async (q: string, place: string | null) =>
      (
        (await P.get(su.token, `/admin/companies/locations${q}`).expect(200)).body.places as Array<{
          place: string | null;
          businesses: number;
        }>
      ).find((p) => p.place === place)?.businesses ?? 0;
    const states = await count('', 'Yobe');
    const lgas = await count('?state=Yobe', 'Bade');
    await P.http
      .post('/auth/register')
      .send({ ...owner('y'), state: 'Yobe', lga: 'Bade' })
      .expect(201);
    expect(await count('', 'Yobe')).toBe(states + 1);
    expect(await count('?state=Yobe', 'Bade')).toBe(lgas + 1);
  });

  it('is required when staff add a company', async () => {
    const body = { ...owner('s'), password: 'Harmattan-wind-2026' };
    await P.post(su.token, '/admin/companies', body).expect(422);
    await P.post(su.token, '/admin/companies', { ...body, state: 'Lagos', lga: 'Epe' }).expect(201);
  });
});

describe('partner communities', () => {
  let n = 0;
  const apply = async (state: string, lga: string) => {
    const r = await P.http
      .post('/partner/auth/apply')
      .send({
        name: `Partner ${++n}`,
        email: `community.${P.stamp}.${n}@partner.test`,
        password: PASSWORD,
        category: 'referral',
        locationState: state,
        locationLga: lga,
      })
      .expect(201);
    return { token: r.body.accessToken as string, id: r.body.partner.id as string };
  };

  it('asks a partner for their State and LGA, and puts them in that LGA’s community', async () => {
    await P.http
      .post('/partner/auth/apply')
      .send({
        name: 'No Place',
        email: `noplace.${P.stamp}@partner.test`,
        password: PASSWORD,
        category: 'referral',
      })
      .expect(422);
    const a = await apply('Gombe', 'Akko');
    const b = await apply('Gombe', 'Akko');
    const c = await apply('Gombe', 'Billiri');
    const mine = (await P.get(a.token, '/partner/community').expect(200)).body;
    expect(mine.community).toMatchObject({ state: 'Gombe', lga: 'Akko', name: 'Akko, Gombe' });
    expect(mine.community.partners).toBe(2);
    expect(mine.members.map((m: { id: string }) => m.id).sort()).toEqual([a.id, b.id].sort());
    expect(mine.members.find((m: { isYou: boolean }) => m.isYou).id).toBe(a.id);
    // partners see each other's results, never contact details
    expect(JSON.stringify(mine.members)).not.toContain('@partner.test');

    // moving to another LGA moves them to its community
    await P.http
      .patch('/partner/me')
      .set({ Authorization: `Bearer ${b.token}` })
      .send({ locationState: 'Gombe', locationLga: 'Billiri' })
      .expect(200);
    const moved = (await P.get(b.token, '/partner/community').expect(200)).body;
    expect(moved.members.map((m: { id: string }) => m.id).sort()).toEqual([b.id, c.id].sort());
    await P.http
      .patch('/partner/me')
      .set({ Authorization: `Bearer ${b.token}` })
      .send({ locationState: 'Gombe', locationLga: 'Fagge' })
      .expect(422);
  });

  it('ranks communities by the paying businesses their partners brought in, then what they referred', async () => {
    const x = await apply('Taraba', 'Bali');
    const y = await apply('Taraba', 'Donga');
    const code = async (id: string) =>
      (await db.query(`SELECT referral_code FROM platform_agents WHERE id=$1`, [id])).rows[0]
        .referral_code as string;
    // two businesses for Donga, one for Bali
    for (const [who, i] of [
      [y.id, 1],
      [y.id, 2],
      [x.id, 3],
    ] as const) {
      const biz = await P.business(`Ranked ${P.stamp} ${i}`);
      await db.query(`UPDATE tenants SET referral_code=$2 WHERE id=$1`, [biz.id, await code(who)]);
    }
    const board = (await P.get(su.token, '/admin/partner-hub/communities?state=Taraba').expect(200))
      .body.communities as Array<{ lga: string; rank: number; referredBusinesses: number }>;
    const donga = board.find((c) => c.lga === 'Donga')!;
    const bali = board.find((c) => c.lga === 'Bali')!;
    expect(donga.referredBusinesses).toBe(2);
    expect(donga.rank).toBeLessThan(bali.rank);
  });

  it('lets staff name a community, choose its lead from its partners, and message a State or an LGA', async () => {
    const a = await apply('Ekiti', 'Efon');
    const b = await apply('Ekiti', 'Emure');
    const id = (await P.get(a.token, '/partner/community').expect(200)).body.community.id as string;
    await P.http
      .patch(`/admin/partner-hub/communities/${id}`)
      .set({ Authorization: `Bearer ${su.token}` })
      .send({ leadPartnerId: b.id })
      .expect(422);
    await P.http
      .patch(`/admin/partner-hub/communities/${id}`)
      .set({ Authorization: `Bearer ${su.token}` })
      .send({ name: 'Efon Growth Circle', leadPartnerId: a.id })
      .expect(200);
    const detail = (await P.get(su.token, `/admin/partner-hub/communities/${id}`).expect(200)).body;
    expect(detail.community).toMatchObject({ name: 'Efon Growth Circle', lead: { id: a.id } });

    const sent = await P.post(su.token, '/admin/partner-hub/communities/messages', {
      state: 'Ekiti',
      lga: 'Efon',
      title: 'Efon meetup',
      body: 'See you on Friday.',
    }).expect(201);
    expect(sent.body.reached).toBe(1);
    await P.post(su.token, '/admin/partner-hub/communities/messages', {
      state: 'Ekiti',
      title: 'Ekiti update',
      body: 'For every partner in the State.',
    }).expect(201);
    const titles = async (t: string) =>
      (
        (await P.get(t, '/partner/support').expect(200)).body.alerts as Array<{ title: string }>
      ).map((x) => x.title);
    expect(await titles(a.token)).toEqual(expect.arrayContaining(['Efon meetup', 'Ekiti update']));
    expect(await titles(b.token)).toContain('Ekiti update');
    expect(await titles(b.token)).not.toContain('Efon meetup');
    expect(
      (await P.get(su.token, `/admin/partner-hub/communities/${id}`).expect(200)).body.messages.map(
        (m: { title: string }) => m.title,
      ),
    ).toEqual(expect.arrayContaining(['Efon meetup', 'Ekiti update']));

    // nobody to send to
    await P.post(su.token, '/admin/partner-hub/communities/messages', {
      state: 'Zamfara',
      lga: 'Anka',
      title: 'Hello',
      body: 'Anyone there?',
    }).expect(422);
  });
});
