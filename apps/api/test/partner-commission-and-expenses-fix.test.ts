import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { lagosDate } from '../src/accounting/sales.service.js';
import { migratorPool } from './helpers.js';
import { bootPlatform, PASSWORD, type Platform } from './platform-helpers.js';

let P: Platform;
const owner = migratorPool();
const TODAY = lagosDate(new Date());

beforeAll(async () => {
  P = await bootPlatform();
}, 30_000);

afterAll(async () => {
  await P?.close();
  await owner.end();
});

describe('Partner offline commission accrual, backfill & Payments out under Expenses', () => {
  it('accrues partner commission on offline bank transfer and idempotently backfills missed payments', async () => {
    const admin = await P.staff('super_admin', 'Partner Admin');
    const code = `BRK-TEST-${randomUUID().slice(0, 6).toUpperCase()}`;

    // Create an active partner with an active onboarding stage
    const partnerId = randomUUID();
    await P.pool.query(
      `INSERT INTO platform_agents (
         id, name, email, phone, category, referral_code, status, onboarding_stage, kyc_status
       ) VALUES ($1, $2, $3, $4, 'referral', $5, 'active', 'active', 'approved')`,
      [partnerId, 'Active Partner', `partner-${Date.now()}@barakah.test`, '08011112222', code],
    );

    const paidPlan = (
      await owner.query<{ key: string }>(
        `SELECT p.key FROM plans p
           JOIN plan_versions pv ON pv.plan_id = p.id AND pv.is_current
          WHERE p.is_active AND pv.monthly_price > 0
          ORDER BY pv.monthly_price ASC LIMIT 1`,
      )
    ).rows[0]!.key;

    // 1) Business already linked to partner BEFORE offline bank transfer
    const comp1 = await P.business(`Referred Co 1 ${Date.now()}`, { confirm: true });
    await owner.query(`UPDATE tenants SET referral_code = $2 WHERE id = $1`, [comp1.id, code]);

    await P.post(admin.token, `/admin/companies/${comp1.id}/subscription/offline-payment`, {
      planKey: paidPlan,
      period: 'monthly',
      bankReference: `OFF-${Date.now()}-1`,
    }).expect(201);

    const ledger1 = await P.pool.query<{ total: string }>(
      `SELECT COALESCE(SUM(amount_kobo), 0)::text AS total
         FROM partner_commission_ledger
        WHERE partner_id = $1 AND bucket = 'pending'`,
      [partnerId],
    );
    const firstPending = BigInt(ledger1.rows[0]!.total);
    expect(firstPending).toBeGreaterThan(0n);

    // 2) Business paid BEFORE being attached to partner -> backfill catches it idempotently
    const comp2 = await P.business(`Referred Co 2 ${Date.now()}`, { confirm: true });
    await P.post(admin.token, `/admin/companies/${comp2.id}/subscription/offline-payment`, {
      planKey: paidPlan,
      period: 'monthly',
      bankReference: `OFF-${Date.now()}-2`,
    }).expect(201);

    // Attach partner referral code afterwards
    await owner.query(`UPDATE tenants SET referral_code = $2 WHERE id = $1`, [comp2.id, code]);

    const bf1 = await P.post(admin.token, '/admin/partner-hub/commissions/backfill')
      .send({})
      .expect(201);
    expect(bf1.body.accrued).toBeGreaterThanOrEqual(1);

    const ledger2 = await P.pool.query<{ total: string }>(
      `SELECT COALESCE(SUM(amount_kobo), 0)::text AS total
         FROM partner_commission_ledger
        WHERE partner_id = $1 AND bucket = 'pending'`,
      [partnerId],
    );
    expect(BigInt(ledger2.rows[0]!.total)).toBeGreaterThan(firstPending);

    // Running backfill again must NOT double-count
    const bf2 = await P.post(admin.token, '/admin/partner-hub/commissions/backfill')
      .send({})
      .expect(201);
    expect(bf2.body.accrued).toBe(0);

    const ledger3 = await P.pool.query<{ total: string }>(
      `SELECT COALESCE(SUM(amount_kobo), 0)::text AS total
         FROM partner_commission_ledger
        WHERE partner_id = $1 AND bucket = 'pending'`,
      [partnerId],
    );
    expect(ledger3.rows[0]!.total).toBe(ledger2.rows[0]!.total);
  });

  it('includes direct Payments out (expense_payment) under GET /accounting/expenses', async () => {
    const b = await P.business(`Expenses Out Co ${Date.now()}`, { confirm: true });
    const login = await P.http
      .post('/auth/login')
      .send({ email: b.email, password: PASSWORD })
      .expect(200);
    const token = login.body.accessToken as string;

    // Create supplier contact
    const sup = await P.post(token, '/accounting/contacts', {
      name: 'Diesel Vendor Ltd',
      isSupplier: true,
      isCustomer: false,
    }).expect(201);

    // Find an active expense account
    const accs = await P.get(token, '/accounting/accounts').expect(200);
    const expAcc = accs.body.accounts.find(
      (a: { type: string; isActive: boolean; header?: boolean }) =>
        a.type === 'expense' && a.isActive && !a.header,
    );
    expect(expAcc).toBeDefined();

    // Record a direct expense via Payments out (/accounting/supplier-payments with expenseAccountId)
    const payOut = await P.post(token, '/accounting/supplier-payments')
      .send({
        contactId: sup.body.id,
        paymentDate: TODAY,
        method: 'cash',
        amount: '250000',
        expenseAccountId: expAcc.id,
        notes: 'Generator fuel paid directly',
      })
      .expect(201);

    // GET /accounting/expenses must now include this direct Payment out
    const list = await P.get(token, '/accounting/expenses').expect(200);
    const hit = list.body.expenses.find(
      (e: { id: string; source?: string }) => e.id === payOut.body.id,
    );
    expect(hit).toBeDefined();
    expect(hit.source).toBe('payment_out');
    expect(hit.description).toBe('Generator fuel paid directly');
    expect(hit.amount).toBe('250000');
  });
});
