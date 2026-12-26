#!/usr/bin/env node
// Checks the live platform the way a person uses it, signed in as the demo account, and raises the usual error alert
// when something is wrong, so a breakage is found before a customer finds it.
//
//   node production-check.mjs           read only: signs in and loads what the main screens load (hourly, from cron)
//   node production-check.mjs --save    also records a ₦1 quick sale named "Automatic check: please ignore" and undoes
//                                       it at once (payment reversed, invoice cancelled), so the demo's totals stay
//                                       as they were (after each deploy)
//
// Settings (environment): CHECK_API_URL (https://api.<domain>), CHECK_EMAIL and CHECK_PASSWORD (the demo account),
// CHECK_TOTP_SECRET (its two-step secret, base32, once two-step sign-in is on). No packages needed: Node 20 or later.
import { createHmac, randomUUID } from 'node:crypto';

const API = (process.env.CHECK_API_URL ?? '').replace(/\/$/, '');
const EMAIL = process.env.CHECK_EMAIL ?? '';
const PASSWORD = process.env.CHECK_PASSWORD ?? '';
const TOTP_SECRET = (process.env.CHECK_TOTP_SECRET ?? '').replace(/\s+/g, '').toUpperCase();
const SAVE = process.argv.includes('--save');
const SLOW_MS = 8000;

const say = (m) => console.log(`${new Date().toISOString()} ${m}`);
const problems = [];

function base32(s) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const c of s.replace(/=+$/, '')) {
    const v = alphabet.indexOf(c);
    if (v < 0) throw new Error('CHECK_TOTP_SECRET is not base32');
    bits += v.toString(2).padStart(5, '0');
  }
  const bytes = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(bytes);
}
function totp(secret) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 1000 / 30)));
  const h = createHmac('sha1', base32(secret)).update(counter).digest();
  const o = h[h.length - 1] & 0xf;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

/** One request; any reply that is not a readable success is a problem. Returns the parsed body. */
async function call(step, method, path, { token, body, idempotent } = {}) {
  const started = Date.now();
  let res;
  try {
    res = await fetch(`${API}${path}`, {
      method,
      headers: {
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(idempotent ? { 'idempotency-key': `check-${randomUUID()}` } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
  } catch (e) {
    throw new Error(`${step}: no answer from ${path} (${e.message})`);
  }
  const ms = Date.now() - started;
  const text = await res.text();
  if (!res.ok)
    throw new Error(`${step}: ${method} ${path} answered ${res.status} ${text.slice(0, 200)}`);
  // a 200 or 201 must carry a body: an empty one is the "Unexpected end of JSON input" fault
  if (res.status !== 204 && !text)
    problems.push(`${step}: ${method} ${path} answered ${res.status} with an empty body`);
  if (ms > SLOW_MS) problems.push(`${step}: ${method} ${path} took ${(ms / 1000).toFixed(1)}s`);
  try {
    return text ? JSON.parse(text) : undefined;
  } catch {
    throw new Error(`${step}: ${method} ${path} answered something that is not JSON`);
  }
}

async function signIn() {
  const r = await call('sign in', 'POST', '/auth/login', {
    body: { email: EMAIL, password: PASSWORD },
  });
  if (r?.accessToken) return r.accessToken;
  if (r?.mfaToken) {
    if (!TOTP_SECRET)
      throw new Error(
        'sign in: the demo account asks for two-step sign-in and CHECK_TOTP_SECRET is not set',
      );
    const v = await call('two-step sign in', 'POST', '/auth/2fa/verify', {
      body: { mfaToken: r.mfaToken, code: totp(TOTP_SECRET) },
    });
    if (v?.accessToken) return v.accessToken;
  }
  throw new Error('sign in: no session came back');
}

// what the dashboard, sales, receipts, inventory, banking and settings screens load first
const READS = [
  '/me',
  '/me/access',
  '/dashboard/summary',
  '/notifications/unread-count',
  '/org/profile',
  '/accounting/invoices?limit=10',
  '/accounting/receipts?limit=10',
  '/accounting/cash-and-bank',
  '/accounting/bank-accounts',
  '/inventory/items?limit=10',
  '/inventory/item-groups',
  '/amanah/summary',
];

async function saveAndUndo(token) {
  const sale = await call('quick sale', 'POST', '/accounting/quick-sales', {
    token,
    idempotent: true,
    body: {
      method: 'cash',
      lines: [{ description: 'Automatic check: please ignore', quantity: '1', unitPrice: '100' }],
    },
  });
  const receiptId = sale?.receipt?.id;
  const invoiceId = sale?.invoice?.id;
  if (!receiptId || !invoiceId)
    throw new Error('quick sale: the reply did not name the receipt and invoice');
  say(`   recorded ${sale.invoice.number} / ${sale.receipt.number}; undoing`);
  const reason = { reason: 'Automatic production check' };
  await call('undo the payment', 'POST', `/accounting/receipts/${receiptId}/reverse`, {
    token,
    body: reason,
  });
  await call('undo the sale', 'POST', `/accounting/invoices/${invoiceId}/cancel`, {
    token,
    body: reason,
  });
  say('   undone: payment reversed and invoice cancelled');
}

/** The usual "[Barakah production] A new error" alert, through the platform's own error reports. */
async function alert(message) {
  try {
    await fetch(`${API}/monitoring/client-errors`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        app: 'web',
        name: 'ProductionCheck',
        message: message.slice(0, 1000),
      }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    // the alert could not be sent: the exit code and the log still say what failed
  }
}

async function main() {
  if (!API || !EMAIL || !PASSWORD)
    throw new Error('set CHECK_API_URL, CHECK_EMAIL and CHECK_PASSWORD');
  say(`Production check (${SAVE ? 'read and save' : 'read only'}) against ${API}`);
  await call('server', 'GET', '/health/ready');
  const token = await signIn();
  say('   signed in');
  for (const path of READS) await call('load', 'GET', path, { token });
  say(`   ${READS.length} screens' data loaded`);
  if (SAVE) await saveAndUndo(token);
}

try {
  await main();
  if (problems.length) throw new Error(problems.join('; '));
  say('PRODUCTION CHECK PASSED');
} catch (e) {
  const message = `Production check failed: ${e.message}`;
  say(message);
  await alert(message);
  process.exit(1);
}
