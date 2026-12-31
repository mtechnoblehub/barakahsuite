import { Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { PlatformDbService, type PTx } from '../platform/admin/platform-db.service.js';
import { partnerBalances, type PartnerBalances, reverseCommission } from './partner-ledger.js';

export type PartnerTier = 'registered' | 'bronze' | 'silver' | 'gold' | 'platinum' | 'elite';

export interface CommissionRateSchedule {
  id: string;
  version: number;
  category: string;
  l1Year1Bps: number;
  l1LaterBps: number;
  l2Year1Bps: number;
  l2LaterBps: number;
  l2Base: 'l1_commission' | 'subscription_revenue';
}

/**
 * Tier boundaries per Section 05 of the Revamped Partner Programme:
 * 0 = Registered, 1-10 = Bronze, 11-25 = Silver, 26-50 = Gold, 51-100 = Platinum, 101+ = Elite.
 */
export function computePartnerTier(activePayingCustomers: number): PartnerTier {
  if (activePayingCustomers >= 101) return 'elite';
  if (activePayingCustomers >= 51) return 'platinum';
  if (activePayingCustomers >= 26) return 'gold';
  if (activePayingCustomers >= 11) return 'silver';
  if (activePayingCustomers >= 1) return 'bronze';
  return 'registered';
}

/**
 * Pure L1 + L2 commission math in integer kobo (round half-up).
 */
export function calculatePartnerCommissions(input: {
  grossAmountKobo: bigint;
  isFirstYear: boolean;
  rate: Pick<
    CommissionRateSchedule,
    'l1Year1Bps' | 'l1LaterBps' | 'l2Year1Bps' | 'l2LaterBps' | 'l2Base'
  >;
  hasRecruiter: boolean;
}): {
  l1Bps: number;
  l1AmountKobo: bigint;
  l2Bps: number;
  l2AmountKobo: bigint;
} {
  const l1Bps = input.isFirstYear ? input.rate.l1Year1Bps : input.rate.l1LaterBps;
  const l1AmountKobo = (input.grossAmountKobo * BigInt(l1Bps) + 5000n) / 10000n;
  if (!input.hasRecruiter) {
    return { l1Bps, l1AmountKobo, l2Bps: 0, l2AmountKobo: 0n };
  }
  const l2Bps = input.isFirstYear ? input.rate.l2Year1Bps : input.rate.l2LaterBps;
  const l2BaseAmount =
    input.rate.l2Base === 'subscription_revenue' ? input.grossAmountKobo : l1AmountKobo;
  const l2AmountKobo = (l2BaseAmount * BigInt(l2Bps) + 5000n) / 10000n;
  return { l1Bps, l1AmountKobo, l2Bps, l2AmountKobo };
}

@Injectable()
export class PartnerCommissionService {
  constructor(@Inject(PlatformDbService) private readonly db: PlatformDbService) {}

  async activeRateForCategory(tx: PTx, category: string): Promise<CommissionRateSchedule> {
    const { rows } = await tx.query<{
      id: string;
      version: number;
      category: string;
      l1_year1_bps: number;
      l1_later_bps: number;
      l2_year1_bps: number;
      l2_later_bps: number;
      l2_base: 'l1_commission' | 'subscription_revenue';
    }>(
      `SELECT id, version, category, l1_year1_bps, l1_later_bps, l2_year1_bps, l2_later_bps, l2_base
         FROM partner_commission_rates
        WHERE category IN ($1, 'all')
          AND effective_from <= now()
        ORDER BY CASE WHEN category = $1 THEN 0 ELSE 1 END, effective_from DESC, version DESC
        LIMIT 1`,
      [category],
    );
    const r = rows[0];
    if (r) {
      return {
        id: r.id,
        version: r.version,
        category: r.category,
        l1Year1Bps: r.l1_year1_bps,
        l1LaterBps: r.l1_later_bps,
        l2Year1Bps: r.l2_year1_bps,
        l2LaterBps: r.l2_later_bps,
        l2Base: r.l2_base,
      };
    }
    return {
      id: '',
      version: 1,
      category: 'all',
      l1Year1Bps: 1000,
      l1LaterBps: 500,
      l2Year1Bps: 300,
      l2LaterBps: 150,
      l2Base: 'l1_commission',
    };
  }

  /**
   * Computes balances from the append-only partner_commission_ledger.
   * For legacy pre-ledger agents that have rows only in agent_commissions / agent_payouts,
   * falls back cleanly so existing data is never lost.
   */
  getBalances(tx: PTx, partnerId: string): Promise<PartnerBalances> {
    return partnerBalances(tx, partnerId);
  }

  /**
   * How many of a partner's directly referred businesses count towards the tier: an active subscription that has
   * actually been paid for at least once. The partner dashboard shows this same number.
   */
  async payingCustomers(tx: PTx, partnerId: string): Promise<number> {
    const res = await tx.query<{ cnt: number }>(
      `SELECT COUNT(DISTINCT t.id)::int AS cnt
         FROM platform_agents a
         JOIN tenants t ON UPPER(COALESCE(t.referral_code, '')) = UPPER(a.referral_code)
         JOIN subscriptions s ON s.tenant_id = t.id
        WHERE a.id = $1
          AND s.status = 'active'
          AND EXISTS (SELECT 1 FROM settlements st WHERE st.tenant_id = t.id AND st.amount_paid > 0)`,
      [partnerId],
    );
    return res.rows[0]?.cnt ?? 0;
  }

  /**
   * Recalculates a partner's tier from unique directly attributed customers with an active paid subscription.
   * Runs after each commission, daily for every partner, and when the partner opens their dashboard.
   */
  async refreshPartnerTier(tx: PTx, partnerId: string): Promise<PartnerTier> {
    const tier = computePartnerTier(await this.payingCustomers(tx, partnerId));
    await tx.query(
      `UPDATE platform_agents SET tier = $2, updated_at = now() WHERE id = $1 AND tier IS DISTINCT FROM $2`,
      [partnerId, tier],
    );
    return tier;
  }

  /** The daily pass: brings every partner's tier up to date, up or down. Returns how many changed. */
  async refreshAllTiers(): Promise<number> {
    if (!this.db.enabled) return 0;
    const ids = await this.db.tx(
      async (tx) =>
        (await tx.query<{ id: string; tier: string }>(`SELECT id, tier FROM platform_agents`)).rows,
    );
    let changed = 0;
    for (const p of ids) {
      const tier = await this.db.tx((tx) => this.refreshPartnerTier(tx, p.id));
      if (tier !== p.tier) changed++;
    }
    return changed;
  }

  /**
   * Automatically called after a verified collected subscription payment succeeds in BillingService.
   * Idempotent by payment_id + partner_id + level: duplicate payment events produce one commission.
   */
  async accrueFromPayment(input: {
    tenantId: string;
    paymentId: string;
    grossAmountKobo: bigint;
    referralCode: string | null;
  }): Promise<{ accrued: boolean; l1CommissionId?: string; l2CommissionId?: string }> {
    const refCode = input.referralCode?.trim();
    if (!this.db.enabled || !refCode || input.grossAmountKobo <= 0n) {
      return { accrued: false };
    }

    return this.db.tx(async (tx) => {
      const partnerRes = await tx.query<{
        id: string;
        category: string;
        status: string;
        onboarding_stage: string;
        recruited_by_partner_id: string | null;
      }>(
        `SELECT id, category, status, onboarding_stage, recruited_by_partner_id
           FROM platform_agents
          WHERE UPPER(referral_code) = UPPER($1)
          FOR UPDATE`,
        [refCode],
      );
      const l1Partner = partnerRes.rows[0];
      if (!l1Partner || l1Partner.status !== 'active' || l1Partner.onboarding_stage !== 'active') {
        return { accrued: false };
      }

      // Check if tenant is still within Year 1 from its first paid settlement
      // judged on the day of this payment, not the day its commission is worked out, which can be much later
      const firstPaidRes = await tx.query<{ first_paid_at: string | null; paid_at: string | null }>(
        `SELECT MIN(created_at)::text AS first_paid_at,
                MIN(created_at) FILTER (WHERE payment_id = $2)::text AS paid_at
           FROM settlements
          WHERE tenant_id = $1 AND amount_paid > 0`,
        [input.tenantId, input.paymentId],
      );
      const firstPaidAt = firstPaidRes.rows[0]?.first_paid_at;
      const paidAt = firstPaidRes.rows[0]?.paid_at;
      const isFirstYear =
        !firstPaidAt ||
        (paidAt ? new Date(paidAt).getTime() : Date.now()) - new Date(firstPaidAt).getTime() <=
          365 * 24 * 60 * 60 * 1000;

      // Verify recruiter is active and not circular
      let l2PartnerId: string | null = null;
      if (l1Partner.recruited_by_partner_id && l1Partner.recruited_by_partner_id !== l1Partner.id) {
        const recRes = await tx.query<{ id: string; status: string; onboarding_stage: string }>(
          `SELECT id, status, onboarding_stage
             FROM platform_agents
            WHERE id = $1`,
          [l1Partner.recruited_by_partner_id],
        );
        const rec = recRes.rows[0];
        if (rec && rec.status === 'active' && rec.onboarding_stage === 'active') {
          l2PartnerId = rec.id;
        }
      }

      const rate = await this.activeRateForCategory(tx, l1Partner.category);
      const calc = calculatePartnerCommissions({
        grossAmountKobo: input.grossAmountKobo,
        isFirstYear,
        rate,
        hasRecruiter: Boolean(l2PartnerId),
      });

      if (calc.l1AmountKobo <= 0n) return { accrued: false };

      // Insert L1 commission idempotently
      const l1CommId = randomUUID();
      const l1Ins = await tx.query<{ id: string }>(
        `INSERT INTO agent_commissions (
           id, agent_id, tenant_id, payment_id, gross_amount_kobo, commission_bps,
           commission_amount_kobo, status, level, rate_version_id, notes
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', 1, $8, $9)
         ON CONFLICT (agent_id, payment_id, level) WHERE payment_id IS NOT NULL DO NOTHING
         RETURNING id`,
        [
          l1CommId,
          l1Partner.id,
          input.tenantId,
          input.paymentId,
          input.grossAmountKobo.toString(),
          calc.l1Bps,
          calc.l1AmountKobo.toString(),
          rate.id || null,
          `Auto L1 commission (${isFirstYear ? 'Year 1' : 'Renewal'})`,
        ],
      );
      if (l1Ins.rows.length === 0) {
        // Duplicate payment event — already accrued
        return { accrued: false };
      }

      await tx.query(
        `INSERT INTO partner_commission_ledger (
           partner_id, entry_type, bucket, amount_kobo, level, tenant_id, payment_id,
           commission_id, rate_version_id, reference, actor_type, notes
         ) VALUES ($1, 'accrual', 'pending', $2, 1, $3, $4, $5, $6, $7, 'system', $8)`,
        [
          l1Partner.id,
          calc.l1AmountKobo.toString(),
          input.tenantId,
          input.paymentId,
          l1CommId,
          rate.id || null,
          `ACC-L1-${input.paymentId.slice(0, 8).toUpperCase()}`,
          `Verified subscription payment L1 accrual (${(calc.l1Bps / 100).toFixed(2)}%)`,
        ],
      );

      // Lock referral code and update meaningful activity timestamp
      await tx.query(
        `UPDATE platform_agents
            SET code_locked = true, last_meaningful_activity_at = now(), updated_at = now()
          WHERE id = $1`,
        [l1Partner.id],
      );

      // Move any matching prospect in partner_prospects to 'paying'
      await tx.query(
        `UPDATE partner_prospects
            SET stage = 'paying', tenant_id = COALESCE(tenant_id, $2), updated_at = now()
          WHERE partner_id = $1 AND tenant_id = $2`,
        [l1Partner.id, input.tenantId],
      );

      await this.refreshPartnerTier(tx, l1Partner.id);

      let l2CommId: string | undefined;
      if (l2PartnerId && calc.l2AmountKobo > 0n) {
        l2CommId = randomUUID();
        const l2Ins = await tx.query<{ id: string }>(
          `INSERT INTO agent_commissions (
             id, agent_id, tenant_id, payment_id, gross_amount_kobo, commission_bps,
             commission_amount_kobo, status, level, source_partner_id, rate_version_id, notes
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', 2, $8, $9, $10)
           ON CONFLICT (agent_id, payment_id, level) WHERE payment_id IS NOT NULL DO NOTHING
           RETURNING id`,
          [
            l2CommId,
            l2PartnerId,
            input.tenantId,
            input.paymentId,
            input.grossAmountKobo.toString(),
            calc.l2Bps,
            calc.l2AmountKobo.toString(),
            l1Partner.id,
            rate.id || null,
            `Auto L2 override (${isFirstYear ? 'Year 1' : 'Renewal'})`,
          ],
        );
        if (l2Ins.rows.length > 0) {
          await tx.query(
            `INSERT INTO partner_commission_ledger (
               partner_id, entry_type, bucket, amount_kobo, level, source_partner_id,
               tenant_id, payment_id, commission_id, rate_version_id, reference, actor_type, notes
             ) VALUES ($1, 'accrual', 'pending', $2, 2, $3, $4, $5, $6, $7, $8, 'system', $9)`,
            [
              l2PartnerId,
              calc.l2AmountKobo.toString(),
              l1Partner.id,
              input.tenantId,
              input.paymentId,
              l2CommId,
              rate.id || null,
              `ACC-L2-${input.paymentId.slice(0, 8).toUpperCase()}`,
              `Verified subscription payment L2 override (${(calc.l2Bps / 100).toFixed(2)}%)`,
            ],
          );
        }
      }

      return { accrued: true, l1CommissionId: l1CommId, l2CommissionId: l2CommId };
    });
  }

  /** The provider refunded a payment in full: nobody earns commission on it. Safe to repeat. */
  async reverseRefunded(paymentId: string): Promise<number> {
    if (!this.db.enabled) return 0;
    return this.db.tx((tx) =>
      this.reverseForPayment(tx, paymentId, null, 'The payment was refunded to the business'),
    );
  }

  /**
   * Reverses all commissions linked to a refunded/charged-back payment in the append-only ledger.
   */
  async reverseForPayment(
    tx: PTx,
    paymentId: string,
    actorId: string | null,
    reason: string,
  ): Promise<number> {
    const { rows } = await tx.query<{
      id: string;
      agent_id: string;
      tenant_id: string;
      commission_amount_kobo: string;
      status: string;
      level: number;
    }>(
      `SELECT id, agent_id, tenant_id, commission_amount_kobo::text, status, level
         FROM agent_commissions
        WHERE payment_id = $1 AND status <> 'reversed'
        FOR UPDATE`,
      [paymentId],
    );
    for (const c of rows) {
      await tx.query(
        `UPDATE agent_commissions SET status = 'reversed', updated_at = now() WHERE id = $1`,
        [c.id],
      );
      await reverseCommission(
        tx,
        {
          id: c.id,
          partnerId: c.agent_id,
          tenantId: c.tenant_id,
          paymentId,
          amount: BigInt(c.commission_amount_kobo),
          status: c.status,
          level: c.level,
        },
        { type: actorId ? 'staff' : 'system', id: actorId },
        reason,
      );
    }
    return rows.length;
  }
}
