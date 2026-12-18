import type { VendorSubscriptionStatus, VendorTier } from '@barakah/contracts';

export interface VendorRankingWeights {
  relevanceWeight: number;
  ratingWeight: number;
  responseWeight: number;
  reliabilityWeight: number;
  tierWeight: number;
}

export const DEFAULT_VENDOR_RANKING_WEIGHTS: VendorRankingWeights = {
  relevanceWeight: 40,
  ratingWeight: 25,
  responseWeight: 15,
  reliabilityWeight: 10,
  tierWeight: 10,
};

export interface VendorSubscriptionPricing {
  basePriceKobo: bigint;
  discountBps: number;
  netPriceKobo: bigint;
  erpDiscountApplied: boolean;
}

export function calculateVendorSubscriptionPrice(params: {
  basePriceKobo: bigint;
  hasActiveErpSubscription: boolean;
  erpDiscountBps?: number;
}): VendorSubscriptionPricing {
  const { basePriceKobo, hasActiveErpSubscription, erpDiscountBps = 2000 } = params;
  const effectiveBps = hasActiveErpSubscription ? Math.min(5000, Math.max(0, erpDiscountBps)) : 0;
  const discountKobo = (basePriceKobo * BigInt(effectiveBps) + 5000n) / 10_000n;
  const netPriceKobo = basePriceKobo > discountKobo ? basePriceKobo - discountKobo : 0n;
  return {
    basePriceKobo,
    discountBps: effectiveBps,
    netPriceKobo,
    erpDiscountApplied: effectiveBps > 0,
  };
}

export function evaluateVendorSubscriptionStatus(params: {
  periodEndIso: string;
  graceEndsAtIso: string | null;
  asOfIso: string;
  suspended?: boolean;
  /** the period is a free trial, not a paid one */
  trial?: boolean;
}): VendorSubscriptionStatus {
  if (params.suspended) return 'suspended';
  const asOf = Date.parse(params.asOfIso);
  if (asOf <= Date.parse(params.periodEndIso)) return params.trial ? 'trialing' : 'active';
  if (params.graceEndsAtIso && asOf <= Date.parse(params.graceEndsAtIso)) return 'grace';
  return 'expired';
}

/**
 * What the vendor profile shows for a plan status: the directory lists 'active' and 'grace' profiles, and a
 * vendor in their free trial is listed like a paying one.
 */
export const profileStatusFor = (s: VendorSubscriptionStatus): VendorSubscriptionStatus =>
  s === 'trialing' ? 'active' : s;

const DAY_MS = 86_400_000;

/**
 * When a newly paid period starts. Paying again for the same tier before the current paid period ends adds the
 * new period after it, so nothing paid for is lost. A free trial, a different tier, or a lapsed plan starts the
 * paid period at once.
 */
export function paidPeriodStart(params: {
  now: Date;
  current: { status: VendorSubscriptionStatus; tier: VendorTier; periodEnd: Date } | null;
  tier: VendorTier;
}): Date {
  const c = params.current;
  if (c && c.status === 'active' && c.tier === params.tier && c.periodEnd > params.now)
    return c.periodEnd;
  return params.now;
}

/** A reminder is due when the period ends within this many days. */
export const VENDOR_REMINDER_DAYS = 3;
export const vendorReminderDue = (periodEnd: Date, now: Date, remindedFor: Date | null): boolean =>
  periodEnd > now &&
  periodEnd.getTime() - now.getTime() <= VENDOR_REMINDER_DAYS * DAY_MS &&
  (remindedFor === null || remindedFor.getTime() !== periodEnd.getTime());

export function computeReviewAverage(scores: {
  productQuality: number;
  deliveryTimeliness: number;
  pricingFairness: number;
  communication: number;
  orderAccuracy: number;
}): number {
  const total =
    scores.productQuality +
    scores.deliveryTimeliness +
    scores.pricingFairness +
    scores.communication +
    scores.orderAccuracy;
  return Math.round((total / 5) * 100) / 100;
}

export function computeEarnedBadges(metrics: {
  kycApproved: boolean;
  ratingAvg: number;
  reviewCount: number;
  responseRatePct: number;
  verifiedStockCount: number;
}): string[] {
  const badges: string[] = [];
  if (metrics.kycApproved) badges.push('verified_kyc');
  if (metrics.reviewCount >= 3 && metrics.ratingAvg >= 4.2) badges.push('top_rated');
  if (metrics.responseRatePct >= 80) badges.push('fast_responder');
  if (metrics.verifiedStockCount >= 1) badges.push('verified_stock');
  return badges;
}

export function scoreVendorForRanking(
  metrics: {
    relevanceScore: number; // 0..1
    ratingAvg: number; // 0..5
    responseRatePct: number; // 0..100
    reliabilityScore: number; // 0..1 (review volume + zero complaints)
    tier: VendorTier;
  },
  weights: VendorRankingWeights = DEFAULT_VENDOR_RANKING_WEIGHTS,
): number {
  const tierFactor = metrics.tier === 'premium' ? 1 : metrics.tier === 'standard' ? 0.6 : 0.25;
  const ratingNorm = Math.min(1, Math.max(0, metrics.ratingAvg / 5));
  const responseNorm = Math.min(1, Math.max(0, metrics.responseRatePct / 100));
  const relevanceNorm = Math.min(1, Math.max(0, metrics.relevanceScore));
  const reliabilityNorm = Math.min(1, Math.max(0, metrics.reliabilityScore));

  const score =
    relevanceNorm * weights.relevanceWeight +
    ratingNorm * weights.ratingWeight +
    responseNorm * weights.responseWeight +
    reliabilityNorm * weights.reliabilityWeight +
    tierFactor * weights.tierWeight;

  return Math.round(score * 100) / 100;
}
