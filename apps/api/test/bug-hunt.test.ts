import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { lagosDate } from '../src/accounting/shared.js';
import { base32Decode, totp } from '../src/auth/totp.js';
import { BillingJobs } from '../src/billing/billing.jobs.js';
import { BillingService } from '../src/billing/billing.service.js';
import type { FakeGateway } from '../src/billing/fake.gateway.js';
import { PaymentGateway } from '../src/billing/payment-gateway.js';
import { PaystackGateway } from '../src/billing/paystack.gateway.js';
import { upgradeDue } from '../src/billing/subscription.logic.js';
import { Clock } from '../src/common/clock.js';
import { evaluateAttendance } from '../src/hr/hr.logic.js';
import { migratorPool } from './helpers.js';
import { bootPlatform, PASSWORD, type Platform } from './platform-helpers.js';

// One test for each fault found when the whole code base was read through at the end of 2026.

let P: Platform;
let gateway: FakeGateway;
let billing: BillingService;
let jobs: BillingJobs;
const owner = migratorPool();
const TODAY = lagosDate(new Date());

beforeAll(async () => {
  P = await bootPlatform();
  gateway = P.app.get(PaymentGateway) as FakeGateway;
  billing = P.app.get(BillingService);
  jobs = P.app.get(BillingJobs);
}, 60_000);
afterAll(async () => {
  await P?.close();
  await owner.end();
});
afterEach(() => vi.restoreAllMocks());

interface Co {
  id: string;
  userId: string;
  email: string;
  token: string;
}
async function company(name = 'Bug Hunt Co'): Promise<Co> {
  const b = await P.business(`${name} ${randomUUID().slice(0, 6)}`, { confirm: true });
  const l = await P.http.post('/auth/login').send({ email: b.email, password: PASSWORD });
  return { ...b, token: l.body.accessToken as string };
}
const rows = async <T = Record<string, unknown>>(c: Co, sql: string, args: unknown[] = []) =>
  P.asBusiness(c.id, async (tx) => (await tx.query(sql, args)).rows as T[]);
const patch = (c: Co, path: string, body: object) =>
  P.http
    .patch(path)
    .set({ Authorization: `Bearer ${c.token}` })
    .send(body);

const checkout = async (c: Co, planKey: string, period: string) =>
  (await P.post(c.token, '/billing/checkout', { planKey, period }).expect(200)).body;
const raise = async (c: Co, planKey: string, period: string): Promise<string> =>
  (await checkout(c, planKey, period)).invoice.reference;
const payRef = async (ref: string) => {
  gateway.succeed(ref);
  return billing.settle(ref);
};
const plan = async (c: Co) =>
  (
    await rows<{ key: string; status: string; period: string; days: number | null }>(
      c,
      `SELECT p.key, s.status, s.billing_period AS period,
              EXTRACT(EPOCH FROM s.current_period_end - now()) / 86400 AS days
         FROM subscriptions s JOIN plan_versions v ON v.id = s.plan_version_id JOIN plans p ON p.id = v.plan_id`,
    )
  )[0]!;
const endPeriod = (c: Co) =>
  rows(c, `UPDATE subscriptions SET current_period_end = now() - interval '1 hour'`);
const LOW = 'growth-standard';
const HIGH = 'growth-premium';

describe('billing', () => {
  it('a move to Free saved for renewal happens when the paid period ends', async () => {
    const c = await company();
    await payRef(await raise(c, LOW, 'monthly'));
    const free = (await owner.query(`SELECT key FROM plans WHERE tier = 'free' AND is_active`))
      .rows[0].key as string;
    expect((await checkout(c, free, 'monthly')).scheduled).toBe(true);
    await jobs.tick();
    expect((await plan(c)).key).toBe(LOW); // not before the end
    await endPeriod(c);
    await jobs.tick();
    expect(await plan(c)).toMatchObject({ key: free, status: 'active', days: null });
  });

  it('a move to a cheaper paid plan makes that the plan to renew', async () => {
    const c = await company();
    await payRef(await raise(c, HIGH, 'monthly'));
    expect((await checkout(c, LOW, 'monthly')).scheduled).toBe(true);
    await endPeriod(c);
    await jobs.tick();
    expect(await plan(c)).toMatchObject({ key: LOW, status: 'past_due' });
  });

  it('an old monthly upgrade invoice does not upgrade a year', async () => {
    const c = await company();
    await payRef(await raise(c, LOW, 'monthly'));
    const old = await raise(c, HIGH, 'monthly');
    await payRef(await raise(c, LOW, 'yearly'));
    expect((await payRef(old)).outcome).toBe('rejected');
    expect(await plan(c)).toMatchObject({ key: LOW, period: 'yearly' });
    await billing.settle(old); // asking again tells nobody twice
    expect(
      await rows(c, `SELECT 1 FROM audit_log WHERE action = 'payment_needs_review'`),
    ).toHaveLength(1);
  });

  it('an ordinary upgrade still works, and paying for it twice is held for staff', async () => {
    const c = await company();
    await payRef(await raise(c, LOW, 'monthly'));
    const [a, b] = [await raise(c, HIGH, 'monthly'), await raise(c, HIGH, 'monthly')];
    expect((await payRef(a)).outcome).toBe('applied');
    expect((await plan(c)).key).toBe(HIGH);
    expect((await payRef(b)).outcome).toBe('rejected');
  });

  it('two first payments for one plan buy two months', async () => {
    const c = await company();
    const [a, b] = [await raise(c, LOW, 'monthly'), await raise(c, LOW, 'monthly')];
    await payRef(a);
    await payRef(b);
    expect(Number((await plan(c)).days)).toBeGreaterThan(55);
  });

  it('two first payments for different plans carry the value over, not the time', async () => {
    const c = await company();
    const [a, b] = [await raise(c, LOW, 'yearly'), await raise(c, HIGH, 'monthly')];
    await payRef(a);
    await payRef(b);
    const price = (
      await owner.query(
        `SELECT p.key, v.monthly_price, v.yearly_price FROM plans p JOIN plan_versions v ON v.plan_id = p.id AND v.is_current WHERE p.key IN ($1,$2)`,
        [LOW, HIGH],
      )
    ).rows;
    const of = (k: string) => price.find((x) => x.key === k)!;
    const kept = (365 * Number(of(LOW).yearly_price)) / (12 * Number(of(HIGH).monthly_price));
    const after = await plan(c);
    expect(after.key).toBe(HIGH);
    expect(Math.abs(Number(after.days) - 30 - kept)).toBeLessThan(3);
  });

  it('a payment that arrives after its invoice was voided still counts', async () => {
    const c = await company();
    const ref = await raise(c, LOW, 'monthly');
    await rows(c, `UPDATE billing_invoices SET created_at = now() - interval '8 days'`);
    await jobs.tick();
    expect((await rows(c, `SELECT status FROM billing_invoices`))[0]).toEqual({ status: 'void' });
    expect((await payRef(ref)).outcome).toBe('applied');
    expect(await plan(c)).toMatchObject({ key: LOW, status: 'active' });
  });
});

async function partner(): Promise<{ id: string; code: string }> {
  const id = randomUUID();
  const code = `BH-${id.slice(0, 8).toUpperCase()}`;
  await P.pool.query(
    `INSERT INTO platform_agents (id, name, email, phone, category, referral_code, status, onboarding_stage, kyc_status)
     VALUES ($1, 'Hunt Partner', $2, '08011112222', 'referral', $3, 'active', 'active', 'approved')`,
    [id, `${id}@partner.test`, code],
  );
  return { id, code };
}
const bucket = async (id: string, name: string) =>
  BigInt(
    (
      await P.pool.query(
        `SELECT COALESCE(SUM(amount_kobo), 0)::text AS t FROM partner_commission_ledger WHERE partner_id = $1 AND bucket = $2`,
        [id, name],
      )
    ).rows[0].t,
  );

describe('partner commission', () => {
  it('reads a refund the way Paystack sends it', () => {
    // the sample Paystack publishes for refund.processed
    const body = {
      event: 'refund.processed',
      data: {
        status: 'processed',
        transaction_reference: 'T2154954_412829_3be32076_6lcg3',
        refund_reference: '132013318360',
        amount: '5000',
        currency: 'NGN',
      },
    };
    expect(PaystackGateway.prototype.parseWebhook(body)).toEqual({
      eventKey: 'refund.processed:132013318360',
      type: 'refund.processed',
      reference: 'T2154954_412829_3be32076_6lcg3',
      amountKobo: 5000n,
    });
  });

  it('a full refund from the payment provider takes the commission back, once', async () => {
    const p = await partner();
    const c = await company();
    await owner.query(`UPDATE tenants SET referral_code = $2 WHERE id = $1`, [c.id, p.code]);
    const ref = await raise(c, LOW, 'monthly');
    await payRef(ref);
    expect(await bucket(p.id, 'pending')).toBeGreaterThan(0n);
    const w = gateway.webhookFor(ref, 'refund.processed');
    for (let i = 0; i < 2; i++)
      await P.http
        .post('/webhooks/paystack')
        .set('content-type', 'application/json')
        .set('x-paystack-signature', w.signature)
        .send(w.body.toString())
        .expect(200);
    expect(await bucket(p.id, 'pending')).toBe(0n);
    expect(await rows(c, `SELECT 1 FROM audit_log WHERE action = 'payment_refunded'`)).toHaveLength(
      1,
    );
  });

  it('staff can take a commission back by hand, with a reason', async () => {
    const admin = await P.staff('super_admin', 'Reversal Admin');
    const p = await partner();
    const c = await company();
    await owner.query(`UPDATE tenants SET referral_code = $2 WHERE id = $1`, [c.id, p.code]);
    await payRef(await raise(c, LOW, 'monthly'));
    const id = (await P.pool.query(`SELECT id FROM agent_commissions WHERE agent_id = $1`, [p.id]))
      .rows[0].id as string;
    const url = `/admin/partner-hub/commissions/${id}/reverse`;
    await P.post(admin.token, url, {}).expect(422);
    await P.post(admin.token, url, { reason: 'Refunded by bank transfer' }).expect(200);
    await P.post(admin.token, url, { reason: 'Refunded by bank transfer' }).expect(409);
    expect(await bucket(p.id, 'pending')).toBe(0n);
  });

  it('a dispute finds the business by e-mail, and asks when a name fits two', async () => {
    const { PartnerPortalService } = await import('../src/partners/partner-portal.service.js');
    const portal = P.app.get(PartnerPortalService);
    const p = await partner();
    const c = await company();
    const me = { id: p.id } as Parameters<typeof portal.createDispute>[0];
    const made = await portal.createDispute(me, {
      companyEmailOrId: c.email.toUpperCase(),
      reason: 'I introduced this business',
    });
    const d = await P.pool.query(`SELECT tenant_id FROM partner_attribution_disputes WHERE id=$1`, [
      made.id,
    ]);
    expect(d.rows[0].tenant_id).toBe(c.id);
    const twin = `Twin Traders ${randomUUID().slice(0, 6)}`;
    await P.business(twin);
    await P.business(twin);
    await expect(
      portal.createDispute(me, { companyEmailOrId: twin, reason: 'Mine too' }),
    ).rejects.toMatchObject({ code: 'SEVERAL_MATCHES' });
  });
});

describe('two-step sign-in', () => {
  it('signing in again with the password does not clear the wrong codes', async () => {
    const c = await company();
    const setup = (await P.post(c.token, '/me/2fa/enable', {}).expect(200)).body;
    const code = () => totp(base32Decode(setup.secret), Math.floor(Date.now() / 1000));
    await P.post(c.token, '/me/2fa/confirm', { code: code() }).expect(200);
    const login = () => P.http.post('/auth/login').send({ email: c.email, password: PASSWORD });
    for (let i = 0; i < 5; i++) {
      const l = await login().expect(200);
      await P.http
        .post('/auth/2fa/verify')
        .send({ mfaToken: l.body.mfaToken, code: '000000' })
        .expect(401);
    }
    expect((await login().expect(429)).body.code).toBe('ACCOUNT_LOCKED');
  });
});

async function employee(c: Co, over: Record<string, unknown> = {}) {
  return (
    await P.post(c.token, '/hr/employees', {
      staffNo: `E-${randomUUID().slice(0, 6)}`,
      fullName: 'Aisha Bello',
      hireDate: '2025-01-01',
      ...over,
    }).expect(201)
  ).body as { id: string };
}

describe('payroll', () => {
  const [year, month] = TODAY.split('-').map(Number) as [number, number];
  async function staffed() {
    const c = await company('Payroll Hunt');
    const comps = (await P.get(c.token, '/payroll/components').expect(200)).body.components;
    const basic = comps.find((x: { code: string }) => x.code === 'BASIC');
    const s = (
      await P.post(c.token, '/payroll/structures', {
        name: 'Plain',
        lines: [{ componentId: basic.id, sortOrder: 0 }],
      }).expect(201)
    ).body;
    const dept = (
      await P.post(c.token, '/hr/departments', { code: 'OPS', name: 'Operations' }).expect(201)
    ).body;
    const inDept = await employee(c, { departmentId: dept.id });
    const other = await employee(c, { fullName: 'Bala Musa' });
    for (const e of [inDept, other])
      await P.post(c.token, '/payroll/assignments', {
        employeeId: e.id,
        structureId: s.id,
        baseSalary: '20000000',
        effectiveFrom: '2025-01-01',
      }).expect(201);
    return { c, dept, inDept, other };
  }
  const run = (c: Co, body: object = {}) =>
    P.post(c.token, '/payroll/runs', { periodYear: year, periodMonth: month, ...body });

  it('nobody is in two regular runs for one month', async () => {
    const { c, dept } = await staffed();
    const first = (await run(c, { departmentId: dept.id }).expect(201)).body;
    const all = (await run(c).expect(201)).body;
    expect(all.employeeCount).toBe(1);
    expect(all.skippedEmployees).toEqual([
      { employeeName: 'Aisha Bello', runNumber: first.number },
    ]);
    // a bonus is separate from salary, so everyone can have one
    expect((await run(c, { runType: 'bonus' }).expect(201)).body.employeeCount).toBe(2);
    // recalculating does not bring anyone back in
    const again = await P.post(c.token, `/payroll/runs/${all.id}/recalculate`, {});
    expect(again.body.employeeCount).toBe(1);
  });

  it('the amount approvers are asked about follows adjustments', async () => {
    const { c, other } = await staffed();
    const r = (await run(c).expect(201)).body;
    const amount = async () =>
      (
        await rows<{ gross: string; amount: string }>(
          c,
          `SELECT r.total_gross::text AS gross, w.amount::text AS amount FROM payroll_runs r JOIN workflow_instances w ON w.id = r.workflow_id WHERE r.id = $1`,
          [r.id],
        )
      )[0]!;
    const before = await amount();
    await P.post(c.token, `/payroll/runs/${r.id}/adjustments`, {
      employeeId: other.id,
      kind: 'earning',
      label: 'Arrears',
      amount: '900000000',
    }).expect(201);
    const after = await amount();
    expect(BigInt(after.gross)).toBe(BigInt(before.gross) + 900000000n);
    expect(after.amount).toBe(after.gross);
  });
});

describe('leave and attendance', () => {
  const annual = async (c: Co) =>
    (await P.get(c.token, '/hr/leave-types').expect(200)).body.leaveTypes.find(
      (t: { name: string }) => t.name === 'Annual Leave',
    ).id as string;

  it('two requests that fit alone but not together cannot both be approved', async () => {
    const c = await company('Leave Hunt');
    const e = await employee(c);
    const leaveTypeId = await annual(c);
    const ask = async (startDate: string, endDate: string) =>
      (
        await P.post(c.token, '/hr/leave-requests', {
          employeeId: e.id,
          leaveTypeId,
          startDate,
          endDate,
        }).expect(201)
      ).body.id as string;
    const a = await ask('2026-03-02', '2026-03-20'); // 15 days of 20
    const b = await ask('2026-06-01', '2026-06-19'); // 15 more
    await P.post(c.token, `/hr/leave-requests/${a}/approve`, {}).expect(200);
    const second = await P.post(c.token, `/hr/leave-requests/${b}/approve`, {}).expect(409);
    expect(second.body.code).toBe('INSUFFICIENT_LEAVE_BALANCE');
  });

  it('nobody can ask for two weeks and call it a day', async () => {
    const c = await company('Leave Hunt');
    const leaveTypeId = await annual(c);
    const ask = (body: object) =>
      P.post(c.token, '/hr/me/leave-requests', { leaveTypeId, ...body });
    const long = { startDate: '2026-03-02', endDate: '2026-03-13' };
    expect((await ask({ ...long, days: 1 }).expect(422)).body.code).toBe('LEAVE_DAYS_MISMATCH');
    await ask({ startDate: '2026-04-01', endDate: '2026-04-01', days: 0.5 }).expect(201);
    expect((await ask(long).expect(201)).body.days).toBe(10);
  });

  const night = { startTime: '22:00', endTime: '06:00', graceMinutes: 15, workingDays: [1] };
  const at = (s: string) => new Date(`${s}:00+01:00`);

  it('works out hours, lateness and overtime on a night shift', () => {
    const go = (i: string, o: string) => evaluateAttendance(night, at(i), at(o));
    expect(go('2026-03-02T21:50', '2026-03-03T07:50')).toEqual({
      status: 'present',
      lateMinutes: 0,
      workedMinutes: 600,
      overtimeMinutes: 120,
    });
    expect(go('2026-03-03T00:30', '2026-03-03T06:00').lateMinutes).toBe(150);
    expect(go('2026-03-02T22:00', '2026-03-03T01:00').status).toBe('half_day');
  });

  it('a night worker clocks out the next morning, and in again that evening', async () => {
    const c = await company('Night Hunt');
    const shift = (await P.post(c.token, '/hr/shifts', { name: 'Night', ...night }).expect(201))
      .body;
    const e = await employee(c, { shiftId: shift.id });
    const clock = vi.spyOn(P.app.get(Clock), 'now');
    const act = async (when: Date, what: 'in' | 'out', status: number) => {
      clock.mockReturnValue(when);
      // hours have passed, so the worker signs in again
      const l = await P.http.post('/auth/login').send({ email: c.email, password: PASSWORD });
      return (
        await P.post(l.body.accessToken, `/hr/attendance/clock-${what}`, {
          employeeId: e.id,
        }).expect(status)
      ).body;
    };
    const d = (n: number) => lagosDate(new Date(Date.now() + n * 86_400_000));
    await act(at(`${d(0)}T22:00`), 'in', 201);
    const out = await act(at(`${d(1)}T06:30`), 'out', 200);
    expect(out).toMatchObject({ workDate: d(0), workedMinutes: 510, overtimeMinutes: 30 });
    expect((await act(at(`${d(1)}T22:05`), 'in', 201)).workDate).toBe(d(1));
  });
});

describe('stock', () => {
  async function shop() {
    const c = await company('Stock Hunt');
    const item = (
      await P.post(c.token, '/accounting/items', {
        name: 'Rice',
        unitPrice: '50000',
        trackStock: true,
      }).expect(201)
    ).body.id as string;
    const contact = async (isSupplier: boolean) =>
      (
        await P.post(c.token, '/accounting/contacts', {
          name: `Contact ${randomUUID().slice(0, 6)}`,
          isSupplier,
          isCustomer: !isSupplier,
        }).expect(201)
      ).body.id as string;
    const accountId = (
      await rows<{ id: string }>(
        c,
        `SELECT account_id AS id FROM account_mappings WHERE key = 'INVENTORY'`,
      )
    )[0]!.id;
    const supplier = await contact(true);
    const buy = async (quantity: string, unitPrice: string) => {
      const b = await P.post(c.token, '/accounting/bills', {
        contactId: supplier,
        billDate: TODAY,
        lines: [{ description: 'Rice', itemId: item, accountId, quantity, unitPrice }],
      });
      expect(b.body, JSON.stringify(b.body)).toHaveProperty('id');
      await P.post(c.token, `/accounting/bills/${b.body.id}/post`).expect(200);
      return b.body.id as string;
    };
    const cancel = (id: string) =>
      P.post(c.token, `/accounting/bills/${id}/cancel`, { reason: 'Entered twice' }).expect(200);
    const state = async () => {
      const s = (
        await rows<{ q: string; v: string }>(
          c,
          `SELECT SUM(quantity_milli)::text AS q, SUM(value)::text AS v FROM stock_balances WHERE item_id=$1`,
          [item],
        )
      )[0]!;
      const l = (
        await rows<{ v: string }>(
          c,
          `SELECT COALESCE(SUM(l.debit - l.credit), 0)::text AS v FROM journal_lines l
             JOIN account_mappings m ON m.account_id = l.account_id AND m.key = 'INVENTORY'`,
        )
      )[0]!;
      return { units: Number(s.q) / 1000, stock: s.v, ledger: l.v };
    };
    return { c, item, buy, cancel, state };
  }

  it('cancelling a bill puts the stock back exactly as it was', async () => {
    const { buy, cancel, state } = await shop();
    await buy('10', '10000');
    const before = await state();
    expect(before).toEqual({ units: 10, stock: '100000', ledger: '100000' });
    await cancel(await buy('10', '20000'));
    expect(await state()).toEqual(before);
  });

  it('when some were used first, the stock and the ledger still agree', async () => {
    const { c, item, buy, cancel, state } = await shop();
    await buy('10', '10000');
    const second = await buy('10', '20000');
    const loss = (
      await rows<{ id: string }>(
        c,
        `SELECT id FROM accounts WHERE type='expense' AND subtype <> 'header' ORDER BY code LIMIT 1`,
      )
    )[0]!.id;
    await P.post(c.token, `/accounting/items/${item}/stock-adjustments`, {
      date: TODAY,
      quantity: '-8',
      reason: 'Damaged',
      accountId: loss,
    }).expect(200);
    expect((await state()).units).toBe(12);
    await cancel(second);
    const s = await state();
    expect(s.units).toBe(2);
    expect(s.stock).toBe(s.ledger);
    expect(BigInt(s.stock)).toBeGreaterThanOrEqual(0n);
  });
});

describe('vendors', () => {
  async function vendor(name = 'Hunt Vendor') {
    const c = await company(name);
    const id = (
      await P.post(c.token, '/vendor/onboard', {
        tradingName: `${name} ${randomUUID().slice(0, 6)}`,
        category: 'Food & Commodities',
        state: 'Kano',
        tier: 'standard',
      }).expect(201)
    ).body.id as string;
    return { c, id };
  }
  const product = (c: Co, sku: string) =>
    P.post(c.token, '/vendor/products', {
      sku,
      name: `Product ${sku}`,
      category: 'Food',
      pricingMode: 'fixed',
      unitPrice: 1000,
      availableQty: 5,
    });
  const publish = (id: string) =>
    P.pool.query(
      `UPDATE vendor_profiles SET published = true, verification_status = 'approved', subscription_status = 'active' WHERE id = $1`,
      [id],
    );
  const review = {
    productQuality: 5,
    deliveryTimeliness: 5,
    pricingFairness: 5,
    communication: 5,
    orderAccuracy: 5,
    comment: 'Very good service from them.',
  };

  it('a request that was only closed cannot support a review, and a buyer cannot set the price', async () => {
    const seller = await vendor();
    await product(seller.c, 'A1').expect(201);
    await publish(seller.id);
    const buyer = await company('Hunt Buyer');
    const ask = async () =>
      (
        await P.post(buyer.token, `/vendor/directory/${seller.id}/enquiries`, {
          quantity: 1,
          message: 'Please send a price',
        }).expect(201)
      ).body.id as string;
    const reviewOf = (sourceId: string) =>
      P.post(buyer.token, `/vendor/directory/${seller.id}/reviews`, {
        sourceType: 'quotation',
        sourceId,
        ...review,
      });
    const fake = await ask();
    await patch(buyer, `/vendor/enquiries/${fake}`, { status: 'closed' }).expect(200);
    expect((await reviewOf(fake).expect(409)).body.code).toBe('UNVERIFIED_TRANSACTION');

    const real = await ask();
    await patch(seller.c, `/vendor/enquiries/${real}`, {
      status: 'responded',
      quotedAmountKobo: '500000',
    }).expect(200);
    await patch(buyer, `/vendor/enquiries/${real}`, {
      status: 'accepted',
      quotedAmountKobo: '1',
    }).expect(200);
    const e = await rows(
      buyer,
      `SELECT quoted_amount::text AS q FROM vendor_enquiries WHERE id=$1`,
      [real],
    );
    expect(e[0]).toEqual({ q: '500000' });
    await patch(buyer, `/vendor/enquiries/${real}`, { status: 'closed' }).expect(200);
    await reviewOf(real).expect(201); // accepted, then closed: a real deal

    // one of the two requests was answered, whoever is looking
    const counts = await P.pool.query(
      `SELECT enquiry_count, answered_count FROM vendor_profiles WHERE id = $1`,
      [seller.id],
    );
    expect(counts.rows[0]).toEqual({ enquiry_count: 2, answered_count: 1 });
  });

  it('a plan holds only as many products as it allows, and full ones can still be edited', async () => {
    const { c, id } = await vendor();
    const max = (
      await P.pool.query(
        `SELECT p.max_products AS n FROM vendor_subscription_plans p JOIN vendor_profiles v ON v.tier = p.tier WHERE v.id=$1`,
        [id],
      )
    ).rows[0].n as number;
    const first = (await product(c, 'P0').expect(201)).body.id as string;
    await rows(
      c,
      `INSERT INTO vendor_products (tenant_id, vendor_id, sku, name, category, pricing_mode, available_qty, status)
       SELECT $1, $2, 'P' || g, 'Product', 'Food', 'quote', 1, 'published' FROM generate_series(1, $3::int) g`,
      [c.id, id, max - 1],
    );
    expect((await product(c, 'ONE-MORE').expect(409)).body.code).toBe('PRODUCT_LIMIT');
    await P.post(c.token, '/vendor/products', {
      id: first,
      sku: 'P0',
      name: 'Renamed',
      category: 'Food',
      pricingMode: 'quote',
      availableQty: 1,
    }).expect(201);
  });

  it('the directory ranks every vendor, not the first hundred it meets', async () => {
    const seller = await vendor('Directory Hunt');
    await product(seller.c, 'D1').expect(201);
    await publish(seller.id);
    const word = `Crowd${randomUUID().slice(0, 6)}`;
    // 105 ordinary vendors first in the table, and the featured one last
    await owner.query(`ALTER TABLE vendor_profiles NO FORCE ROW LEVEL SECURITY`);
    await owner.query(`ALTER TABLE vendor_products NO FORCE ROW LEVEL SECURITY`);
    try {
      const t = await owner.query(
        `INSERT INTO tenants (id, name) SELECT gen_random_uuid(), $1 || g FROM generate_series(1, 105) g RETURNING id`,
        [word],
      );
      await owner.query(
        `WITH v AS (
           INSERT INTO vendor_profiles (tenant_id, vendor_code, trading_name, category, state, tier, published, verification_status, subscription_status, featured)
           SELECT x, $2 || '-' || row_number() OVER (), $2 || row_number() OVER (), 'Food', 'Kano', 'standard', true, 'approved', 'active', row_number() OVER () = 105
             FROM unnest($1::uuid[]) x RETURNING id, tenant_id)
         INSERT INTO vendor_products (tenant_id, vendor_id, sku, name, category, pricing_mode, available_qty, status)
         SELECT tenant_id, id, 'S', 'Thing', 'Food', 'quote', 1, 'published' FROM v`,
        [t.rows.map((x) => x.id), word],
      );
    } finally {
      await owner.query(`ALTER TABLE vendor_profiles FORCE ROW LEVEL SECURITY`);
      await owner.query(`ALTER TABLE vendor_products FORCE ROW LEVEL SECURITY`);
    }
    const r = await P.get(seller.c.token, `/vendor/directory?q=${word}`).expect(200);
    // out of the directory again, so other test files do not meet them
    await P.pool.query(`UPDATE vendor_profiles SET published = false WHERE trading_name LIKE $1`, [
      `${word}%`,
    ]);
    expect(r.body.vendors[0].trading_name).toBe(`${word}105`);
  });
});

describe('upgrading with time paid in advance', () => {
  const day = (d: string) => new Date(`${d}T00:00:00Z`);
  it('charges the difference for all the time paid for', () => {
    const due = (until: string, period: 'monthly' | 'yearly' = 'monthly') =>
      upgradeDue(300_000n, day('2026-04-01'), day(until), period);
    expect(due('2026-04-20')).toBe(300_000n); // part of one month is one month, as before
    expect(due('2026-05-01')).toBe(300_000n);
    expect(due('2026-07-01')).toBe(900_000n);
    expect(due('2026-05-16')).toBe(445_100n); // a month, and 15 days of the 31 after it
    expect(due('2028-04-01', 'yearly')).toBe(600_000n);
  });

  it('three months paid ahead cost three differences, and a renewal in between is held for staff', async () => {
    const c = await company();
    for (let i = 0; i < 3; i++) await payRef(await raise(c, LOW, 'monthly'));
    const price = (
      await rows<{ low: string; high: string }>(
        c,
        `SELECT max(v.monthly_price) FILTER (WHERE p.key=$1)::text AS low, max(v.monthly_price) FILTER (WHERE p.key=$2)::text AS high
         FROM plans p JOIN plan_versions v ON v.plan_id = p.id AND v.is_current`,
        [LOW, HIGH],
      )
    )[0]!;
    const gap = Number(price.high) - Number(price.low);
    const up = (await checkout(c, HIGH, 'monthly')).invoice;
    expect(Number(up.total)).toBeGreaterThan(gap * 2.9);
    expect(Number(up.total)).toBeLessThanOrEqual(gap * 3);
    await payRef(await raise(c, LOW, 'monthly')); // a fourth month the upgrade was not priced for
    expect((await payRef(up.reference)).outcome).toBe('rejected');
    expect((await payRef(await raise(c, HIGH, 'monthly'))).outcome).toBe('applied');
    expect((await plan(c)).key).toBe(HIGH);
  });
});

describe('leave over the new year', () => {
  it('uses some of each year', async () => {
    const c = await company('New Year Hunt');
    const e = await employee(c);
    const types = (await P.get(c.token, '/hr/leave-types').expect(200)).body.leaveTypes;
    const leaveTypeId = types.find((t: { name: string }) => t.name === 'Annual Leave').id as string;
    const ask = (startDate: string, endDate: string) =>
      P.post(c.token, '/hr/leave-requests', { employeeId: e.id, leaveTypeId, startDate, endDate });
    const approve = async (startDate: string, endDate: string) => {
      const r = await ask(startDate, endDate).expect(201);
      await P.post(c.token, `/hr/leave-requests/${r.body.id}/approve`, {}).expect(200);
    };
    await approve('2026-12-28', '2027-01-08'); // 4 working days, then 6
    const used = async (year: number) => {
      const b = await P.get(c.token, `/hr/employees/${e.id}/leave-balances?year=${year}`).expect(
        200,
      );
      return b.body.balances.find((x: { leaveTypeId: string }) => x.leaveTypeId === leaveTypeId)
        .used as number;
    };
    expect([await used(2026), await used(2027), await used(2028)]).toEqual([4, 6, 0]);
    await approve('2027-03-01', '2027-03-18'); // 14 more: 2027 is now full at 20
    expect((await ask('2027-06-01', '2027-06-01').expect(409)).body.code).toBe(
      'INSUFFICIENT_LEAVE_BALANCE',
    );
    await ask('2026-06-01', '2026-06-19').expect(201); // 2026 still has 16
  });
});

describe('refunds and who counts as a customer', () => {
  const refund = (ref: string, id: string, amount: bigint) => {
    const body = Buffer.from(
      JSON.stringify({
        event: 'refund.processed',
        data: { id, reference: ref, amount: Number(amount), currency: 'NGN' },
      }),
    );
    return P.http
      .post('/webhooks/paystack')
      .set('content-type', 'application/json')
      .set('x-paystack-signature', gateway.sign(body))
      .send(body.toString())
      .expect(200);
  };

  it('come off revenue in the month they happen, and two part refunds make a full one', async () => {
    const admin = await P.staff('super_admin', 'Refund Admin');
    const p = await partner();
    const c = await company('Refund Hunt');
    await owner.query(`UPDATE tenants SET referral_code = $2 WHERE id = $1`, [c.id, p.code]);
    const [year, month] = TODAY.split('-').map(Number);
    const report = async () =>
      (
        await P.get(admin.token, `/admin/finance/settlements?year=${year}&month=${month}`).expect(
          200,
        )
      ).body;
    const inv = (await checkout(c, LOW, 'monthly')).invoice;
    await payRef(inv.reference);
    const total = BigInt(inv.total);
    const before = (await report()).totals;
    const half = total / 2n;
    await refund(inv.reference, `${inv.number}-a`, half);
    await refund(inv.reference, `${inv.number}-a`, half); // told twice
    let now = await report();
    expect(BigInt(now.totals.refundsKobo) - BigInt(before.refundsKobo)).toBe(half);
    expect(BigInt(before.netAmountKobo) - BigInt(now.totals.netAmountKobo)).toBe(half);
    const share = await bucket(p.id, 'pending');
    expect(share).toBeGreaterThan(0n); // only part of it went back so far

    await refund(inv.reference, `${inv.number}-b`, total - half);
    now = await report();
    expect(await bucket(p.id, 'pending')).toBe(0n);
    expect(now.totals.grossAmountKobo).toBe(before.grossAmountKobo);
    expect(BigInt(now.totals.refundsKobo) - BigInt(before.refundsKobo)).toBe(total);
    expect(BigInt(before.partnerAmountKobo) - BigInt(now.totals.partnerAmountKobo)).toBe(share);
    expect(BigInt(before.netAmountKobo) - BigInt(now.totals.netAmountKobo)).toBe(total - share);
    expect(
      now.adjustments.find((a: { invoiceNumber: string }) => a.invoiceNumber === inv.number),
    ).toMatchObject({ refundedKobo: String(total), commissionReturnedKobo: String(share) });
    const csv = await P.get(
      admin.token,
      `/admin/finance/settlements/export.csv?year=${year}&month=${month}`,
    ).expect(200);
    expect(csv.text).toContain(`-${total}`);
    await P.get(admin.token, '/admin/overview').expect(200);
  });

  it('a partner’s customers leave out businesses on Free, and codes match in any letter case', async () => {
    const { PartnerCommissionService } = await import(
      '../src/partners/partner-commission.service.js'
    );
    const { PlatformBulkService } = await import('../src/platform/admin/platform-bulk.service.js');
    const p = await partner();
    const paying = await company('Paying Hunt');
    const gone = await company('Gone Free Hunt');
    await owner.query(`UPDATE tenants SET referral_code = $2 WHERE id = $1`, [paying.id, p.code]);
    await owner.query(`UPDATE tenants SET referral_code = $2 WHERE id = $1`, [
      gone.id,
      p.code.toLowerCase(),
    ]);
    for (const c of [paying, gone]) await payRef(await raise(c, LOW, 'monthly'));
    const commissions = P.app.get(PartnerCommissionService);
    const count = async () => {
      const client = await P.pool.connect();
      try {
        return await commissions.payingCustomers(client as never, p.id);
      } finally {
        client.release();
      }
    };
    expect(await count()).toBe(2);
    await rows(
      gone,
      `UPDATE subscriptions SET plan_version_id = (SELECT v.id FROM plan_versions v JOIN plans p ON p.id = v.plan_id
         WHERE p.tier = 'free' AND v.is_current LIMIT 1), current_period_end = NULL`,
    );
    expect(await count()).toBe(1);
    const list = await P.app.get(PlatformBulkService).partners({ limit: 200, offset: 0 });
    const mine = list.partners.filter((x) => x.code.toUpperCase() === p.code);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ businesses: 2, paying: 2 });
  });
});

describe('dates', () => {
  it('between midnight and 1 a.m. in Nigeria, today is the new day', async () => {
    expect(lagosDate(new Date('2027-02-28T23:30:00Z'))).toBe('2027-03-01');
    const halfPast = new Date(`${TODAY}T23:30:00Z`); // half past midnight in Lagos
    const next = new Date(Date.parse(TODAY) + 86_400_000).toISOString().slice(0, 10);
    const c = await company('Midnight Hunt');
    const e = await employee(c);
    vi.spyOn(P.app.get(Clock), 'now').mockReturnValue(halfPast);
    const l = await P.http.post('/auth/login').send({ email: c.email, password: PASSWORD });
    const r = await P.post(l.body.accessToken, '/hr/attendance/clock-in', {
      employeeId: e.id,
    }).expect(201);
    expect(r.body.workDate).toBe(next);
  });
});
