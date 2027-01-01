import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { migrate } from '../src/db/migrate.js';

const base = {
  host: process.env.TEST_DB_HOST ?? 'localhost',
  port: Number(process.env.TEST_DB_PORT ?? 5440),
};
// a name of its own for each part when the suite is split across processes
const TEST_DB = process.env.TEST_DB_NAME ?? 'barakah_test';
export const url = (user: string, pass: string, db = TEST_DB) =>
  `postgres://${user}:${pass}@${base.host}:${base.port}/${db}`;

export async function resetTestDatabase(): Promise<void> {
  const admin = new pg.Client({
    connectionString: url('barakah_migrator', 'migrator_dev', 'barakah'),
  });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${TEST_DB}`);
  await admin.end();
  const dir = fileURLToPath(new URL('../db/migrations', import.meta.url));
  await migrate(url('barakah_migrator', 'migrator_dev'), dir);
}

export const appPool = () => new pg.Pool({ connectionString: url('barakah_app', 'app_dev') });
export const platformPool = () =>
  new pg.Pool({ connectionString: url('barakah_platform', 'platform_dev') });
export const migratorPool = () =>
  new pg.Pool({ connectionString: url('barakah_migrator', 'migrator_dev') });

export async function asTenant<T>(
  pool: pg.Pool,
  tenantId: string | null,
  fn: (c: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    if (tenantId) await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);
    const r = await fn(c);
    await c.query('COMMIT');
    return r;
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    c.release();
  }
}

export const testEnv = (over: Record<string, string> = {}): NodeJS.ProcessEnv =>
  ({
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    DATABASE_APP_URL: url('barakah_app', 'app_dev'),
    DATABASE_WORKER_URL: url('barakah_worker', 'worker_dev'),
    // webhook tests deliver to a server on this machine (FEAT-05)
    WEBHOOK_ALLOW_PRIVATE_URLS: 'true',
    JWT_SECRET: 'test-secret-test-secret-test-secret-123',
    TOTP_ENC_KEY: Buffer.alloc(32, 7).toString('base64'),
    APP_BASE_URL: 'http://localhost:3001',
    REDIS_URL: process.env.TEST_REDIS_URL ?? 'redis://localhost:6390',
    // Ordinary tests are never throttled. The rate-limit tests turn the limits back on with their own scale and prefix.
    RATE_LIMIT_SCALE: '1000',
    RATE_LIMIT_PREFIX: `rl:test:${process.pid}:`,
    // sign-up asks for a partner bank only when virtual accounts are on; the virtual account tests turn them on
    VIRTUAL_ACCOUNT_PROVIDER: 'off',
    ...over,
  }) as NodeJS.ProcessEnv;

/**
 * A real sign-in session for a hand-made access token. The auth guard refuses an access token whose session is
 * gone (signed out, revoked), so a token signed with a made-up session id would be refused too.
 */
export async function liveSession(userId: string): Promise<string> {
  const familyId = randomUUID();
  const pool = migratorPool();
  try {
    await pool.query(
      `INSERT INTO refresh_tokens (id, user_id, family_id, token_hash, created_at, expires_at)
       VALUES ($1, $2, $3, $4, now(), now() + interval '30 days')`,
      [randomUUID(), userId, familyId, `test-${randomUUID()}`],
    );
  } finally {
    await pool.end();
  }
  return familyId;
}

/**
 * Opens the financial years from `first` up to last year. A new business has only the current year open, so a test that
 * records something older needs this to pass on any day, 1 January included.
 */
export async function openYearsFrom(
  first: number,
  open: (body: object) => PromiseLike<{ status: number; body: unknown }>,
) {
  const now = Number(new Date(Date.now() + 3_600_000).toISOString().slice(0, 4));
  for (let y = first; y < now; y++) {
    const r = await open({ name: `Year ${y}`, startDate: `${y}-01-01`, endDate: `${y}-12-31` });
    if (r.status !== 201) throw new Error(`Year ${y} was not opened: ${JSON.stringify(r.body)}`);
  }
}
