import webpush from 'web-push';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { lagosNow } from '../src/nudges/nudges.service.js';
import { PushService } from '../src/nudges/push.service.js';
import { migratorPool } from './helpers.js';
import { bootPlatform, PASSWORD, type Platform } from './platform-helpers.js';

const keys = webpush.generateVAPIDKeys();
const pushed: Array<{ endpoint: string; payload: { title: string; body: string; url: string } }> =
  [];
const realSend = PushService.send;
let P: Platform;
let su: { token: string };
const db = migratorPool();
beforeAll(async () => {
  // nothing leaves the machine: a device whose address ends in /gone has been dropped by its browser
  PushService.send = (async (sub: { endpoint: string }, payload: string) => {
    if (sub.endpoint.endsWith('/gone')) throw Object.assign(new Error('gone'), { statusCode: 410 });
    pushed.push({ endpoint: sub.endpoint, payload: JSON.parse(payload) });
    return { statusCode: 201, body: '', headers: {} };
  }) as unknown as typeof PushService.send;
  P = await bootPlatform({ VAPID_PUBLIC_KEY: keys.publicKey, VAPID_PRIVATE_KEY: keys.privateKey });
  su = await P.staff('super_admin');
  await P.http
    .patch('/admin/nudges/settings')
    .set({ Authorization: `Bearer ${su.token}` })
    .send({ paused: false, dailyLimit: 1 })
    .expect(204);
});
afterAll(async () => {
  PushService.send = realSend;
  await P.close();
  await db.end();
});

const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const device = (n: string) => ({
  endpoint: `https://push.example.test/${P.stamp}/${n}`,
  keys: { p256dh: 'B'.repeat(87), auth: 'a'.repeat(22) },
});

/** A business a few days old with no sales, and its owner signed in. */
async function quietBusiness(name: string) {
  const b = await P.business(`${name} ${P.stamp}`, { confirm: true });
  await db.query(`UPDATE tenants SET created_at = now() - interval '10 days' WHERE id = $1`, [
    b.id,
  ]);
  const token = (
    await P.http.post('/auth/login').send({ email: b.email, password: PASSWORD }).expect(200)
  ).body.accessToken as string;
  return { ...b, token };
}
const sendNow = async (key: string) =>
  (await P.post(su.token, `/admin/nudges/${key}/send-now`).expect(200)).body.sent as number;
const nudgesFor = async (token: string) =>
  (
    (await P.get(token, '/notifications').expect(200)).body.data as Array<{
      title: string;
      body: string;
      link: string;
    }>
  ).filter((n) => n.link?.startsWith('/'));

describe('nudges', () => {
  it('works out the hour and the date in Lagos', () => {
    expect(lagosNow(new Date('2026-12-23T23:30:00Z'))).toEqual({ hour: 0, day: '2026-12-24' });
    expect(lagosNow(new Date('2026-12-23T08:00:00Z'))).toEqual({ hour: 9, day: '2026-12-23' });
  });

  it('pushes a quiet business’s owner on their devices and in the bell, then waits for the frequency', async () => {
    const b = await quietBusiness('Quiet Stores');
    await P.http.post('/me/push-devices').set(auth(b.token)).send(device('phone')).expect(204);
    await P.http.post('/me/push-devices').set(auth(b.token)).send(device('gone')).expect(204);
    expect((await P.get(b.token, '/me/nudges').expect(200)).body).toMatchObject({
      publicKey: keys.publicKey,
      nudgesOn: true,
      devices: 2,
    });

    expect(await sendNow('no_sales')).toBeGreaterThanOrEqual(1);
    const mine = pushed.filter((p) => p.endpoint.includes(`${P.stamp}/phone`));
    expect(mine).toHaveLength(1);
    expect(mine[0]!.payload.body).toContain(`Quiet Stores ${P.stamp}`);
    expect(mine[0]!.payload.url).toBe('/accounting/quick-sale');
    expect((await nudgesFor(b.token)).map((n) => n.link)).toContain('/accounting/quick-sale');
    // the device the browser dropped is forgotten
    expect((await P.get(b.token, '/me/nudges').expect(200)).body.devices).toBe(1);

    // not again within the rule's frequency
    await sendNow('no_sales');
    expect(pushed.filter((p) => p.endpoint.includes(`${P.stamp}/phone`))).toHaveLength(1);
  });

  it('keeps to the daily limit across nudges, and skips anyone who turned them off', async () => {
    const a = await quietBusiness('Busy Day');
    const off = await quietBusiness('Muted');
    await P.http.put('/me/nudges').set(auth(off.token)).send({ on: false }).expect(204);
    for (const x of [a, off])
      await db.query(
        `INSERT INTO amanah_index_snapshots (tenant_id, snapshot_date, readiness_band, eligible_to_apply)
         VALUES ($1, current_date, 'finance_ready', true)`,
        [x.id],
      );
    await sendNow('no_sales');
    expect(await nudgesFor(a.token)).toHaveLength(1);
    expect(await nudgesFor(off.token)).toHaveLength(0);

    await sendNow('financing_ready'); // a.owner already had today's one
    expect(await nudgesFor(a.token)).toHaveLength(1);
    await P.http
      .patch('/admin/nudges/settings')
      .set(auth(su.token))
      .send({ dailyLimit: 2 })
      .expect(204);
    await sendNow('financing_ready');
    const titles = (await nudgesFor(a.token)).map((n) => n.title);
    expect(titles).toContain('Your business can apply for financing');
    expect(await nudgesFor(off.token)).toHaveLength(0);
    await P.http
      .patch('/admin/nudges/settings')
      .set(auth(su.token))
      .send({ dailyLimit: 1 })
      .expect(204);
  });

  it('lets staff change a nudge’s words, link, trigger, frequency and hour, within limits', async () => {
    await P.http
      .patch('/admin/nudges/no_payments')
      .set(auth(su.token))
      .send({ link: 'https://evil.example' })
      .expect(422);
    await P.http
      .patch('/admin/nudges/no_payments')
      .set(auth(su.token))
      .send({ sendHour: 24 })
      .expect(422);
    await P.http
      .patch('/admin/nudges/nope')
      .set(auth(su.token))
      .send({ enabled: false })
      .expect(404);
    await P.http
      .patch('/admin/nudges/no_payments')
      .set(auth(su.token))
      .send({ title: 'Money moving?', quietDays: 5, repeatDays: 6, sendHour: 15, link: '/banking' })
      .expect(204);
    const o = (await P.get(su.token, '/admin/nudges').expect(200)).body;
    expect(o.pushEnabled).toBe(true);
    expect(o.rules.find((r: { key: string }) => r.key === 'no_payments')).toMatchObject({
      title: 'Money moving?',
      quietDays: 5,
      repeatDays: 6,
      sendHour: 15,
      link: '/banking',
    });
    expect(o.rules).toHaveLength(4);

    const finance = await P.staff('finance');
    await P.get(finance.token, '/admin/nudges').expect(403);
  });

  it('needs someone signed in to add a device', async () => {
    await P.http.post('/me/push-devices').send(device('x')).expect(401);
  });
});
