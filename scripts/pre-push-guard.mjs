#!/usr/bin/env node
/**
 * Fast pre-push guardrails that mirror CI checks before code reaches GitHub:
 *  1. SQL migration static checks (forbidden/non-existent functions, duplicate prefixes, missing RLS expressions)
 *  2. SEC-13 Admin route permission guard (same logic as apps/api/test/admin-route-permissions.test.ts)
 *  3. Optional live migration check when local Docker Postgres (localhost:5440) is running
 */
import { execSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';

const root = process.cwd();
let failures = 0;

function fail(msg) {
  console.error(`\x1b[31m✖ ${msg}\x1b[0m`);
  failures++;
}

function ok(msg) {
  console.log(`\x1b[32m✓ ${msg}\x1b[0m`);
}

// 1. SQL Migration static checks
{
  const migDir = join(root, 'apps/api/db/migrations');
  const files = readdirSync(migDir)
    .filter((f) => f.endsWith('.sql'))
    .sort();

  const seenNumbers = new Map();
  // Known historical duplicate in repo (0023)
  const ALLOWED_DUPES = new Set(['0023']);

  for (const file of files) {
    const num = /^(\d{4})_/.exec(file)?.[1];
    if (!num) {
      fail(`Migration "${file}" does not start with a 4-digit prefix (e.g. 0119_name.sql).`);
      continue;
    }
    if (seenNumbers.has(num) && !ALLOWED_DUPES.has(num)) {
      fail(`Duplicate migration number ${num}: "${seenNumbers.get(num)}" and "${file}".`);
    }
    seenNumbers.set(num, file);

    const sql = readFileSync(join(migDir, file), 'utf8');
    // Catch non-existent helper functions that only fail at Postgres runtime
    if (/\bcurrent_tenant_id\s*\(/i.test(sql)) {
      fail(
        `Migration "${file}" calls current_tenant_id(), which does not exist. Use NULLIF(current_setting('app.tenant_id', true), '')::uuid instead.`,
      );
    }
    // Catch unguarded CREATE POLICY without role/tenant check typo
    if (/\bENABLE ROW LEVEL SECURITY\b/i.test(sql) && !/\bCREATE POLICY\b/i.test(sql)) {
      fail(`Migration "${file}" enables RLS without creating any policy.`);
    }
    // Enforce test/rls.test.ts naming convention on new migrations (>= 0117)
    if (
      Number(num) >= 117 &&
      /\bENABLE ROW LEVEL SECURITY\b/i.test(sql) &&
      /\btenant_id\b/i.test(sql) &&
      !/\bCREATE POLICY\s+tenant_isolation\b/i.test(sql)
    ) {
      fail(
        `Migration "${file}" enables RLS on a tenant_id table without naming its policy "tenant_isolation" (required by test/rls.test.ts).`,
      );
    }
  }
  if (failures === 0) ok(`SQL migrations checked (${files.length} files)`);
}

// 2. SEC-13 Admin route permission scan (mirrors apps/api/test/admin-route-permissions.test.ts)
{
  const adminDir = join(root, 'apps/api/src/platform/admin');
  const testSrc = readFileSync(join(root, 'apps/api/test/admin-route-permissions.test.ts'), 'utf8');
  const routes = [];
  for (const f of readdirSync(adminDir).filter((x) => x.endsWith('.controller.ts'))) {
    const src = readFileSync(join(adminDir, f), 'utf8');
    const controllers = [...src.matchAll(/@Controller\('([^']*)'\)/g)];
    for (const c of controllers) {
      if (c[1]?.startsWith('public/')) {
        fail(
          `Admin controller "${f}" defines a public controller (@Controller('${c[1]}')). Move public controllers outside src/platform/admin/.`,
        );
      }
    }
    const prefix = controllers[0]?.[1] ?? '';
    const re =
      /@(Get|Post|Patch|Put|Delete)\(([^)]*)\)([\s\S]*?)(?=\n {2}@(?:Get|Post|Patch|Put|Delete)\(|\n}\n)/g;
    for (const m of src.matchAll(re)) {
      const path = `/${prefix}/${m[2].replace(/'/g, '')}`.replace(/\/+/g, '/').replace(/\/$/, '');
      routes.push({
        route: `${m[1].toUpperCase()} ${path}`,
        checked: /\bneed\(|\bstaffCan\(/.test(m[3]),
      });
    }
  }
  const unguarded = routes
    .filter((r) => !r.checked && !testSrc.includes(`'${r.route}'`))
    .map((r) => r.route);
  if (unguarded.length > 0) {
    fail(`SEC-13: Unguarded admin route(s) without need()/staffCan(): ${unguarded.join(', ')}`);
  } else {
    ok(`SEC-13 admin route permissions verified (${routes.length} routes)`);
  }
}

// 3. If local Docker Postgres (127.0.0.1:5440) is running, test migrations live
async function portOpen(host, port) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host, port, timeout: 400 });
    sock.on('connect', () => {
      sock.destroy();
      resolve(true);
    });
    sock.on('error', () => resolve(false));
    sock.on('timeout', () => {
      sock.destroy();
      resolve(false);
    });
  });
}

if (failures === 0) {
  const hasLocalPg = await portOpen('127.0.0.1', 5440);
  if (hasLocalPg) {
    try {
      execSync('pnpm --filter @barakah/api migrate', { stdio: 'inherit' });
      ok('Live PostgreSQL migration check passed (localhost:5440)');
    } catch {
      fail('Live PostgreSQL migration check failed on localhost:5440');
    }
  } else {
    console.log(
      'ℹ Local Postgres (localhost:5440) not running — skipped live migration dry-run (run `pnpm db:up` to enable).',
    );
  }
}

if (failures > 0) {
  console.error(`\nPre-push guard failed with ${failures} error(s). Push aborted.`);
  process.exit(1);
}
