import { randomBytes, randomUUID } from 'node:crypto';
import {
  Inject,
  Injectable,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import type { VendorSubscriptionStatus, VendorTier } from '@barakah/contracts';
import { AuditService } from '../audit/audit.service.js';
import { BillingService, type SettleOutcome } from '../billing/billing.service.js';
import { GatewayError, PaymentGateway } from '../billing/payment-gateway.js';
import { Clock } from '../common/clock.js';
import { DomainError } from '../common/domain-error.js';
import { type Env, ENV } from '../config/env.js';
import { DbService, type Tx } from '../db/db.service.js';
import { Logger } from '../logger/logger.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { membersWithPermission, userById } from '../notifications/recipients.js';
import { WorkerDbService } from '../notifications/worker-db.service.js';
import {
  calculateVendorSubscriptionPrice,
  evaluateVendorSubscriptionStatus,
  paidPeriodStart,
  profileStatusFor,
  vendorReminderDue,
} from './vendor-logic.js';
import { startVendorTrial } from './vendor-trial.js';

const fail = (code: string, status: number, msg: string) => new DomainError(code, status, msg);
const PREFIX = 'vsp-';
const PERIOD_DAYS = 30;
const DAY_MS = 86_400_000;
const MAX_ATTEMPTS_PER_HOUR = 10;
const RECONCILE_AFTER_MS = 15 * 60_000; // give the webhook time to arrive first
const EVERY_MS = 60 * 60_000;
const FIRST_RUN_MS = 45_000;
/** who may pay for the vendor plan, and is told when it ends */
const PAYER_PERMISSION = 'org:settings:edit';

const newReference = (tenantId: string) => `${PREFIX}${tenantId}-${randomBytes(6).toString('hex')}`;
const tenantOf = (ref: string): string | null =>
  /^vsp-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-[0-9a-f]{12}$/i
    .exec(ref)?.[1]
    ?.toLowerCase() ?? null;
const gatewayDown = () =>
  fail(
    'TEMPORARILY_UNAVAILABLE',
    503,
    'The payment service is not available right now. Please try again shortly',
  );
const naira = (kobo: bigint | string) =>
  `₦${(Number(BigInt(kobo)) / 100).toLocaleString('en-NG', { maximumFractionDigits: 2 })}`;

export interface VendorPlanTickResult {
  changed: number;
  reminded: number;
  reconciled: number;
  trialsStarted: number;
}

/**
 * Paying for a vendor plan. A tier becomes active only when the payment provider confirms the payment (by its
 * webhook, through BillingService, or when the vendor returns from the payment page), and a background job moves
 * plans whose period has ended to their grace period and then off the Vendor Network.
 */
@Injectable()
export class VendorBillingService implements OnModuleInit, OnApplicationBootstrap, OnModuleDestroy {
  private timer?: NodeJS.Timeout;
  private first?: NodeJS.Timeout;
  private running = false;

  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(WorkerDbService) private readonly worker: WorkerDbService,
    @Inject(PaymentGateway) private readonly gateway: PaymentGateway,
    @Inject(BillingService) private readonly billing: BillingService,
    @Inject(NotificationsService) private readonly notify: NotificationsService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(Clock) private readonly clock: Clock,
    @Inject(ENV) private readonly env: Env,
    @Inject(Logger) private readonly log: Logger,
  ) {}

  onModuleInit() {
    this.billing.registerSettler(PREFIX, (ref) => this.settle(ref));
  }
  onApplicationBootstrap(): void {
    if (this.env.JOBS_ENABLED !== 'true' || !this.worker.enabled) return;
    const run = () =>
      void this.tick().catch((err) => this.log.error({ err }, 'vendor plan job failed'));
    this.first = setTimeout(run, FIRST_RUN_MS);
    this.timer = setInterval(run, EVERY_MS);
  }
  onModuleDestroy(): void {
    if (this.first) clearTimeout(this.first);
    if (this.timer) clearInterval(this.timer);
  }

  // ------------------------------------------------------------ paying

  async checkout(a: { tenantId: string; userId: string }, tier: VendorTier) {
    const reference = newReference(a.tenantId);
    const started = await this.db.forTenant(a.tenantId, async (tx) => {
      const vp = (
        await tx.query(`SELECT id FROM vendor_profiles WHERE tenant_id = $1`, [a.tenantId])
      ).rows[0];
      if (!vp) throw fail('NOT_FOUND', 404, 'Set up your vendor profile first');
      const payer = await userById(tx, a.userId);
      if (!payer) throw fail('FORBIDDEN', 403, 'Not allowed');
      const recent = (
        await tx.query(
          `SELECT count(*)::int AS n FROM vendor_subscription_payments WHERE created_at > $1`,
          [new Date(this.clock.now().getTime() - 3_600_000).toISOString()],
        )
      ).rows[0].n as number;
      if (recent >= MAX_ATTEMPTS_PER_HOUR)
        throw fail(
          'TOO_MANY_ATTEMPTS',
          429,
          'Too many attempts. Please wait a little and try again',
        );
      const price = await this.priceFor(tx, tier);
      await tx.query(
        `INSERT INTO vendor_subscription_payments (id, tenant_id, tier, reference, amount, discount_bps, payer_email, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [
          randomUUID(),
          a.tenantId,
          tier,
          reference,
          price.netPriceKobo.toString(),
          price.discountBps,
          payer.email,
          a.userId,
        ],
      );
      return { amount: price.netPriceKobo, email: payer.email };
    });
    try {
      const r = await this.gateway.initialize({
        reference,
        amountKobo: started.amount,
        currency: 'NGN',
        email: started.email,
        callbackUrl: `${this.env.APP_BASE_URL}/vendor`,
        metadata: { kind: 'vendor_subscription', tier },
        subaccount: this.env.PAYSTACK_PLATFORM_SUBACCOUNT,
      });
      return { authorizationUrl: r.authorizationUrl, reference };
    } catch (e) {
      await this.db.forTenant(a.tenantId, (tx) =>
        tx.query(
          `UPDATE vendor_subscription_payments SET status='failed', note='could not start' WHERE reference=$1`,
          [reference],
        ),
      );
      if (e instanceof GatewayError) throw gatewayDown();
      throw e;
    }
  }

  /** The vendor is back from the payment page: settle now, so the plan shows as paid straight away. */
  async confirm(tenantId: string, reference: string) {
    if (tenantOf(reference) !== tenantId) return { outcome: 'ignored' as const };
    try {
      const r = await this.settle(reference);
      return { outcome: r.outcome };
    } catch (e) {
      if (e instanceof GatewayError) return { outcome: 'pending' as const };
      throw e;
    }
  }

  async settle(reference: string): Promise<SettleOutcome> {
    const tenantId = tenantOf(reference);
    if (!tenantId) return { outcome: 'ignored', note: 'not one of our references' };
    const peek = await this.db.forTenant(
      tenantId,
      async (tx) =>
        (
          await tx.query(`SELECT status FROM vendor_subscription_payments WHERE reference=$1`, [
            reference,
          ])
        ).rows[0],
    );
    if (!peek) return { outcome: 'ignored', note: 'no such payment' };
    if (peek.status === 'paid') return { outcome: 'already_paid' };
    if (peek.status === 'rejected') return { outcome: 'ignored', note: 'payment was rejected' };
    const v = await this.gateway.verify(reference); // a GatewayError here is for the caller to retry
    if (!v) return { outcome: 'ignored', note: 'the provider does not know this reference' };
    if (v.status === 'pending') return { outcome: 'pending' };
    if (v.status !== 'success') {
      await this.db.forTenant(tenantId, (tx) =>
        tx.query(
          `UPDATE vendor_subscription_payments SET status='failed', note=$2 WHERE reference=$1 AND status='pending'`,
          [reference, v.status],
        ),
      );
      return { outcome: 'not_paid', note: v.status };
    }
    return this.db.forTenant(tenantId, async (tx) => {
      const p = (
        await tx.query(`SELECT * FROM vendor_subscription_payments WHERE reference=$1 FOR UPDATE`, [
          reference,
        ])
      ).rows[0];
      if (!p) return { outcome: 'ignored', note: 'no such payment' } as SettleOutcome;
      if (p.status === 'paid') return { outcome: 'already_paid' } as SettleOutcome;
      if (
        v.amountKobo !== BigInt(p.amount) ||
        v.currency !== p.currency ||
        v.reference !== reference
      ) {
        await tx.query(
          `UPDATE vendor_subscription_payments SET status='rejected', note='amount or currency did not match' WHERE id=$1`,
          [p.id],
        );
        await this.audit.record(tx, {
          actorType: 'system',
          actorId: null,
          module: 'billing',
          action: 'vendor_payment_mismatch',
          category: 'security',
          entityType: 'vendor_subscription_payment',
          entityId: p.id,
          summary: 'A vendor plan payment did not match what was asked for, and was not applied',
          changes: {
            expected: { from: null, to: `${p.amount} ${p.currency}` },
            received: { from: null, to: `${v.amountKobo} ${v.currency}` },
          },
        });
        return { outcome: 'rejected', note: 'amount or currency does not match' } as SettleOutcome;
      }
      await this.applyPaidPeriod(tx, tenantId, p.tier as VendorTier, {
        paymentId: p.id as string,
        reference,
        providerRef: v.providerId,
        amount: BigInt(p.amount),
        discountBps: p.discount_bps as number,
      });
      return { outcome: 'applied', invoiceId: p.id } as SettleOutcome;
    });
  }

  private async applyPaidPeriod(
    tx: Tx,
    tenantId: string,
    tier: VendorTier,
    pay: {
      paymentId: string;
      reference: string;
      providerRef: string;
      amount: bigint;
      discountBps: number;
    },
  ) {
    const now = this.clock.now();
    const plan = (
      await tx.query(
        `SELECT monthly_price_kobo::text AS price, grace_period_days FROM vendor_subscription_plans WHERE tier=$1`,
        [tier],
      )
    ).rows[0];
    const graceDays = (plan?.grace_period_days as number | undefined) ?? 7;
    const cur = (
      await tx.query(
        `SELECT tier, status, current_period_end FROM vendor_subscriptions WHERE tenant_id=$1 FOR UPDATE`,
        [tenantId],
      )
    ).rows[0];
    const start = paidPeriodStart({
      now,
      tier,
      current: cur
        ? {
            status: cur.status as VendorSubscriptionStatus,
            tier: cur.tier as VendorTier,
            periodEnd: new Date(cur.current_period_end),
          }
        : null,
    });
    const end = new Date(start.getTime() + PERIOD_DAYS * DAY_MS);
    const graceEnd = new Date(end.getTime() + graceDays * DAY_MS);
    await tx.query(
      `INSERT INTO vendor_subscriptions (
         tenant_id, tier, status, base_price_kobo, discount_bps, net_price_kobo,
         current_period_start, current_period_end, grace_ends_at, last_payment_ref
       ) VALUES ($1,$2,'active',$3::bigint,$4,$5::bigint,$6,$7,$8,$9)
       ON CONFLICT (tenant_id) DO UPDATE SET
         tier = EXCLUDED.tier, status = 'active', base_price_kobo = EXCLUDED.base_price_kobo,
         discount_bps = EXCLUDED.discount_bps, net_price_kobo = EXCLUDED.net_price_kobo,
         current_period_start = EXCLUDED.current_period_start, current_period_end = EXCLUDED.current_period_end,
         grace_ends_at = EXCLUDED.grace_ends_at, last_payment_ref = EXCLUDED.last_payment_ref, updated_at = now()`,
      [
        tenantId,
        tier,
        (plan?.price as string | undefined) ?? pay.amount.toString(),
        pay.discountBps,
        pay.amount.toString(),
        start.toISOString(),
        end.toISOString(),
        graceEnd.toISOString(),
        pay.providerRef,
      ],
    );
    await tx.query(
      `UPDATE vendor_profiles
          SET tier=$2, subscription_status='active', subscription_ends_at=$3, grace_ends_at=$4,
              erp_discount_applied=$5, updated_at=now()
        WHERE tenant_id=$1`,
      [tenantId, tier, end.toISOString(), graceEnd.toISOString(), pay.discountBps > 0],
    );
    await tx.query(
      `UPDATE vendor_subscription_payments SET status='paid', provider_ref=$2, settled_at=$3 WHERE id=$1`,
      [pay.paymentId, pay.providerRef, now.toISOString()],
    );
    await this.audit.record(tx, {
      actorType: 'system',
      actorId: null,
      module: 'billing',
      action: 'vendor.subscription_paid',
      category: 'financial',
      entityType: 'vendor_subscription_payment',
      entityId: pay.paymentId,
      summary: `Vendor plan (${tier}) paid until ${end.toISOString().slice(0, 10)}`,
      changes: {
        tier: { from: (cur?.tier as string | undefined) ?? null, to: tier },
        amount: { from: null, to: pay.amount.toString() },
      },
    });
  }

  private async priceFor(tx: Tx, tier: VendorTier) {
    const plan = (
      await tx.query(
        `SELECT monthly_price_kobo::text AS price, erp_discount_bps FROM vendor_subscription_plans WHERE tier=$1`,
        [tier],
      )
    ).rows[0];
    if (!plan) throw fail('NOT_FOUND', 404, 'Vendor plan not found');
    const erp =
      ((await tx.query(`SELECT 1 FROM subscriptions WHERE status IN ('active','trialing') LIMIT 1`))
        .rowCount ?? 0) > 0;
    return calculateVendorSubscriptionPrice({
      basePriceKobo: BigInt(plan.price as string),
      hasActiveErpSubscription: erp,
      erpDiscountBps: plan.erp_discount_bps as number,
    });
  }

  // ------------------------------------------------------------ the plan's life

  /** Moves ended plans to grace and then off the Vendor Network, and reminds vendors shortly before. */
  async tick(): Promise<VendorPlanTickResult> {
    const out: VendorPlanTickResult = { changed: 0, reminded: 0, reconciled: 0, trialsStarted: 0 };
    if (this.running || !this.worker.enabled) return out;
    this.running = true;
    try {
      const now = this.clock.now();
      out.reconciled = await this.reconcile(now);
      out.trialsStarted = await this.startMissingTrials();
      const soon = new Date(now.getTime() + 3 * DAY_MS).toISOString();
      const tenants = await this.worker.run(async (tx) =>
        (
          await tx.query(
            `SELECT tenant_id FROM vendor_subscriptions
              WHERE status IN ('trialing','active','grace') AND current_period_end <= $1`,
            [soon],
          )
        ).rows.map((r) => r.tenant_id as string),
      );
      for (const tenantId of tenants) {
        try {
          const r = await this.db.forTenant(tenantId, (tx) => this.advance(tx, tenantId, now));
          out.changed += r.changed ? 1 : 0;
          out.reminded += r.reminded ? 1 : 0;
        } catch (err) {
          // one company's problem never stops the others
          this.log.error({ err, tenantId }, 'vendor plan update failed');
        }
      }
      return out;
    } finally {
      this.running = false;
    }
  }

  /**
   * Payments the provider never told us about (no webhook, and the vendor did not come back to the app): asked
   * about directly, from a few minutes after they started until a week later.
   */
  private async reconcile(now: Date): Promise<number> {
    const refs = await this.worker.run(async (tx) =>
      (
        await tx.query(
          `SELECT reference FROM vendor_subscription_payments
            WHERE status = 'pending' AND created_at < $1 AND created_at > $2
            ORDER BY created_at LIMIT 100`,
          [
            new Date(now.getTime() - RECONCILE_AFTER_MS).toISOString(),
            new Date(now.getTime() - 7 * DAY_MS).toISOString(),
          ],
        )
      ).rows.map((r) => r.reference as string),
    );
    let applied = 0;
    for (const ref of refs) {
      try {
        if ((await this.settle(ref)).outcome === 'applied') applied++;
      } catch (err) {
        this.log.warn({ err, reference: ref }, 'vendor payment check failed; tried again later');
      }
    }
    return applied;
  }

  /** Vendor profiles made before vendor plans were paid for, with no plan at all: their trial starts now. */
  private async startMissingTrials(): Promise<number> {
    const tenants = await this.worker.run(async (tx) =>
      (
        await tx.query(
          `SELECT vp.tenant_id FROM vendor_profiles vp
            WHERE NOT EXISTS (SELECT 1 FROM vendor_subscriptions vs WHERE vs.tenant_id = vp.tenant_id)
            LIMIT 500`,
        )
      ).rows.map((r) => r.tenant_id as string),
    );
    let started = 0;
    for (const tenantId of tenants) {
      try {
        const tier = await this.db.forTenant(tenantId, async (tx) => {
          const vp = (
            await tx.query(`SELECT tier FROM vendor_profiles WHERE tenant_id = $1`, [tenantId])
          ).rows[0];
          return vp && (await startVendorTrial(tx, tenantId, vp.tier as VendorTier));
        });
        if (tier) started++;
      } catch (err) {
        this.log.error({ err, tenantId }, 'vendor trial could not start');
      }
    }
    return started;
  }

  private async advance(tx: Tx, tenantId: string, now: Date) {
    const s = (
      await tx.query(
        `SELECT id, tier, status, net_price_kobo::text AS price, current_period_end, grace_ends_at, reminded_for
           FROM vendor_subscriptions WHERE tenant_id=$1 FOR UPDATE`,
        [tenantId],
      )
    ).rows[0];
    if (!s) return { changed: false, reminded: false };
    const periodEnd = new Date(s.current_period_end);
    const status = s.status as VendorSubscriptionStatus;
    const next = evaluateVendorSubscriptionStatus({
      periodEndIso: periodEnd.toISOString(),
      graceEndsAtIso: s.grace_ends_at ? new Date(s.grace_ends_at).toISOString() : null,
      asOfIso: now.toISOString(),
      trial: status === 'trialing',
    });
    const price = naira(s.price as string);
    let changed = false;
    let reminded = false;
    if (next !== status && status !== 'expired') {
      await tx.query(`UPDATE vendor_subscriptions SET status=$2, updated_at=now() WHERE id=$1`, [
        s.id,
        next,
      ]);
      await tx.query(
        `UPDATE vendor_profiles SET subscription_status=$2, updated_at=now() WHERE tenant_id=$1`,
        [tenantId, profileStatusFor(next)],
      );
      changed = true;
      if (next === 'grace')
        await this.tell(tx, tenantId, {
          title:
            status === 'trialing' ? 'Your vendor trial has ended' : 'Your vendor plan has ended',
          body: `Pay ${price} within ${this.daysUntil(s.grace_ends_at, now)} days to keep your listing on the Vendor Network.`,
        });
      if (next === 'expired')
        await this.tell(tx, tenantId, {
          title: 'Your vendor listing is hidden',
          body: `Your vendor plan was not paid, so buyers can no longer find you. Pay ${price} to list again.`,
        });
    } else if (
      (next === 'trialing' || next === 'active') &&
      vendorReminderDue(periodEnd, now, s.reminded_for ? new Date(s.reminded_for) : null)
    ) {
      await tx.query(`UPDATE vendor_subscriptions SET reminded_for=$2 WHERE id=$1`, [
        s.id,
        periodEnd.toISOString(),
      ]);
      const days = this.daysUntil(periodEnd, now);
      await this.tell(tx, tenantId, {
        title:
          next === 'trialing'
            ? `Your vendor trial ends in ${days} day${days === 1 ? '' : 's'}`
            : `Your vendor plan ends in ${days} day${days === 1 ? '' : 's'}`,
        body: `Pay ${price} to stay listed on the Vendor Network.`,
      });
      reminded = true;
    }
    return { changed, reminded };
  }

  private daysUntil(when: string | Date, now: Date) {
    return Math.max(1, Math.ceil((new Date(when).getTime() - now.getTime()) / DAY_MS));
  }

  private async tell(tx: Tx, tenantId: string, m: { title: string; body: string }): Promise<void> {
    for (const r of await membersWithPermission(tx, PAYER_PERMISSION))
      await this.notify.create(tx, tenantId, {
        userId: r.userId,
        email: r.email,
        category: 'billing',
        title: m.title,
        body: m.body,
        link: '/vendor?tab=subscription',
      });
  }
}
