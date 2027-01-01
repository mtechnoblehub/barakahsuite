import { z } from 'zod';

const kobo = z
  .string()
  .regex(/^\d{1,15}$/, 'Amount in kobo, digits only')
  .refine((v) => BigInt(v) > 0n, 'Amount must be more than zero');
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
export const leaseRate = z.number().int().min(0).max(10_000);

/** At the end of each month, or at its start. */
export const LEASE_PAID_IN = ['arrears', 'advance'] as const;
export type LeasePaidIn = (typeof LEASE_PAID_IN)[number];

/** The rest of a lease agreed again: a new length, payment or rate. */
export const changeLeaseSchema = z
  .object({
    date,
    monthsLeft: z.number().int().min(1).max(360),
    monthlyPaymentKobo: kobo,
    annualRateBp: leaseRate.optional(),
    /** what the payments left are worth today, when there is no rate to work it out from */
    valueKobo: kobo.optional(),
    reason: z.string().trim().min(3).max(500),
  })
  .strict();
export const endLeaseSchema = z
  .object({
    date,
    /** paid to get out of the lease */
    paymentKobo: z
      .string()
      .regex(/^\d{1,15}$/)
      .default('0'),
    bankAccountId: z.string().uuid().optional(),
    reason: z.string().trim().min(3).max(500),
  })
  .strict();

const YEAR_BP = 120_000n;
const FINE = 1_000_000_000n;
const half = (n: bigint, d: bigint) => (n + d / 2n) / d;

/** What equal monthly payments are worth today at a yearly rate, spread over the months. */
export function leaseValue(i: {
  paymentKobo: bigint;
  months: number;
  annualRateBp: number;
  paidIn: LeasePaidIn;
}): bigint {
  const den = YEAR_BP + BigInt(i.annualRateBp);
  let v = 0n;
  for (let n = 0; n < i.months; n++)
    v =
      i.paidIn === 'arrears'
        ? half((v + i.paymentKobo * FINE) * YEAR_BP, den)
        : half(v * YEAR_BP, den) + i.paymentKobo * FINE;
  return half(v, FINE);
}

export interface LeasePlanRow {
  payment: bigint;
  principal: bigint;
  cost: bigint;
  left: bigint;
}
/**
 * How each payment splits between the amount owed and its cost, until nothing is owed. Without a rate the cost is
 * spread evenly. `startsNow`: the first payment falls on the day the value is measured, so it carries no cost.
 */
export function leasePlan(i: {
  valueKobo: bigint;
  paymentKobo: bigint;
  months: number;
  annualRateBp: number | null;
  startsNow: boolean;
}): LeasePlanRow[] {
  const rows: LeasePlanRow[] = [];
  const total = BigInt(i.months);
  let left = i.valueKobo;
  for (let n = 1; n <= i.months; n++) {
    const last = n === i.months;
    let cost: bigint;
    let principal: bigint;
    if (i.annualRateBp === null) {
      principal = (i.valueKobo * BigInt(n)) / total - (i.valueKobo * BigInt(n - 1)) / total;
      cost = i.paymentKobo > principal ? i.paymentKobo - principal : 0n;
    } else {
      cost = i.startsNow && n === 1 ? 0n : half(left * BigInt(i.annualRateBp), YEAR_BP);
      principal = i.paymentKobo > cost ? i.paymentKobo - cost : 0n;
      if (last || principal > left) principal = left;
      if (last) cost = i.paymentKobo > principal ? i.paymentKobo - principal : 0n;
    }
    left -= principal;
    rows.push({ payment: principal + cost, principal, cost, left });
  }
  return rows;
}

/** The same day some months later, or the last day of a shorter month. */
export function monthsAfter(from: string, months: number): string {
  const [y, m, d] = from.split('-').map(Number) as [number, number, number];
  const end = new Date(Date.UTC(y, m + months, 0));
  end.setUTCDate(Math.min(d, end.getUTCDate()));
  return end.toISOString().slice(0, 10);
}
