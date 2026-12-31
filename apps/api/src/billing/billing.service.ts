import { FREE_PLAN_KEY, isNeverExpiringTier } from './plans.js';
import { FreeTierQuotaService } from './free-tier-quota.service.js';
import { ErrorReporter } from '../monitoring/error-reporter.js';
import { randomBytes, randomUUID } from 'node:crypto';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { AuditService } from '../audit/audit.service.js';
import { redact } from '../audit/redact.js';
import { Clock } from '../common/clock.js';
import { DomainError } from '../common/domain-error.js';
import { type Env, ENV } from '../config/env.js';
import { DbService, type Tx } from '../db/db.service.js';
import { Logger } from '../logger/logger.js';
import { EventsService } from '../workflow/events.service.js';
import { EntitlementsService } from '../access/entitlements.service.js';
import { GatewayError, PaymentGateway, type VerifiedTransaction } from './payment-gateway.js';
import {
  addBonus,
  completePromoUse,
  type PromoQuote,
  quotePromo,
  recordPromoUse,
} from './promo.js';
import {
  addMonths,
  effectiveState,
  type Period,
  periodEnd,
  planChange,
  priceFor,
  upgradeDue,
  type SubState,
} from './subscription.logic.js';
import { formatNaira } from '../notifications/format.js';

const fail = (code: string, status: number, msg: string) => new DomainError(code, status, msg);

export interface BillingActor {
  userId: string;
  tenantId: string;
}

interface VersionRow {
  version_id: string;
  plan_id: string;
  key: string;
  name: string;
  tier: string;
  description: string | null;
  user_limit: number | null;
  modules: string[];
  features: Record<string, boolean>;
  monthly_price: string;
  yearly_price: string;
  partner_monthly_price: string;
  partner_yearly_price: string;
}
const VERSION_SQL = `SELECT pv.id AS version_id, p.id AS plan_id, p.key, p.name, p.tier, p.description, p.user_limit, p.modules, p.features,
    pv.monthly_price, pv.yearly_price, pv.partner_monthly_price, pv.partner_yearly_price
  FROM plan_versions pv JOIN plans p ON p.id = pv.plan_id`;
const prices = (v: VersionRow) => ({
  monthly: BigInt(v.monthly_price),
  yearly: BigInt(v.yearly_price),
});
const partnerPrices = (v: VersionRow) => ({
  monthly: BigInt(v.partner_monthly_price),
  yearly: BigInt(v.partner_yearly_price),
});

/** How long `leftMs` of one plan lasts on another, by what a month of each costs. */
function worthOf(
  leftMs: number,
  held: VersionRow,
  heldPeriod: Period,
  bought: VersionRow,
  inv: { billing_period: Period },
): number {
  // in twelfths, so a yearly price and a monthly one compare without rounding
  const yearly = (v: VersionRow, p: Period) =>
    p === 'yearly' ? prices(v).yearly : prices(v).monthly * 12n;
  const now = yearly(bought, inv.billing_period);
  return now > 0n ? Number((BigInt(Math.round(leftMs)) * yearly(held, heldPeriod)) / now) : 0;
}

export const newReference = (tenantId: string) =>
  `bsb-${tenantId}-${randomBytes(6).toString('hex')}`;
export function tenantOfReference(ref: string): string | null {
  const m =
    /^bsb-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-[0-9a-f]{12}$/i.exec(ref);
  return m ? m[1]!.toLowerCase() : null;
}

export type SettleOutcome =
  | { outcome: 'applied'; invoiceId: string }
  | { outcome: 'already_paid' | 'ignored' | 'pending' | 'not_paid'; note?: string }
  | { outcome: 'rejected'; note: string };

@Injectable()
export class BillingService {
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(PaymentGateway) private readonly gateway: PaymentGateway,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(EventsService) private readonly events: EventsService,
    @Inject(EntitlementsService) private readonly entitlements: EntitlementsService,
    @Inject(Clock) private readonly clock: Clock,
    @Inject(Logger) private readonly log: Logger,
    @Inject(ENV) private readonly env: Env,
    @Optional() @Inject(FreeTierQuotaService) private readonly freeQuota?: FreeTierQuotaService,
    @Optional() @Inject(ErrorReporter) private readonly reporter?: ErrorReporter,
  ) {}

  // ================================================================== plans

  async listPlans() {
    const r = await this.db.withoutTenant((tx) =>
      tx.query<VersionRow & { sort_order: number }>(
        `${VERSION_SQL} WHERE pv.is_current AND p.is_active ORDER BY p.sort_order`,
      ),
    );
    return {
      plans: r.rows.map((v) => ({
        key: v.key,
        name: v.name,
        tier: v.tier,
        description: v.description,
        userLimit: v.user_limit,
        modules: v.modules,
        features: v.features,
        monthlyPrice: v.monthly_price,
        yearlyPrice: v.yearly_price,
        yearlySavings: (BigInt(v.monthly_price) * 12n - BigInt(v.yearly_price)).toString(),
        currency: 'NGN',
      })),
    };
  }

  private async currentVersion(tx: Tx, planKey: string): Promise<VersionRow> {
    const r = await tx.query<VersionRow>(
      `${VERSION_SQL} WHERE p.key=$1 AND p.is_active AND pv.is_current`,
      [planKey],
    );
    if (!r.rows[0]) throw fail('PLAN_NOT_FOUND', 404, 'That plan does not exist or is not on sale');
    return r.rows[0];
  }
  private async versionById(tx: Tx, id: string): Promise<VersionRow> {
    return (await tx.query<VersionRow>(`${VERSION_SQL} WHERE pv.id=$1`, [id])).rows[0]!;
  }

  // ============================================================ subscription

  async getSubscription(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const s = (
        await tx.query(
          `SELECT s.*, (SELECT p.tier FROM plan_versions pv JOIN plans p ON p.id = pv.plan_id WHERE pv.id = s.plan_version_id) AS plan_tier FROM subscriptions s`,
        )
      ).rows[0];
      if (!s) throw fail('NO_SUBSCRIPTION', 404, 'This company has no subscription');
      let eff = effectiveState(this.subState(s), this.clock.now());
      // A trial that has ended is on Free Bookkeeping, even before the billing job records the move.
      const trialOver = s.status === 'trialing' && eff.status === 'expired';
      const v = trialOver
        ? await this.currentVersion(tx, FREE_PLAN_KEY)
        : await this.versionById(tx, s.plan_version_id);
      if (trialOver) eff = { status: 'active', readOnly: false, graceEndsAt: null, daysLeft: null };
      const pending = s.pending_plan_version_id
        ? await this.versionById(tx, s.pending_plan_version_id)
        : null;
      return {
        status: eff.status,
        readOnly: eff.readOnly,
        // a lapsed paid plan: everything but billing is paused until it is renewed or changed
        paused:
          !isNeverExpiringTier(v.tier) && (eff.status === 'expired' || eff.status === 'cancelled'),
        trialEnded: trialOver,
        daysLeft: eff.daysLeft,
        graceEndsAt: eff.graceEndsAt,
        plan: {
          key: v.key,
          name: v.name,
          tier: v.tier,
          userLimit: v.user_limit,
          modules: v.modules,
          features: v.features,
        },
        billingPeriod: s.billing_period,
        trialEndsAt: s.trial_ends_at,
        currentPeriodStart: s.current_period_start,
        currentPeriodEnd: s.current_period_end,
        cancelAtPeriodEnd: s.cancel_at_period_end,
        pendingChange: pending && {
          planKey: pending.key,
          planName: pending.name,
          billingPeriod: s.pending_billing_period,
          effectiveAt: s.current_period_end,
        },
        usage: {
          users: await this.entitlements.userCount(tx),
          userLimit: v.user_limit,
          freeTierQuota:
            v.tier === 'free' && this.freeQuota
              ? await this.freeQuota.getQuotaStatusInTx(tx, tenantId)
              : null,
        },
      };
    });
  }

  /** Computes exact module, seat, and usage impact before a business downgrades or switches plans. */
  async getPlanChangeImpact(tenantId: string, planKey: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const s = (
        await tx.query(
          `SELECT s.*, (SELECT p.tier FROM plan_versions pv JOIN plans p ON p.id = pv.plan_id WHERE pv.id = s.plan_version_id) AS plan_tier
             FROM subscriptions s`,
        )
      ).rows[0];
      if (!s) throw fail('NO_SUBSCRIPTION', 404, 'This company has no subscription');

      const [current, target, currentUsers] = await Promise.all([
        this.versionById(tx, s.plan_version_id),
        this.currentVersion(tx, planKey),
        this.entitlements.userCount(tx),
      ]);

      const curMods = new Set(current.modules);
      const nextMods = new Set(target.modules);
      const lostModules = [...curMods].filter((m) => !nextMods.has(m));
      const gainedModules = [...nextMods].filter((m) => !curMods.has(m));
      const usersOverLimit =
        target.user_limit !== null && currentUsers > target.user_limit
          ? currentUsers - target.user_limit
          : 0;
      const usageWarnings =
        target.tier === 'free' && this.freeQuota
          ? await this.freeQuota.getDowngradeToFreeWarnings(tx, tenantId)
          : [];

      return {
        fromPlan: { key: current.key, name: current.name, tier: current.tier },
        toPlan: {
          key: target.key,
          name: target.name,
          tier: target.tier,
          userLimit: target.user_limit,
        },
        lostModules,
        gainedModules,
        currentUsers,
        newUserLimit: target.user_limit,
        usersOverLimit,
        usageWarnings,
      };
    });
  }

  private subState = (s: Record<string, any>): SubState => ({
    status: s.status,
    trialEndsAt: s.trial_ends_at,
    currentPeriodEnd: s.current_period_end,
    graceDays: s.grace_days,
    cancelAtPeriodEnd: s.cancel_at_period_end,
    free: isNeverExpiringTier(s.plan_tier),
  });

  // ============================================================== checkout

  /**
   * What a code would do to a plan's full price, for the checkout page. The amount actually charged is worked out
   * again at checkout (an upgrade cannot use a code).
   */
  async checkPromo(tenantId: string, input: { code: string; planKey: string; period: Period }) {
    return this.db.forTenant(tenantId, async (tx) => {
      const target = await this.currentVersion(tx, input.planKey);
      const price = priceFor(prices(target), input.period);
      const q = await quotePromo(tx, {
        code: input.code,
        planKey: target.key,
        period: input.period,
        price,
        now: this.clock.now(),
      });
      return {
        code: q.promo.code,
        name: q.promo.name,
        description: q.promo.description,
        listPrice: q.listAmount.toString(),
        discount: q.discount.toString(),
        total: q.total.toString(),
        bonusMonths: q.bonusMonths,
        bonusDays: q.bonusDays,
      };
    });
  }

  async checkout(
    a: BillingActor,
    input: { planKey: string; period: Period; promoCode?: string },
    idempotencyKey?: string,
  ) {
    const raised = await this.db.forTenant(a.tenantId, async (tx) => {
      if (idempotencyKey) {
        const again = (
          await tx.query(`SELECT * FROM billing_invoices WHERE idempotency_key=$1`, [
            idempotencyKey,
          ])
        ).rows[0];
        if (again) return { kind: 'replay' as const, invoice: again };
      }
      const sub = (
        await tx.query(
          `SELECT s.*, (SELECT p.tier FROM plan_versions pv JOIN plans p ON p.id = pv.plan_id WHERE pv.id = s.plan_version_id) AS plan_tier FROM subscriptions s FOR UPDATE`,
        )
      ).rows[0];
      if (!sub) throw fail('NO_SUBSCRIPTION', 404, 'This company has no subscription');
      const target = await this.currentVersion(tx, input.planKey);
      const now = this.clock.now();
      const eff = effectiveState(this.subState(sub), now);
      const users = await this.entitlements.userCount(tx);
      if (target.user_limit !== null && users > target.user_limit) {
        throw fail(
          'OVER_PLAN_LIMIT',
          409,
          `This plan allows ${target.user_limit} user${target.user_limit === 1 ? '' : 's'} but you have ${users}. Remove people or choose a larger plan`,
        );
      }

      const current = await this.versionById(tx, sub.plan_version_id);
      const paying =
        eff.status === 'active' && sub.current_period_end !== null && sub.status !== 'trialing';
      let kind: 'initial' | 'renewal' | 'upgrade' | 'period_change';
      let amount: bigint;
      let partner: bigint;

      if (paying) {
        const change = planChange(
          {
            prices: prices(current),
            period: sub.billing_period,
            sameVersion: current.version_id === target.version_id,
          },
          { prices: prices(target), period: input.period },
        );
        if (change.atRenewal) {
          await tx.query(
            `UPDATE subscriptions SET pending_plan_version_id=$1, pending_billing_period=$2, version=version+1, updated_at=$3`,
            [target.version_id, input.period, now.toISOString()],
          );
          await this.audit.record(tx, {
            actorId: a.userId,
            module: 'billing',
            action: 'downgrade_scheduled',
            category: 'financial',
            entityType: 'subscription',
            entityId: sub.id,
            summary: `Change to ${target.name} (${input.period}) scheduled for renewal`,
            changes: {
              plan: { from: current.name, to: target.name },
              period: { from: sub.billing_period, to: input.period },
            },
          });
          return {
            kind: 'scheduled' as const,
            planName: target.name,
            effectiveAt: sub.current_period_end,
          };
        }
        if (change.kind === 'same') {
          kind = 'renewal'; // paying again before the end extends the period
          amount = priceFor(prices(target), input.period);
          partner = priceFor(partnerPrices(target), input.period);
        } else if (change.kind === 'upgrade') {
          if (change.amount === 0n) {
            await tx.query(
              `UPDATE subscriptions SET plan_version_id=$1, pending_plan_version_id=NULL, pending_billing_period=NULL, version=version+1, updated_at=$2`,
              [target.version_id, now.toISOString()],
            );
            await this.audit.record(tx, {
              actorId: a.userId,
              module: 'billing',
              action: 'plan_changed',
              category: 'financial',
              entityType: 'subscription',
              entityId: sub.id,
              summary: `Changed to ${target.name} at no charge`,
              changes: { plan: { from: current.name, to: target.name } },
            });
            return { kind: 'applied' as const, planName: target.name };
          }
          kind = 'upgrade';
          const until = new Date(sub.current_period_end);
          amount = upgradeDue(change.amount, now, until, input.period);
          const gap =
            priceFor(partnerPrices(target), input.period) -
            priceFor(partnerPrices(current), input.period);
          partner = gap > 0n ? upgradeDue(gap, now, until, input.period) : 0n;
        } else {
          kind = 'period_change';
          amount = change.amount;
          partner = priceFor(partnerPrices(target), input.period);
        }
      } else {
        // First payment after a trial, or paying again after a lapse: the full price of what was chosen.
        kind = sub.current_period_end ? 'renewal' : 'initial';
        amount = priceFor(prices(target), input.period);
        partner = priceFor(partnerPrices(target), input.period);
      }

      // A promo code prices the plan itself: not an upgrade's difference, and not a plan that costs nothing.
      let promo: PromoQuote | null = null;
      if (input.promoCode?.trim()) {
        if (kind === 'upgrade')
          throw new DomainError(
            'PROMO_NOT_FOR_UPGRADE',
            422,
            'A promo code applies to a full plan price, not to the difference for an upgrade',
            [{ path: 'promoCode', message: 'Not for upgrades', code: 'PROMO_NOT_FOR_UPGRADE' }],
          );
        if (amount === 0n)
          throw new DomainError(
            'PROMO_NOT_NEEDED',
            422,
            'This plan costs nothing; no code is needed',
            [{ path: 'promoCode', message: 'Not needed', code: 'PROMO_NOT_NEEDED' }],
          );
        promo = await quotePromo(tx, {
          code: input.promoCode,
          planKey: target.key,
          period: input.period,
          price: amount,
          now,
        });
        amount = promo.total;
        if (partner > amount) partner = amount;
      }

      if (amount === 0n && !promo) {
        await tx.query(
          `UPDATE subscriptions
              SET plan_version_id=$1, status='active', billing_period=$2,
                  current_period_start=$3, current_period_end=$4,
                  pending_plan_version_id=NULL, pending_billing_period=NULL,
                  cancel_at_period_end=false, version=version+1, updated_at=$3`,
          [
            target.version_id,
            input.period,
            now.toISOString(),
            // the free plan never runs out, so it has no end
            target.tier === 'free' ? null : periodEnd(now, input.period).toISOString(),
          ],
        );
        await this.audit.record(tx, {
          actorId: a.userId,
          module: 'billing',
          action: 'plan_changed',
          category: 'financial',
          entityType: 'subscription',
          entityId: sub.id,
          summary: `Activated ${target.name} (${input.period}) at no charge`,
          changes: { plan: { from: current.name, to: target.name } },
        });
        return { kind: 'applied' as const, planName: target.name };
      }

      if (current.tier === 'free' && target.tier !== 'free') {
        await tx.query(
          `INSERT INTO upgrade_prompt_events (tenant_id, user_id, area, event_type, plan_key)
           VALUES ($1, $2, 'billing_checkout', 'conversion', $3)`,
          [a.tenantId, a.userId, target.key],
        );
      }
      const number = await this.nextInvoiceNumber(tx);
      const id = randomUUID();
      const reference = newReference(a.tenantId);
      await tx.query(
        `INSERT INTO billing_invoices (id, tenant_id, number, subscription_id, plan_version_id, kind, billing_period, amount, vat, partner_amount, total, currency, status, reference, idempotency_key, created_by, due_at, promo_code, discount_amount, bonus_months, bonus_days)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,0,$9,$8,'NGN','open',$10,$11,$12,$13,$14,$15,$16,$17)`,
        [
          id,
          a.tenantId,
          number,
          sub.id,
          target.version_id,
          kind,
          input.period,
          amount.toString(),
          partner.toString(),
          reference,
          idempotencyKey ?? null,
          a.userId,
          new Date(now.getTime() + 86_400_000).toISOString(),
          promo?.promo.code ?? null,
          (promo?.discount ?? 0n).toString(),
          promo?.bonusMonths ?? 0,
          promo?.bonusDays ?? 0,
        ],
      );
      if (promo) await recordPromoUse(tx, a.tenantId, id, promo);
      await this.audit.record(tx, {
        actorId: a.userId,
        module: 'billing',
        action: 'invoice_raised',
        category: 'financial',
        entityType: 'billing_invoice',
        entityId: id,
        summary: `Invoice ${number} for ${target.name} (${input.period}) raised`,
        changes: { total: { from: null, to: amount.toString() }, kind: { from: null, to: kind } },
      });
      if (amount === 0n) {
        // the code covers the whole price: nothing to pay, so the invoice is settled at once
        const done = await this.apply(
          tx,
          a.tenantId,
          reference,
          {
            status: 'success',
            reference,
            amountKobo: 0n,
            currency: 'NGN',
            paidAt: now,
            providerId: `promo-${id}`,
            channel: 'promo',
          },
          'promo',
        );
        if (done.outcome !== 'applied')
          throw fail('NOT_APPLIED', 409, 'The promo code could not be applied');
        return { kind: 'applied' as const, planName: target.name };
      }
      const email = (await tx.query(`SELECT u.email FROM users u WHERE u.id = $1`, [a.userId]))
        .rows[0]?.email as string;
      return {
        kind: 'invoice' as const,
        id,
        number,
        reference,
        total: amount,
        planName: target.name,
        email,
      };
    });

    if (raised.kind === 'scheduled')
      return {
        scheduled: true as const,
        planName: raised.planName,
        effectiveAt: raised.effectiveAt,
      };
    if (raised.kind === 'applied') return { applied: true as const, planName: raised.planName };
    if (raised.kind === 'replay') {
      const i = raised.invoice;
      return {
        invoice: {
          id: i.id,
          number: i.number,
          total: String(i.total),
          currency: i.currency,
          status: i.status,
          reference: i.reference,
        },
        authorizationUrl: i.authorization_url as string | null,
      };
    }

    // The provider is called after the invoice is saved and the lock released: a slow provider must not hold a database lock.
    try {
      const init = await this.gateway.initialize({
        reference: raised.reference,
        amountKobo: raised.total,
        currency: 'NGN',
        email: raised.email,
        callbackUrl: `${this.env.APP_BASE_URL}/billing/callback`,
        metadata: { tenantId: a.tenantId, invoice: raised.number },
        subaccount: this.env.PAYSTACK_PLATFORM_SUBACCOUNT,
      });
      await this.db.forTenant(a.tenantId, (tx) =>
        tx.query(`UPDATE billing_invoices SET authorization_url=$2 WHERE id=$1`, [
          raised.id,
          init.authorizationUrl,
        ]),
      );
      return {
        invoice: {
          id: raised.id,
          number: raised.number,
          total: raised.total.toString(),
          currency: 'NGN',
          status: 'open',
          reference: raised.reference,
        },
        authorizationUrl: init.authorizationUrl,
      };
    } catch (e) {
      await this.db.forTenant(a.tenantId, (tx) =>
        tx.query(`UPDATE billing_invoices SET status='void' WHERE id=$1 AND status='open'`, [
          raised.id,
        ]),
      );
      this.log.error({ err: e }, 'payment provider could not start a payment');
      throw fail(
        'PAYMENT_UNAVAILABLE',
        502,
        'We could not reach the payment provider. Nothing was charged. Please try again',
      );
    }
  }

  private async nextInvoiceNumber(tx: Tx): Promise<string> {
    const r = await tx.query(
      `UPDATE platform_counters SET value = value + 1 WHERE name='billing_invoice' RETURNING value`,
    );
    return `BSB-${String(r.rows[0].value).padStart(6, '0')}`;
  }

  // ============================================================== settlement

  private readonly settlers: Array<{
    prefix: string;
    run: (ref: string) => Promise<SettleOutcome>;
  }> = [];
  private readonly paymentListeners: Array<
    (ev: {
      tenantId: string;
      paymentId: string;
      grossAmountKobo: bigint;
      referralCode: string | null;
    }) => Promise<unknown>
  > = [];
  registerSettler(prefix: string, run: (ref: string) => Promise<SettleOutcome>) {
    this.settlers.push({ prefix, run });
  }
  registerPaymentListener(
    fn: (ev: {
      tenantId: string;
      paymentId: string;
      grossAmountKobo: bigint;
      referralCode: string | null;
    }) => Promise<unknown>,
  ) {
    this.paymentListeners.push(fn);
  }

  async settle(reference: string): Promise<SettleOutcome> {
    const other = this.settlers.find((x) => reference.startsWith(x.prefix));
    if (other) return other.run(reference);
    const tenantId = tenantOfReference(reference);
    if (!tenantId) return { outcome: 'ignored', note: 'not one of our references' };
    const peek = await this.db.forTenant(
      tenantId,
      async (tx) =>
        (await tx.query(`SELECT status FROM billing_invoices WHERE reference=$1`, [reference]))
          .rows[0],
    );
    if (!peek) return { outcome: 'ignored', note: 'no such invoice' };
    if (peek.status === 'paid') return { outcome: 'already_paid' };
    // a void invoice is still asked about: its payment page can outlive it, and money taken must never be dropped

    const v = await this.gateway.verify(reference); // may throw GatewayError: the caller decides whether to retry
    if (!v) return { outcome: 'ignored', note: 'the provider does not know this reference' };
    if (v.status === 'pending') return { outcome: 'pending' };
    if (v.status !== 'success') return { outcome: 'not_paid', note: v.status };
    let settledEv: {
      tenantId: string;
      paymentId: string;
      grossAmountKobo: bigint;
      referralCode: string | null;
    } | null = null;
    const outcome = await this.db.forTenant(tenantId, async (tx) => {
      const res = await this.apply(tx, tenantId, reference, v, this.gateway.name, (ev) => {
        settledEv = ev;
      });
      return res;
    });
    if (outcome.outcome === 'applied' && settledEv) {
      for (const listener of this.paymentListeners) {
        // a listener (commissions, partner ledgers) must never fail the payment, but its failure must be seen
        await listener(settledEv).catch((e: unknown) => {
          this.log.error({ err: e, tenantId }, 'payment listener failed');
          this.reporter?.capture({
            source: 'api',
            error: e,
            location: 'billing payment listener',
            companyId: tenantId,
          });
        });
      }
    }
    return outcome;
  }

  /** Money arrived that could not be used. Recorded once for each invoice, and shown to staff in monitoring. */
  private async tellStaff(
    tx: Tx,
    tenantId: string,
    invoiceId: string,
    e: {
      action: string;
      summary: string;
      changes: Record<string, { from: unknown; to: unknown }>;
    },
  ) {
    const told = await tx.query(
      `SELECT 1 FROM audit_log WHERE entity_id=$1 AND action=$2 LIMIT 1`,
      [invoiceId, e.action],
    );
    if (told.rowCount) return;
    await this.audit.record(tx, {
      actorType: 'system',
      actorId: null,
      module: 'billing',
      category: 'security',
      entityType: 'billing_invoice',
      entityId: invoiceId,
      ...e,
    });
    this.reporter?.capture({
      source: 'api',
      error: new Error(e.summary),
      location: 'billing payment',
      companyId: tenantId,
    });
  }

  private readonly refundListeners: Array<
    (ev: { tenantId: string; paymentId: string }) => Promise<unknown>
  > = [];
  registerRefundListener(fn: (ev: { tenantId: string; paymentId: string }) => Promise<unknown>) {
    this.refundListeners.push(fn);
  }

  /**
   * The provider has returned a customer's money: it no longer counts as revenue. A full refund, in one go or in parts, also
   * takes back the commission on that payment.
   * The plan is left alone: whether it ends, and what a part refund means, is for staff to decide.
   */
  private async refunded(reference: string, amountKobo: bigint, eventKey: string): Promise<string> {
    const tenantId = tenantOfReference(reference);
    if (!tenantId) return 'ignored';
    const p = await this.db.forTenant(tenantId, async (tx) => {
      const row = (
        await tx.query(
          `SELECT p.id, p.amount, i.id AS invoice_id, i.number FROM billing_payments p
             JOIN billing_invoices i ON i.id = p.invoice_id WHERE i.reference=$1 FOR UPDATE OF i`,
          [reference],
        )
      ).rows[0];
      if (!row) return null;
      const paid = BigInt(row.amount);
      const before = await this.refundedSoFar(tx, row.id);
      // never more than was paid; the same refund told twice is one refund
      const amount = amountKobo < paid - before ? amountKobo : paid - before;
      if (amount > 0n)
        await tx.query(
          `INSERT INTO billing_refunds (id, tenant_id, payment_id, provider_ref, amount, refunded_at)
           VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (provider_ref) DO NOTHING`,
          [
            randomUUID(),
            tenantId,
            row.id,
            `${this.gateway.name}:${eventKey}`,
            amount.toString(),
            this.clock.now().toISOString(),
          ],
        );
      const full = (await this.refundedSoFar(tx, row.id)) >= paid;
      await this.tellStaff(tx, tenantId, row.invoice_id, {
        action: full ? 'payment_refunded' : 'payment_part_refunded',
        summary: full
          ? `Payment for ${row.number} was refunded in full. Check whether the plan should end`
          : `Payment for ${row.number} was refunded in part. Check the plan and any partner commission`,
        changes: { refunded: { from: null, to: amountKobo.toString() } },
      });
      return { id: row.id as string, full };
    });
    if (!p) return 'ignored';
    if (p.full)
      for (const listener of this.refundListeners) await listener({ tenantId, paymentId: p.id });
    return 'refunded';
  }

  private async refundedSoFar(tx: Tx, paymentId: string): Promise<bigint> {
    const r = await tx.query(
      `SELECT COALESCE(SUM(amount), 0)::text AS t FROM billing_refunds WHERE payment_id=$1`,
      [paymentId],
    );
    return BigInt(r.rows[0].t);
  }

  private async apply(
    tx: Tx,
    tenantId: string,
    reference: string,
    v: VerifiedTransaction,
    provider: string = this.gateway.name,
    onApplied?: (ev: {
      tenantId: string;
      paymentId: string;
      grossAmountKobo: bigint;
      referralCode: string | null;
    }) => void,
  ): Promise<SettleOutcome> {
    const inv = (
      await tx.query(`SELECT * FROM billing_invoices WHERE reference=$1 FOR UPDATE`, [reference])
    ).rows[0];
    if (!inv) return { outcome: 'ignored', note: 'no such invoice' };
    if (inv.status === 'paid') return { outcome: 'already_paid' };

    if (
      v.amountKobo !== BigInt(inv.total) ||
      v.currency !== inv.currency ||
      v.reference !== reference
    ) {
      // Wrong amount or currency: money moved but it is not what we billed. Nothing is activated, and a human is told.
      await this.tellStaff(tx, tenantId, inv.id, {
        action: 'payment_mismatch',
        summary: `Payment for ${inv.number} did not match the invoice`,
        changes: {
          expected: { from: null, to: `${inv.total} ${inv.currency}` },
          received: { from: null, to: `${v.amountKobo} ${v.currency}` },
        },
      });
      return { outcome: 'rejected', note: 'amount or currency does not match the invoice' };
    }

    const now = this.clock.now();
    const paidAt = v.paidAt ?? now;
    const sub = (
      await tx.query(
        `SELECT s.*, (SELECT p.tier FROM plan_versions pv JOIN plans p ON p.id = pv.plan_id WHERE pv.id = s.plan_version_id) AS plan_tier FROM subscriptions s WHERE id=$1 FOR UPDATE`,
        [inv.subscription_id],
      )
    ).rows[0];
    const bought = await this.versionById(tx, inv.plan_version_id);
    const held = await this.versionById(tx, sub.plan_version_id);

    // An upgrade is priced for the plan and period held when it was raised. If those have changed since, the
    // amount no longer pays for it: nothing is activated, and staff decide what the money is for.
    if (inv.kind === 'upgrade') {
      const gap =
        priceFor(prices(bought), sub.billing_period) - priceFor(prices(held), sub.billing_period);
      // priced again from the moment it was raised (it falls due a day later), for the time paid for as it is now
      const raisedAt = new Date(new Date(inv.due_at).getTime() - 86_400_000);
      const due = sub.current_period_end
        ? upgradeDue(gap, raisedAt, new Date(sub.current_period_end), inv.billing_period)
        : gap;
      if (sub.billing_period !== inv.billing_period || gap <= 0n || due > BigInt(inv.total)) {
        await tx.query(`UPDATE billing_invoices SET status='void' WHERE id=$1`, [inv.id]);
        await this.tellStaff(tx, tenantId, inv.id, {
          action: 'payment_needs_review',
          summary: `Payment for ${inv.number} was received, but the plan has changed since that upgrade was priced. Refund it or apply it by hand`,
          changes: { received: { from: null, to: `${v.amountKobo} ${v.currency}` } },
        });
        return { outcome: 'rejected', note: 'the plan has changed since this upgrade was priced' };
      }
    }

    const payment = randomUUID();
    await tx.query(
      `INSERT INTO billing_payments (id, tenant_id, invoice_id, provider, provider_ref, amount, currency, method, paid_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        payment,
        tenantId,
        inv.id,
        provider,
        v.providerId,
        inv.total,
        inv.currency,
        v.channel ?? null,
        paidAt.toISOString(),
      ],
    );
    await tx.query(`UPDATE billing_invoices SET status='paid', paid_at=$2 WHERE id=$1`, [
      inv.id,
      paidAt.toISOString(),
    ]);

    let start: Date | null = null;
    let end: Date | null = null;
    if (inv.kind === 'upgrade') {
      await tx.query(
        `UPDATE subscriptions SET plan_version_id=$2, pending_plan_version_id=NULL, pending_billing_period=NULL, version=version+1, updated_at=$3 WHERE id=$1`,
        [sub.id, inv.plan_version_id, now.toISOString()],
      );
    } else {
      // A payment buys time from the day it was paid: for a bank transfer staff record later, that is the
      // transfer's date, not the day it was entered. If paid time was still running on that day (a renewal
      // paid early), the new time follows it, so nothing is lost or doubled.
      const paidUntil =
        sub.status !== 'trialing' && sub.current_period_end
          ? new Date(sub.current_period_end)
          : null;
      const left = paidUntil ? Math.max(0, paidUntil.getTime() - paidAt.getTime()) : 0;
      // the first move from monthly to yearly starts the year at once; a second payment for it adds to it
      const switching = inv.kind === 'period_change' && sub.billing_period !== inv.billing_period;
      const extending = left > 0 && !switching && held.version_id === bought.version_id;
      start = extending ? paidUntil! : paidAt;
      // a promo code's free time comes on top of the period paid for
      end = addBonus(
        periodEnd(start, inv.billing_period),
        Number(inv.bonus_months ?? 0),
        Number(inv.bonus_days ?? 0),
      );
      // two invoices for different plans, both paid: what was left of the first plan counts towards the second, at
      // what each costs, so no money is lost and no dearer plan is had at the cheaper one's price
      if (left > 0 && !switching && !extending)
        end = new Date(end.getTime() + worthOf(left, held, sub.billing_period, bought, inv));
      await tx.query(
        `UPDATE subscriptions SET status='active', plan_version_id=$2, billing_period=$3, current_period_start=$4, current_period_end=$5, cancel_at_period_end=false,
                pending_plan_version_id=NULL, pending_billing_period=NULL, version=version+1, updated_at=$6 WHERE id=$1`,
        [
          sub.id,
          inv.plan_version_id,
          inv.billing_period,
          start.toISOString(),
          end.toISOString(),
          now.toISOString(),
        ],
      );
    }

    // a promo code on this invoice is now used (and a partner's code credits the business to that partner first)
    if (inv.promo_code) await completePromoUse(tx, tenantId, inv.id, now);

    // Partner commissions are tracked per partner profile in agent_commissions / partner_commission_ledger
    // (no flat 1/3 deduction on subscription settlements).
    const referral =
      (await tx.query(`SELECT referral_code FROM tenants WHERE id=$1`, [tenantId])).rows[0]
        ?.referral_code ?? null;
    await tx.query(
      `INSERT INTO settlements (id, tenant_id, payment_id, plan_version_id, amount_paid, partner_amount, net_amount, referral_code) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [randomUUID(), tenantId, payment, inv.plan_version_id, inv.total, '0', inv.total, referral],
    );

    const plan = bought;
    await this.audit.record(tx, {
      actorType: 'system',
      actorId: null,
      module: 'billing',
      action: 'payment_succeeded',
      category: 'financial',
      entityType: 'billing_invoice',
      entityId: inv.id,
      summary: `Payment for ${inv.number} confirmed: ${plan.name} (${inv.billing_period})`,
      changes: { total: { from: null, to: String(inv.total) }, kind: { from: null, to: inv.kind } },
    });
    await this.events.emit(tx, {
      type: 'billing.payment_succeeded',
      aggregateType: 'billing_invoice',
      aggregateId: inv.id,
      payload: {
        number: inv.number,
        total: String(inv.total),
        planName: plan.name,
        billingPeriod: inv.billing_period,
        kind: inv.kind,
        periodEnd: end?.toISOString() ?? sub.current_period_end,
      },
    });
    onApplied?.({
      tenantId,
      paymentId: payment,
      grossAmountKobo: BigInt(inv.total),
      referralCode: referral,
    });
    return { outcome: 'applied', invoiceId: inv.id };
  }

  // =============================================================== webhooks

  async handleWebhook(
    raw: Buffer,
    signature: string | undefined,
    body: unknown,
  ): Promise<{ status: string }> {
    if (!this.gateway.verifyWebhookSignature(raw, signature))
      throw fail('INVALID_SIGNATURE', 401, 'The signature is not valid');
    const event = this.gateway.parseWebhook(body);
    if (!event) return { status: 'ignored' };

    const id = randomUUID();
    const stored = await this.db.withoutTenant(async (tx) => {
      const ins = await tx.query(
        `INSERT INTO payment_provider_events (id, provider, event_key, event_type, payload) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (provider, event_key) DO NOTHING RETURNING id`,
        [id, this.gateway.name, event.eventKey, event.type, JSON.stringify(redact(body))],
      );
      if (ins.rowCount) return { id, repeat: false };
      const prior = (
        await tx.query(
          `SELECT id, status FROM payment_provider_events WHERE provider=$1 AND event_key=$2`,
          [this.gateway.name, event.eventKey],
        )
      ).rows[0];
      return { id: prior.id as string, repeat: true, status: prior.status as string };
    });
    // A delivery already dealt with is acknowledged and left alone. One that crashed half-way is tried again: settling is idempotent.
    if (stored.repeat && ['processed', 'ignored', 'rejected'].includes(stored.status!))
      return { status: 'duplicate' };

    const finish = (status: string, note?: string) =>
      this.db.withoutTenant((tx) =>
        tx.query(
          `UPDATE payment_provider_events SET status=$2, note=$3, processed_at=$4 WHERE id=$1`,
          [stored.id, status, note ?? null, this.clock.now().toISOString()],
        ),
      );
    if (event.type === 'refund.processed' && event.reference && event.amountKobo !== undefined) {
      try {
        const status = await this.refunded(event.reference, event.amountKobo, event.eventKey);
        await finish(status === 'ignored' ? 'ignored' : 'processed', status);
        return { status };
      } catch (e) {
        await finish('failed', e instanceof Error ? e.message.slice(0, 200) : 'error');
        throw e;
      }
    }
    if (event.type !== 'charge.success' || !event.reference) {
      await finish('ignored', 'not a payment confirmation');
      return { status: 'ignored' };
    }
    try {
      const r = await this.settle(event.reference);
      await finish(
        r.outcome === 'rejected'
          ? 'rejected'
          : r.outcome === 'ignored'
            ? 'ignored'
            : r.outcome === 'pending' || r.outcome === 'not_paid'
              ? 'failed' // not final: the provider said "paid" but asking it says otherwise, so a redelivery must be tried again
              : 'processed',
        'note' in r ? r.note : r.outcome,
      );
      return { status: r.outcome };
    } catch (e) {
      await finish('failed', e instanceof Error ? e.message.slice(0, 200) : 'error');
      if (e instanceof GatewayError)
        throw fail(
          'TEMPORARILY_UNAVAILABLE',
          503,
          'Could not confirm the payment right now. Please retry',
        ); // the provider will redeliver
      throw e;
    }
  }

  // ======================================================= cancel and resume

  async cancel(a: BillingActor) {
    await this.db.forTenant(a.tenantId, async (tx) => {
      const sub = (
        await tx.query(
          `SELECT s.*, (SELECT p.tier FROM plan_versions pv JOIN plans p ON p.id = pv.plan_id WHERE pv.id = s.plan_version_id) AS plan_tier FROM subscriptions s FOR UPDATE`,
        )
      ).rows[0];
      const eff = effectiveState(this.subState(sub), this.clock.now());
      if (eff.status !== 'active' || sub.status === 'trialing')
        throw fail(
          'NOT_CANCELLABLE',
          409,
          'Only a paid, running subscription can be cancelled. A trial simply ends',
        );
      if (sub.cancel_at_period_end) return;
      await tx.query(
        `UPDATE subscriptions SET cancel_at_period_end=true, version=version+1, updated_at=$1`,
        [this.clock.now().toISOString()],
      );
      await this.audit.record(tx, {
        actorId: a.userId,
        module: 'billing',
        action: 'cancel_scheduled',
        category: 'financial',
        entityType: 'subscription',
        entityId: sub.id,
        summary: 'Subscription will end at the end of the paid period',
      });
    });
  }

  async resume(a: BillingActor) {
    await this.db.forTenant(a.tenantId, async (tx) => {
      const sub = (
        await tx.query(
          `SELECT s.*, (SELECT p.tier FROM plan_versions pv JOIN plans p ON p.id = pv.plan_id WHERE pv.id = s.plan_version_id) AS plan_tier FROM subscriptions s FOR UPDATE`,
        )
      ).rows[0];
      const eff = effectiveState(this.subState(sub), this.clock.now());
      if (!sub.cancel_at_period_end) return;
      if (eff.status !== 'active')
        throw fail(
          'ALREADY_ENDED',
          409,
          'The subscription has already ended. Choose a plan to start again',
        );
      await tx.query(
        `UPDATE subscriptions SET cancel_at_period_end=false, version=version+1, updated_at=$1`,
        [this.clock.now().toISOString()],
      );
      await this.audit.record(tx, {
        actorId: a.userId,
        module: 'billing',
        action: 'cancel_withdrawn',
        category: 'financial',
        entityType: 'subscription',
        entityId: sub.id,
        summary: 'Cancellation withdrawn',
      });
    });
  }

  // ====================================================== staff-run changes

  private staffAudit(
    tx: Tx,
    staffId: string,
    subId: string,
    action: string,
    summary: string,
    changes?: Record<string, { from: unknown; to: unknown }>,
  ) {
    return this.audit.record(tx, {
      actorType: 'platform_user',
      actorId: staffId,
      module: 'billing',
      action,
      category: 'financial',
      entityType: 'subscription',
      entityId: subId,
      summary,
      changes,
    });
  }

  private async lockSubscription(tx: Tx) {
    const sub = (
      await tx.query(
        `SELECT s.*, (SELECT p.tier FROM plan_versions pv JOIN plans p ON p.id = pv.plan_id WHERE pv.id = s.plan_version_id) AS plan_tier FROM subscriptions s FOR UPDATE`,
      )
    ).rows[0];
    if (!sub) throw fail('NO_SUBSCRIPTION', 404, 'This company has no subscription');
    return sub;
  }

  async staffExtendTrial(staffId: string, tenantId: string, days: number) {
    return this.db.forTenant(tenantId, async (tx) => {
      const sub = await this.lockSubscription(tx);
      if (sub.current_period_end)
        throw fail(
          'NOT_ON_TRIAL',
          409,
          'This business has already paid for a plan, so there is no trial to extend. Grant a free period instead',
        );
      const now = this.clock.now();
      const from = sub.trial_ends_at && sub.trial_ends_at > now ? sub.trial_ends_at : now;
      const ends = new Date(from.getTime() + days * 86_400_000);
      await tx.query(
        `UPDATE subscriptions SET status='trialing', trial_ends_at=$2, version=version+1, updated_at=$3 WHERE id=$1`,
        [sub.id, ends.toISOString(), now.toISOString()],
      );
      await this.staffAudit(
        tx,
        staffId,
        sub.id,
        'trial_extended',
        `Trial extended by ${days} day${days === 1 ? '' : 's'} by Barakah Suite staff`,
        {
          trialEndsAt: { from: sub.trial_ends_at, to: ends.toISOString() },
        },
      );
      return { trialEndsAt: ends };
    });
  }

  /**
   * Free time from Barakah Suite staff. It always starts where what the business already has ends: the paid
   * period, or a trial that is still running (so its remaining days are kept), or today if the plan has
   * already ended. Given either as a number of days or as the day it runs until (Lagos calendar, inclusive).
   */
  async staffGrantFreePeriod(
    staffId: string,
    tenantId: string,
    grant: { days: number } | { months: number } | { until: string },
  ) {
    return this.db.forTenant(tenantId, async (tx) => {
      const sub = await this.lockSubscription(tx);
      const now = this.clock.now();
      const eff = effectiveState(this.subState(sub), now);
      const running =
        eff.status === 'active' && sub.status !== 'trialing' && sub.current_period_end;
      const trialLeft =
        sub.status === 'trialing' && sub.trial_ends_at && new Date(sub.trial_ends_at) > now;
      const from = running
        ? new Date(sub.current_period_end)
        : trialLeft
          ? new Date(sub.trial_ends_at)
          : now;
      const start = running ? new Date(sub.current_period_start) : now;
      // 'until' is the last free day: it runs to the end of that day in Lagos (UTC+1, no summer time)
      const end =
        'until' in grant
          ? new Date(`${grant.until}T23:59:59.999+01:00`)
          : 'months' in grant
            ? addMonths(from, grant.months)
            : new Date(from.getTime() + grant.days * 86_400_000);
      // the day the current plan ends, on the Lagos calendar; the chosen day must come after it
      const fromDay = new Date(from.getTime() + 3_600_000).toISOString().slice(0, 10);
      if (
        Number.isNaN(end.getTime()) ||
        end <= from ||
        ('until' in grant && grant.until <= fromDay)
      )
        throw fail(
          'FREE_UNTIL_TOO_EARLY',
          422,
          `Choose a day after ${fromDay}, when their current plan ends`,
        );
      // in whole calendar days: from the day the plan ends to the chosen last day
      const days =
        'until' in grant
          ? Math.round((Date.parse(grant.until) - Date.parse(fromDay)) / 86_400_000)
          : 'months' in grant
            ? Math.round((end.getTime() - from.getTime()) / 86_400_000)
            : grant.days;
      if (days > 366) throw fail('FREE_TOO_LONG', 422, 'Free time can be at most a year');
      await tx.query(
        `UPDATE subscriptions SET status='active', current_period_start=$2, current_period_end=$3, cancel_at_period_end=false,
                pending_plan_version_id=NULL, pending_billing_period=NULL, version=version+1, updated_at=$4 WHERE id=$1`,
        [sub.id, start.toISOString(), end.toISOString(), now.toISOString()],
      );
      await this.staffAudit(
        tx,
        staffId,
        sub.id,
        'free_period_granted',
        `${days} free day${days === 1 ? '' : 's'} granted by Barakah Suite staff`,
        {
          periodEnd: { from: sub.current_period_end, to: end.toISOString() },
        },
      );
      return { periodEnd: end, from, days };
    });
  }

  /**
   * Staff correcting the paid period by hand, for a record that came out wrong (for example a payment entered
   * before payments counted from their own date). Both days are on the Lagos calendar; the period runs from
   * midday on the first to midday on the second, as a payment recorded for those dates would.
   */
  async staffCorrectPeriod(staffId: string, tenantId: string, fromDay: string, toDay: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const sub = await this.lockSubscription(tx);
      const now = this.clock.now();
      const start = new Date(`${fromDay}T12:00:00+01:00`);
      const end = new Date(`${toDay}T12:00:00+01:00`);
      if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start)
        throw fail('PERIOD_INVALID', 422, 'The end of the paid period must come after its start');
      if (end.getTime() - start.getTime() > 3 * 366 * 86_400_000)
        throw fail('PERIOD_TOO_LONG', 422, 'A paid period can be at most three years');
      if (end.getTime() > now.getTime() + 3 * 366 * 86_400_000)
        throw fail('PERIOD_TOO_FAR', 422, 'The end is too far in the future');
      await tx.query(
        `UPDATE subscriptions SET status='active', current_period_start=$2, current_period_end=$3,
                version=version+1, updated_at=$4 WHERE id=$1`,
        [sub.id, start.toISOString(), end.toISOString(), now.toISOString()],
      );
      await this.staffAudit(
        tx,
        staffId,
        sub.id,
        'paid_period_corrected',
        `Paid period corrected by Barakah Suite staff to ${fromDay} – ${toDay}`,
        {
          periodStart: { from: sub.current_period_start, to: start.toISOString() },
          periodEnd: { from: sub.current_period_end, to: end.toISOString() },
        },
      );
      return {
        start,
        end,
        previous: {
          start: sub.current_period_start ? new Date(sub.current_period_start) : null,
          end: sub.current_period_end ? new Date(sub.current_period_end) : null,
        },
      };
    });
  }

  async staffChangePlan(
    staffId: string,
    tenantId: string,
    planKey: string,
    when: 'now' | 'renewal',
  ) {
    return this.db.forTenant(tenantId, async (tx) => {
      const sub = await this.lockSubscription(tx);
      const target = await this.currentVersion(tx, planKey);
      const current = await this.versionById(tx, sub.plan_version_id);
      const users = await this.entitlements.userCount(tx);
      if (target.user_limit !== null && users > target.user_limit)
        throw fail(
          'OVER_PLAN_LIMIT',
          409,
          `${target.name} allows ${target.user_limit} user${target.user_limit === 1 ? '' : 's'} but this business has ${users}`,
        );
      const now = this.clock.now().toISOString();
      if (when === 'now') {
        await tx.query(
          `UPDATE subscriptions SET plan_version_id=$2, pending_plan_version_id=NULL, pending_billing_period=NULL, version=version+1, updated_at=$3 WHERE id=$1`,
          [sub.id, target.version_id, now],
        );
      } else {
        await tx.query(
          `UPDATE subscriptions SET pending_plan_version_id=$2, pending_billing_period=$3, version=version+1, updated_at=$4 WHERE id=$1`,
          [sub.id, target.version_id, sub.billing_period, now],
        );
      }
      await this.staffAudit(
        tx,
        staffId,
        sub.id,
        when === 'now' ? 'plan_changed' : 'plan_change_scheduled',
        `Plan ${when === 'now' ? 'changed' : 'change scheduled for renewal'} to ${target.name} by Barakah Suite staff`,
        { plan: { from: current.name, to: target.name } },
      );
      return { planName: target.name, from: current.name };
    });
  }

  async staffCancel(staffId: string, tenantId: string, when: 'now' | 'period_end') {
    return this.db.forTenant(tenantId, async (tx) => {
      const sub = await this.lockSubscription(tx);
      const now = this.clock.now();
      const eff = effectiveState(this.subState(sub), now);
      if (eff.status === 'cancelled' || eff.status === 'expired')
        throw fail('ALREADY_ENDED', 409, 'This subscription has already ended');
      const paidAndRunning = eff.status === 'active' && sub.status !== 'trialing';
      if (when === 'period_end' && paidAndRunning) {
        await tx.query(
          `UPDATE subscriptions SET cancel_at_period_end=true, version=version+1, updated_at=$2 WHERE id=$1`,
          [sub.id, now.toISOString()],
        );
      } else {
        await tx.query(
          `UPDATE subscriptions SET status='cancelled', cancel_at_period_end=false, version=version+1, updated_at=$2 WHERE id=$1`,
          [sub.id, now.toISOString()],
        );
      }
      const immediate = !(when === 'period_end' && paidAndRunning);
      await this.staffAudit(
        tx,
        staffId,
        sub.id,
        'cancelled_by_staff',
        immediate
          ? 'Subscription cancelled now by Barakah Suite staff'
          : 'Subscription set to end with the paid period by Barakah Suite staff',
      );
      return { immediate };
    });
  }

  async staffReactivate(staffId: string, tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const sub = await this.lockSubscription(tx);
      const now = this.clock.now();
      const stillPaid = sub.current_period_end && sub.current_period_end > now;
      if (sub.status === 'cancelled' && !stillPaid)
        throw fail(
          'NEEDS_PERIOD',
          409,
          'There is no paid time left. Record a payment or grant a free period to start it again',
        );
      if (sub.status !== 'cancelled' && !sub.cancel_at_period_end)
        throw fail('NOTHING_TO_UNDO', 409, 'This subscription is not cancelled');
      await tx.query(
        `UPDATE subscriptions SET status = CASE WHEN status='cancelled' THEN 'active' ELSE status END, cancel_at_period_end=false, version=version+1, updated_at=$2 WHERE id=$1`,
        [sub.id, now.toISOString()],
      );
      await this.staffAudit(
        tx,
        staffId,
        sub.id,
        'reactivated_by_staff',
        'Cancellation undone by Barakah Suite staff',
      );
    });
  }

  async staffRecordOfflinePayment(
    staffId: string,
    tenantId: string,
    input: {
      planKey: string;
      period: Period;
      amountKobo?: bigint;
      bankReference: string;
      paidAt?: Date;
      promoCode?: string;
    },
  ) {
    if (input.promoCode && input.amountKobo !== undefined)
      throw fail(
        'PROMO_WITH_AMOUNT',
        422,
        'Give either a promo code or the amount paid, not both: the code works out the amount',
      );
    try {
      let settledEv: {
        tenantId: string;
        paymentId: string;
        grossAmountKobo: bigint;
        referralCode: string | null;
      } | null = null;
      const result = await this.db.forTenant(tenantId, async (tx) => {
        const sub = await this.lockSubscription(tx);
        const target = await this.currentVersion(tx, input.planKey);
        const now = this.clock.now();
        const list = priceFor(prices(target), input.period);
        const promo = input.promoCode
          ? await quotePromo(tx, {
              code: input.promoCode,
              planKey: target.key,
              period: input.period,
              price: list,
              now,
            })
          : null;
        const amount = promo ? promo.total : (input.amountKobo ?? list);
        const partner = (() => {
          const p = priceFor(partnerPrices(target), input.period);
          return p > amount ? amount : p;
        })();
        const number = await this.nextInvoiceNumber(tx);
        const id = randomUUID();
        const reference = newReference(tenantId);
        await tx.query(
          `INSERT INTO billing_invoices (id, tenant_id, number, subscription_id, plan_version_id, kind, billing_period, amount, vat, partner_amount, total, currency, status, reference, created_by, due_at, promo_code, discount_amount, bonus_months, bonus_days)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,0,$9,$8,'NGN','open',$10,NULL,$11,$12,$13,$14,$15)`,
          [
            id,
            tenantId,
            number,
            sub.id,
            target.version_id,
            sub.current_period_end ? 'renewal' : 'initial',
            input.period,
            amount.toString(),
            partner.toString(),
            reference,
            now.toISOString(),
            promo?.promo.code ?? null,
            (promo?.discount ?? 0n).toString(),
            promo?.bonusMonths ?? 0,
            promo?.bonusDays ?? 0,
          ],
        );
        if (promo) await recordPromoUse(tx, tenantId, id, promo);
        const out = await this.apply(
          tx,
          tenantId,
          reference,
          {
            status: 'success',
            reference,
            amountKobo: amount,
            currency: 'NGN',
            paidAt: input.paidAt ?? now,
            providerId: `offline-${input.bankReference}`,
            channel: 'bank_transfer',
          },
          'offline',
          (ev) => {
            settledEv = ev;
          },
        );
        if (out.outcome !== 'applied')
          throw fail('NOT_APPLIED', 409, 'The payment could not be applied');
        await this.staffAudit(
          tx,
          staffId,
          sub.id,
          'offline_payment_recorded',
          `Payment of ${formatNaira(amount)} recorded by Barakah Suite staff (${number}, bank transfer)`,
          {
            plan: { from: null, to: target.name },
            total: { from: null, to: amount.toString() },
          },
        );
        const after = (
          await tx.query(`SELECT current_period_end FROM subscriptions WHERE id=$1`, [sub.id])
        ).rows[0];
        return {
          invoiceNumber: number,
          total: amount.toString(),
          planName: target.name,
          periodEnd: after.current_period_end as Date,
          differsFromListPrice: amount !== list,
        };
      });
      if (settledEv) {
        for (const listener of this.paymentListeners) {
          await listener(settledEv).catch((e: unknown) => {
            this.log.error({ err: e, tenantId }, 'offline payment listener failed');
            this.reporter?.capture({
              source: 'api',
              error: e,
              location: 'billing offline payment listener',
              companyId: tenantId,
            });
          });
        }
      }
      return result;
    } catch (e) {
      if ((e as { code?: string }).code === '23505')
        throw fail(
          'DUPLICATE_PAYMENT',
          409,
          'A payment with that bank reference has already been recorded',
        );
      throw e;
    }
  }

  // ============================================================== invoices

  async listInvoices(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const r = await tx.query(
        `SELECT i.id, i.number, i.kind, i.billing_period, i.total, i.currency, i.status, i.created_at, i.paid_at, p.name AS plan_name FROM billing_invoices i JOIN plan_versions pv ON pv.id=i.plan_version_id JOIN plans p ON p.id=pv.plan_id WHERE i.status <> 'void' OR i.created_at > now() - interval '30 days' ORDER BY i.created_at DESC LIMIT 100`,
      );
      return {
        invoices: r.rows.map((x) => ({
          id: x.id,
          number: x.number,
          kind: x.kind,
          billingPeriod: x.billing_period,
          total: String(x.total),
          currency: x.currency,
          status: x.status,
          plan: x.plan_name,
          createdAt: x.created_at,
          paidAt: x.paid_at,
        })),
      };
    });
  }

  async getInvoice(tenantId: string, id: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const x = (
        await tx.query(
          `SELECT i.*, p.name AS plan_name, pay.provider, pay.method, pay.paid_at AS pay_paid_at FROM billing_invoices i JOIN plan_versions pv ON pv.id=i.plan_version_id JOIN plans p ON p.id=pv.plan_id LEFT JOIN billing_payments pay ON pay.invoice_id=i.id WHERE i.id=$1`,
          [id],
        )
      ).rows[0];
      if (!x) throw fail('INVOICE_NOT_FOUND', 404, 'Invoice not found');
      const co = (await tx.query(`SELECT name FROM tenants WHERE id=$1`, [tenantId])).rows[0];
      return {
        id: x.id,
        number: x.number,
        company: co.name,
        plan: x.plan_name,
        kind: x.kind,
        billingPeriod: x.billing_period,
        amount: String(x.amount),
        vat: String(x.vat),
        total: String(x.total),
        currency: x.currency,
        status: x.status,
        createdAt: x.created_at,
        paidAt: x.paid_at,
        payment: x.provider
          ? { provider: x.provider, method: x.method, paidAt: x.pay_paid_at }
          : null,
        authorizationUrl: x.status === 'open' ? x.authorization_url : null,
      };
    });
  }
}
