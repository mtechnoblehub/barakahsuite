import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootPlatform, PASSWORD, type Platform } from './platform-helpers.js';

let P: Platform;
let su: { token: string };
beforeAll(async () => {
  P = await bootPlatform();
  su = await P.staff('super_admin');
});
afterAll(async () => {
  await P.close();
});

const day = (offset: number) =>
  new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

describe('an Amanah score set by a super admin', () => {
  it('stands in for the calculated score at once, unlocks applying, and can be removed', async () => {
    const b = await P.business(`Scored ${P.stamp}`, { confirm: true });
    const owner = (
      await P.http.post('/auth/login').send({ email: b.email, password: PASSWORD }).expect(200)
    ).body.accessToken as string;
    const summary = async () => (await P.get(owner, '/amanah/summary').expect(200)).body;

    const before = await summary();
    expect(before.score.eligibleToApply).toBe(false);
    expect(before.complianceState.scoreOverrideUntil).toBeNull();

    const until = day(30);
    const set = await P.put(su.token, `/admin/funding/amanah/${b.id}/override`, {
      score: 82,
      until,
      reason: 'Verified bank statements outside the platform',
    }).expect(200);
    expect(set.body.override).toMatchObject({ score: 82, until, inForce: true });
    expect(set.body.effectiveScore).toBe(82);

    const after = await summary();
    expect(after.score.effectiveScore).toBe(82);
    expect(after.score.calculatedScore).toBe(before.score.effectiveScore);
    expect(after.complianceState.scoreOverrideUntil).toBe(until);
    // the score, streak and history locks are gone; a missing mandatory KYC check still locks
    expect(after.score.lockReasons.join(' ')).not.toMatch(/at least|consecutive|days of genuine/);

    const audit = await P.pool.query(
      `SELECT summary FROM platform_audit WHERE action = 'amanah.score_set' AND entity_id = $1`,
      [b.id],
    );
    expect(audit.rows[0].summary).toContain('Verified bank statements');

    await P.post(su.token, `/admin/funding/amanah/${b.id}/override/remove`, {
      reason: 'Back to the calculated score',
    }).expect(200);
    const back = await summary();
    expect(back.score.effectiveScore).toBe(before.score.effectiveScore);
    expect(back.complianceState.scoreOverrideUntil).toBeNull();
  });

  it('is for super admins only, with a reason and an end date within a year', async () => {
    const b = await P.business(`Guarded ${P.stamp}`);
    const finance = await P.staff('finance');
    const body = { score: 80, until: day(10), reason: 'A good enough reason' };
    await P.put(finance.token, `/admin/funding/amanah/${b.id}/override`, body).expect(403);
    const support = await P.staff('support');
    await P.put(support.token, `/admin/funding/amanah/${b.id}/override`, body).expect(403);
    await P.put(su.token, `/admin/funding/amanah/${b.id}/override`, {
      ...body,
      reason: 'x',
    }).expect(422);
    await P.put(su.token, `/admin/funding/amanah/${b.id}/override`, { ...body, score: 101 }).expect(
      422,
    );
    await P.put(su.token, `/admin/funding/amanah/${b.id}/override`, {
      ...body,
      until: day(-1),
    }).expect(422);
    await P.put(su.token, `/admin/funding/amanah/${b.id}/override`, {
      ...body,
      until: day(400),
    }).expect(422);
  });
});
