import { z } from 'zod';
import { LEASE_PAID_IN, leaseRate } from './leases.js';

const kobo = z
  .string()
  .regex(/^\d{1,15}$/, 'Amount in kobo, digits only')
  .refine((v) => BigInt(v) > 0n, 'Amount must be more than zero');
const koboOrZero = z.string().regex(/^\d{1,15}$/, 'Amount in kobo, digits only');
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');

export const ALLOCATION_DRIVERS = {
  units: 'Units produced / handled',
  hours: 'Labour or machine hours',
  floor_area: 'Floor area (sqm)',
  revenue: 'Revenue share',
  headcount: 'Department headcount',
  fixed_bp: 'Fixed percentage split',
} as const;
export type AllocationDriver = keyof typeof ALLOCATION_DRIVERS;
export const ALLOCATION_DRIVER_KEYS = Object.keys(ALLOCATION_DRIVERS) as [
  AllocationDriver,
  ...AllocationDriver[],
];

/** Allocates amountKobo across basis-point weights summing to 10,000 with zero rounding drift. */
export function allocateByBasisPoints(amountKobo: bigint, weightsBp: number[]): bigint[] {
  const sum = weightsBp.reduce((s, w) => s + w, 0);
  if (sum !== 10_000) throw new Error(`Allocation weights must sum to 10,000 bp (got ${sum})`);
  const raw = weightsBp.map((w) => (amountKobo * BigInt(w)) / 10_000n);
  const diff = amountKobo - raw.reduce((s, v) => s + v, 0n);
  if (diff !== 0n) {
    let maxIdx = 0;
    for (let i = 1; i < weightsBp.length; i++) {
      if (weightsBp[i]! > weightsBp[maxIdx]!) maxIdx = i;
    }
    raw[maxIdx] = raw[maxIdx]! + diff;
  }
  return raw;
}

/** Computes break-even revenue in kobo; flags invalid/zero contribution margin ratio per Module v2.0 §9. */
export function computeBreakEven(
  fixedCostsKobo: bigint,
  netRevenueKobo: bigint,
  variableCostsKobo: bigint,
): {
  valid: boolean;
  contributionMarginRatioBp: number | null;
  breakEvenRevenueKobo: string | null;
  reason?: string;
} {
  if (netRevenueKobo <= 0n) {
    return {
      valid: false,
      contributionMarginRatioBp: null,
      breakEvenRevenueKobo: null,
      reason: 'There are no sales in this period yet',
    };
  }
  const contribution = netRevenueKobo - variableCostsKobo;
  if (contribution <= 0n) {
    return {
      valid: false,
      contributionMarginRatioBp: 0,
      breakEvenRevenueKobo: null,
      reason: 'Sales do not cover the costs that rise with them, so there is no break-even point',
    };
  }
  const ratioBp = Number((contribution * 10_000n) / netRevenueKobo);
  const be = (fixedCostsKobo * netRevenueKobo + contribution / 2n) / contribution;
  return {
    valid: true,
    contributionMarginRatioBp: ratioBp,
    breakEvenRevenueKobo: be.toString(),
  };
}

export const createAllocationProfileSchema = z
  .object({
    name: z.string().trim().min(2).max(120),
    driver: z.enum(ALLOCATION_DRIVER_KEYS),
    sourceAccountId: z.string().uuid(),
    targets: z
      .array(
        z
          .object({
            departmentId: z.string().uuid(),
            label: z.string().trim().min(1).max(120),
            weightBp: z.number().int().min(1).max(10_000),
          })
          .strict(),
      )
      .min(2)
      .max(20),
  })
  .strict()
  .refine((v) => v.targets.reduce((s, t) => s + t.weightBp, 0) === 10_000, {
    message: 'Allocation target shares must sum to exactly 100% (10,000 basis points)',
    path: ['targets'],
  });

export const runAllocationSchema = z
  .object({
    date,
    amountKobo: kobo,
    notes: z.string().trim().max(500).optional(),
  })
  .strict();

export const createLeaseSchema = z
  .object({
    title: z.string().trim().min(2).max(200),
    lessorName: z.string().trim().min(2).max(200),
    commencementDate: date,
    termMonths: z.number().int().min(1).max(360),
    monthlyPaymentKobo: kobo,
    /** what the payments are worth on the first day; worked out from the rate when left out */
    initialValueKobo: kobo.optional(),
    annualRateBp: leaseRate.optional(),
    paidIn: z.enum(LEASE_PAID_IN).optional(),
    notes: z.string().trim().max(1000).optional(),
  })
  .strict()
  .refine((v) => v.initialValueKobo !== undefined || v.annualRateBp !== undefined, {
    message: 'Give the value of the lease, or a yearly rate to work it out from',
    path: ['initialValueKobo'],
  });

export const leasePaymentSchema = z
  .object({
    date,
    principalKobo: kobo,
    costKobo: koboOrZero.default('0'),
    bankAccountId: z.string().uuid().optional(),
    notes: z.string().trim().max(500).optional(),
  })
  .strict();

export const leaseDepreciationSchema = z
  .object({
    date,
    amountKobo: kobo,
    notes: z.string().trim().max(500).optional(),
  })
  .strict();

export const createCwipSchema = z
  .object({
    title: z.string().trim().min(2).max(200),
    targetAccountId: z.string().uuid(),
    budgetKobo: kobo.optional(),
    notes: z.string().trim().max(1000).optional(),
  })
  .strict();

export const cwipSpendSchema = z
  .object({
    date,
    amountKobo: kobo,
    description: z.string().trim().min(3).max(300),
    bankAccountId: z.string().uuid().optional(),
  })
  .strict();

/** The finished project becomes an asset in the register. Left out, the category is the one that uses its account. */
export const cwipCommissionSchema = z
  .object({
    date,
    categoryId: z.string().uuid().optional(),
    assetCode: z.string().trim().min(2).max(60).optional(),
    usefulLifeMonths: z.number().int().min(1).max(600).optional(),
    residualValueKobo: koboOrZero.optional(),
    notes: z.string().trim().max(500).optional(),
  })
  .strict();

export const assetRevaluationSchema = z
  .object({
    kind: z.enum(['revaluation_up', 'impairment']),
    /** the asset in the register; its depreciation follows the new value */
    assetId: z.string().uuid().optional(),
    /** only for something of value that is not in the register */
    assetAccountId: z.string().uuid().optional(),
    /** how long it will still be used; left out, the months it had left stay */
    monthsLeft: z.number().int().min(1).max(600).optional(),
    date,
    amountKobo: kobo,
    valuer: z.string().trim().min(2).max(200),
    basis: z.string().trim().min(3).max(500),
  })
  .strict()
  .refine((v) => Boolean(v.assetId) !== Boolean(v.assetAccountId), {
    message: 'Choose the asset, or an account for something that is not in the asset register',
    path: ['assetId'],
  });
