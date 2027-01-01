import { z } from 'zod';
import { ISLAMIC_PAYMENT_METHODS } from './islamic.js';

// Donations a donor has promised to repeat. A promise is never counted as money: only what arrives is.

export const GIVING_FREQUENCIES = {
  weekly: 'Every week',
  monthly: 'Every month',
  quarterly: 'Every three months',
  yearly: 'Every year',
} as const;
export type GivingFrequency = keyof typeof GIVING_FREQUENCIES;
const keys = Object.keys(GIVING_FREQUENCIES) as [GivingFrequency, ...GivingFrequency[]];

const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD')
  .refine((v) => {
    const d = new Date(`${v}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
  }, 'That is not a real date');
const amount = z
  .string()
  .regex(/^\d{1,15}$/, 'Amount in kobo, digits only')
  .refine((v) => BigInt(v) > 0n, 'Amount must be more than zero');
const method = z
  .enum(ISLAMIC_PAYMENT_METHODS)
  .refine((v) => v !== 'in_kind', 'Only money can be promised here');

export const createGivingPlanSchema = z
  .object({
    donorId: z.string().uuid(),
    fundId: z.string().uuid(),
    campaignId: z.string().uuid().optional(),
    amountKobo: amount,
    method,
    frequency: z.enum(keys),
    firstDate: isoDate,
    endDate: isoDate.optional(),
    notes: z.string().trim().max(500).optional(),
  })
  .strict()
  .refine((v) => !v.endDate || v.endDate >= v.firstDate, {
    message: 'It cannot end before the first donation',
    path: ['endDate'],
  });

export const givingPlanStatusSchema = z
  .object({ status: z.enum(['active', 'paused', 'ended']) })
  .strict();

/** What came of one promised donation: it arrived, perhaps for another amount, or it did not. */
export const settleGivingSchema = z
  .object({
    dueDate: isoDate,
    outcome: z.enum(['received', 'missed']),
    amountKobo: amount.optional(),
    donationDate: isoDate.optional(),
    method: method.optional(),
  })
  .strict();

/** The date a number of steps on. A day the month does not have becomes its last day, and later months are not affected. */
export function givingDate(first: string, frequency: GivingFrequency, step: number): string {
  const [y, m, d] = first.split('-').map(Number) as [number, number, number];
  if (frequency === 'weekly')
    return new Date(Date.UTC(y, m - 1, d + 7 * step)).toISOString().slice(0, 10);
  const months = { monthly: 1, quarterly: 3, yearly: 12 }[frequency] * step;
  const last = new Date(Date.UTC(y, m + months, 0)).getUTCDate();
  return new Date(Date.UTC(y, m - 1 + months, Math.min(d, last))).toISOString().slice(0, 10);
}

/** Every promised date between two days, both included. */
export function givingDates(
  plan: { first: string; end: string | null; frequency: GivingFrequency },
  from: string,
  to: string,
): string[] {
  const out: string[] = [];
  const until = plan.end && plan.end < to ? plan.end : to;
  for (let i = 0; i < 2000; i++) {
    const day = givingDate(plan.first, plan.frequency, i);
    if (day > until) break;
    if (day >= from) out.push(day);
  }
  return out;
}
