import pg from 'pg';
import { loadEnv } from '../../config/env.js';
import { provisionDemoAccount } from './provision-demo.js';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : undefined;
}

const env = loadEnv();
const email = arg('email') ?? 'demo@barakahsuite.com';
const password = arg('password');
const name = arg('name') ?? 'Barakah Demo';
const businessName = arg('business') ?? 'Barakah Demo Enterprises';
const phone = arg('phone') ?? '+234 800 000 0000';
const reset = process.argv.includes('--reset');

if (process.argv.includes('--help') || process.argv.includes('-h')) {
  console.log(`Usage:
  demo:provision [--email demo@barakahsuite.com] [--password <pw>] [--name "Barakah Demo"] [--business "Barakah Demo Enterprises"] [--phone "+234 800 000 0000"] [--reset]

Creates or updates a single free, non-expiring Demo account with access to:
  - Business User Dashboard (owner role, demo-all-access plan, no limits/expiry)
  - Vendor Dashboard (verified premium vendor storefront, ₦0, no expiry)
  - Partner Hub (active, KYC-approved partner account, same email & password)
  - Admin Console is NOT granted.`);
  process.exit(0);
}

const appPool = new pg.Pool({ connectionString: env.DATABASE_APP_URL });
const platformPool = env.DATABASE_PLATFORM_URL
  ? new pg.Pool({ connectionString: env.DATABASE_PLATFORM_URL })
  : null;

try {
  const r = await provisionDemoAccount(appPool, platformPool, {
    email,
    password,
    name,
    businessName,
    phone,
    reset,
  });

  console.log(`\nDemo account ready for ${r.email}\n`);
  if (r.password) {
    console.log(`  Password:         ${r.password}`);
  } else {
    console.log(`  Password:         (unchanged — pass --reset or --password to change it)`);
  }
  console.log(`  Plan:             demo-all-access (free, never expires, hidden from public)`);
  console.log(`  Business / User:  ${env.APP_BASE_URL}/login  (owner role, tenant ${r.tenantId})`);
  console.log(`  Vendor Dashboard: ${env.APP_BASE_URL}/vendor (verified premium, ₦0)`);
  if (r.partnerSkipped) {
    console.log(`  Partner Hub:      SKIPPED (DATABASE_PLATFORM_URL is not set)`);
  } else {
    console.log(`  Partner Hub:      ${env.PARTNER_BASE_URL}/login (active, KYC approved)`);
  }
  console.log(`  Admin Console:    No access (staff only)\n`);
} finally {
  await appPool.end();
  if (platformPool) await platformPool.end();
}
