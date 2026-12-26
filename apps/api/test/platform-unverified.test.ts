import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { base32Decode, totp } from '../src/auth/totp.js';
import { PrivacyService } from '../src/privacy/privacy.service.js';
import { migratorPool } from './helpers.js';
import { bootPlatform, type Platform, type Staff } from './platform-helpers.js';

let P: Platform;
let su: { s: Staff; token: string };
const owner = migratorPool();
type Business = Awaited<ReturnType<Platform['business']>>;

beforeAll(async () => {
  P = await bootPlatform();
  su = await P.staff();
});
afterAll(async () => {
  await owner.end();
  await P.close();
});

/** Row-level security is forced, so test set-up that no role may do in the app is done with it off. */
const asOwner = async (sql: string, args: unknown[]) => {
  const c = await owner.connect();
  try {
    await c.query('BEGIN');
    await c.query('ALTER TABLE users NO FORCE ROW LEVEL SECURITY');
    const r = await c.query(sql, args);
    await c.query('ALTER TABLE users FORCE ROW LEVEL SECURITY');
    await c.query('COMMIT');
    return r;
  } finally {
    c.release();
  }
};
const old = async (name: string, opts?: { confirm?: boolean }) => {
  const b = await P.business(`${name} ${randomUUID().slice(0, 8)}`, opts);
  await asOwner(`UPDATE users SET created_at = now() - interval '30 days' WHERE id = $1`, [
    b.userId,
  ]);
  return b;
};
const find = async (b: Business) =>
  (await P.get(su.token, `/admin/unverified-accounts?search=${b.email}`).expect(200)).body
    .accounts[0] as { keep: string | null } | undefined;
const code = (s: Staff) => totp(base32Decode(s.secret), Math.floor(Date.now() / 1000));
const remove = async (list: Business[], over: object = {}) => {
  // a code works once, and signing in used this one
  await P.pool.query(`UPDATE platform_users SET totp_last_step = NULL WHERE id = $1`, [su.s.id]);
  return P.post(su.token, '/admin/unverified-accounts/remove', {
    userIds: list.map((b) => b.userId),
    code: code(su.s),
    reason: 'Bot sign-up',
    ...over,
  });
};
const user = async (id: string) =>
  (await P.pool.query(`SELECT * FROM users WHERE id = $1`, [id])).rows[0];
const status = async (id: string) =>
  (await P.pool.query(`SELECT status FROM tenants WHERE id = $1`, [id])).rows[0].status;
const longAgo = (b: Business) =>
  asOwner(`UPDATE users SET unverified_removed_at = now() - interval '31 days' WHERE id = $1`, [
    b.userId,
  ]);

describe('unverified accounts', () => {
  it('lists an untouched one as removable, and leaves out confirmed ones', async () => {
    expect((await find(await old('Bot')))!.keep).toBeNull();
    expect(await find(await old('Real', { confirm: true }))).toBeUndefined();
  });

  it('counts an untouched vendor account as removable too', async () => {
    const email = `vendor${randomUUID()}@dir.test`;
    const r = await P.http
      .post('/auth/register')
      .send({
        businessName: 'Vendor Bot',
        ownerName: 'Vendor Owner',
        email,
        phone: '+234 803 000 0000',
        password: 'Harmattan-wind-2026',
        accountType: 'vendor',
      })
      .expect(201);
    await asOwner(`UPDATE users SET created_at = now() - interval '30 days' WHERE id = $1`, [
      r.body.userId,
    ]);
    const list = await P.get(su.token, `/admin/unverified-accounts?search=${email}`).expect(200);
    expect(list.body.accounts[0].keep).toBeNull();
  });

  it('keeps new accounts, ones staff know, and businesses with records', async () => {
    const fresh = await P.business('Fresh Co');
    const tagged = await old('Tagged');
    const busy = await old('Busy');
    await P.post(su.token, '/admin/companies-bulk/tags', {
      ids: [tagged.id],
      tag: 'customer',
      mode: 'add',
    }).expect(200);
    await P.asBusiness(busy.id, (c) =>
      c.query(`INSERT INTO contacts (id, tenant_id, name) VALUES ($1, $2, 'A customer')`, [
        randomUUID(),
        busy.id,
      ]),
    );
    expect((await find(fresh))!.keep).toMatch(/less than 7 days/);
    expect((await find(tagged))!.keep).toMatch(/staff/);
    expect((await find(busy))!.keep).toMatch(/records/);
    // asking for them directly changes nothing either
    const r = (await remove([fresh, tagged, busy])).body;
    expect(r).toEqual({ removed: 0, kept: 3 });
    for (const b of [fresh, tagged, busy]) expect(await status(b.id)).toBe('active');
  });

  it('needs the right role and a fresh code', async () => {
    const b = await old('Guarded');
    const finance = await P.staff('finance');
    await P.get(finance.token, '/admin/unverified-accounts').expect(403);
    await P.post(finance.token, '/admin/unverified-accounts/remove', {
      userIds: [b.userId],
      code: '123456',
      reason: 'because',
    }).expect(403);
    expect((await remove([b], { code: '000000' })).status).toBe(422);
    expect(await status(b.id)).toBe('active');
  });

  it('removes without an e-mail, and restoring the business brings the account back', async () => {
    const b = await old('Restored');
    const sent = P.mail.sent.length;
    expect((await remove([b])).body).toEqual({ removed: 1, kept: 0 });
    expect(P.mail.sent.length).toBe(sent);
    expect(await status(b.id)).toBe('deleted');
    expect(await find(b)).toBeUndefined();
    await P.post(su.token, `/admin/companies/${b.id}/restore`, { reason: 'A customer' });
    expect(await status(b.id)).toBe('active');
    expect((await user(b.userId)).unverified_removed_at).toBeNull();
  });

  it('erases the details only after 30 days, and never once the e-mail is confirmed', async () => {
    const [waiting, gone, confirmed] = [await old('Wait'), await old('Gone'), await old('Late')];
    expect((await remove([waiting, gone, confirmed])).body.removed).toBe(3);
    await longAgo(gone);
    await longAgo(confirmed);
    await P.http
      .post('/auth/verify-email')
      .send({ token: P.mail.last('verify_email', confirmed.email)!.token })
      .expect(204);
    await P.app.get(PrivacyService).anonymiseDue();
    expect((await user(waiting.userId)).email).toBe(waiting.email);
    expect((await user(confirmed.userId)).email).toBe(confirmed.email);
    expect((await user(gone.userId)).email).toMatch(/@deleted\.invalid$/);
    const t = await P.pool.query(`SELECT email, phone FROM tenants WHERE id = $1`, [gone.id]);
    expect(t.rows[0]).toEqual({ email: null, phone: null });
    const e = await P.pool.query(
      `SELECT full_name, email, phone FROM employees WHERE tenant_id = $1`,
      [gone.id],
    );
    expect(e.rows).toEqual([{ full_name: 'Deleted user', email: null, phone: null }]);
    // what happened stays on record
    const log = await P.pool.query(`SELECT 1 FROM audit_log WHERE tenant_id = $1`, [gone.id]);
    expect(log.rowCount).toBeGreaterThan(0);
  });
});
