import { VENDOR_TRIAL_DAYS, type VendorTier } from '@barakah/contracts';
import type { Tx } from '../db/db.service.js';
import { calculateVendorSubscriptionPrice } from './vendor-logic.js';

/**
 * Starts a vendor's free trial on the given tier, unless the company already has a vendor plan. Every way of
 * becoming a vendor goes through here (Join as a Vendor, onboarding inside the app), and so does a vendor whose
 * profile was made before vendor plans were paid for. Run as the company (forTenant).
 */
export async function startVendorTrial(
  tx: Tx,
  tenantId: string,
  tier: VendorTier = 'basic',
): Promise<boolean> {
  const plan = (
    await tx.query(
      `SELECT monthly_price_kobo::text AS price, erp_discount_bps, grace_period_days
         FROM vendor_subscription_plans WHERE tier = $1`,
      [tier],
    )
  ).rows[0];
  if (!plan) return false;
  const erp =
    ((await tx.query(`SELECT 1 FROM subscriptions WHERE status IN ('active','trialing') LIMIT 1`))
      .rowCount ?? 0) > 0;
  const pricing = calculateVendorSubscriptionPrice({
    basePriceKobo: BigInt(plan.price as string),
    hasActiveErpSubscription: erp,
    erpDiscountBps: plan.erp_discount_bps as number,
  });
  const r = await tx.query(
    `INSERT INTO vendor_subscriptions (
       tenant_id, tier, status, base_price_kobo, discount_bps, net_price_kobo,
       current_period_start, current_period_end, grace_ends_at
     ) VALUES (
       $1, $2, 'trialing', $3::bigint, $4, $5::bigint,
       now(), now() + make_interval(days => $6), now() + make_interval(days => $6 + $7)
     )
     ON CONFLICT (tenant_id) DO NOTHING
     RETURNING current_period_end, grace_ends_at`,
    [
      tenantId,
      tier,
      pricing.basePriceKobo.toString(),
      pricing.discountBps,
      pricing.netPriceKobo.toString(),
      VENDOR_TRIAL_DAYS,
      plan.grace_period_days as number,
    ],
  );
  const started = r.rows[0];
  if (!started) return false;
  await tx.query(
    `UPDATE vendor_profiles
        SET subscription_status = 'active', subscription_ends_at = $2, grace_ends_at = $3, updated_at = now()
      WHERE tenant_id = $1`,
    [tenantId, started.current_period_end, started.grace_ends_at],
  );
  return true;
}
