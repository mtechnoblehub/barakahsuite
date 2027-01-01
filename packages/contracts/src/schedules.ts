import { z } from 'zod';

const kobo = z
  .string()
  .regex(/^\d{1,15}$/, 'Amount in kobo, digits only')
  .refine((v) => BigInt(v) > 0n, 'Amount must be more than zero');
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');

export const SCHEDULE_KINDS = {
  prepayment: 'Prepaid expense',
  deferred_revenue: 'Deferred revenue',
  accrued_expense: 'Accrued expense',
  accrued_income: 'Accrued income',
  deferred_grant: 'Deferred or conditional grant',
} as const;
export type ScheduleKind = keyof typeof SCHEDULE_KINDS;
export const SCHEDULE_KIND_KEYS = Object.keys(SCHEDULE_KINDS) as [ScheduleKind, ...ScheduleKind[]];

export const PROVISION_KINDS = {
  general: 'General provision',
  warranty: 'Warranty provision',
  litigation: 'Litigation provision',
  employee_benefit: 'Employee leave / termination benefit',
} as const;
export type ProvisionKind = keyof typeof PROVISION_KINDS;
export const PROVISION_KIND_KEYS = Object.keys(PROVISION_KINDS) as [
  ProvisionKind,
  ...ProvisionKind[],
];

export const PROVISION_MOVEMENT_KINDS = ['increase', 'utilise', 'release'] as const;
export type ProvisionMovementKind = (typeof PROVISION_MOVEMENT_KINDS)[number];

/** Splits totalKobo evenly across periods, placing any remainder kobo on the final period so sum === totalKobo. */
export function splitScheduleAmounts(totalKobo: bigint, periods: number): bigint[] {
  if (periods < 1) throw new Error('Periods must be at least 1');
  const n = BigInt(periods);
  const base = totalKobo / n;
  const rem = totalKobo % n;
  return Array.from({ length: periods }, (_, idx) => (idx === periods - 1 ? base + rem : base));
}

/** Generates monthly ISO dates starting from startDate (clamping day-of-month to month end). */
export function scheduleMonthlyDates(startDate: string, periods: number): string[] {
  const [y0, m0, d0] = startDate.split('-').map(Number) as [number, number, number];
  const out: string[] = [];
  for (let i = 0; i < periods; i++) {
    const totalMonths = m0 - 1 + i;
    const year = y0 + Math.floor(totalMonths / 12);
    const month = (totalMonths % 12) + 1;
    const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const day = Math.min(d0, lastDay);
    out.push(
      `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
    );
  }
  return out;
}

export const createScheduleSchema = z
  .object({
    kind: z.enum(SCHEDULE_KIND_KEYS),
    title: z.string().trim().min(2).max(200),
    contactId: z.string().uuid().optional(),
    /** Balance sheet account (e.g. 1401 Prepaid rent, 2109 Deferred revenue, 2103 Accrued expenses, 2611 Deferred grant) */
    balanceAccountId: z.string().uuid(),
    /** Income statement account (e.g. 6201 Rent expense, 4107 Subscription revenue, 4301 Grant income) */
    recognitionAccountId: z.string().uuid(),
    totalKobo: kobo,
    startDate: date,
    periods: z.number().int().min(1).max(120),
    /** Optional: if true, also posts the initial balance sheet recognition against cash/bank (for prepayment/deferred_revenue/deferred_grant) */
    postInitial: z.boolean().optional(),
    initialDate: date.optional(),
    bankAccountId: z.string().uuid().optional(),
    notes: z.string().trim().max(1000).optional(),
    /** post each period by itself on its day; needs someone who may approve journals */
    postByItself: z.boolean().optional(),
  })
  .strict();

export const scheduleAutoSchema = z.object({ allow: z.boolean() }).strict();

/** Ends a schedule early. What is left is money back, and the rest is income or cost now. */
export const cancelScheduleSchema = z
  .object({
    date,
    reason: z.string().trim().min(3).max(300),
    /** given back by the supplier, or paid back to the customer or donor */
    refundKobo: z
      .string()
      .regex(/^\d{1,15}$/, 'Amount in kobo, digits only')
      .optional(),
    bankAccountId: z.string().uuid().optional(),
  })
  .strict();

/** Spreads what is left over a new number of months. */
export const changeScheduleSchema = z
  .object({
    /** the day of the first of the new periods */
    startDate: date,
    periods: z.number().int().min(1).max(120),
    /** only while no opening payment was recorded: the new total */
    totalKobo: kobo.optional(),
    reason: z.string().trim().min(3).max(300),
  })
  .strict();

export const runDueSchedulesSchema = z
  .object({
    upTo: date.optional(),
  })
  .strict();

export const createProvisionSchema = z
  .object({
    kind: z.enum(PROVISION_KIND_KEYS),
    title: z.string().trim().min(2).max(200),
    /** Liability account (e.g. 2601 Provisions, 2610 Warranty provision, 2608 Litigation provision, 2211 Employee benefits) */
    provisionAccountId: z.string().uuid(),
    /** Expense account (e.g. 6704 Provision expense, 6610 Warranty expense, 6110 Employee benefit expense) */
    expenseAccountId: z.string().uuid(),
    amountKobo: kobo,
    date,
    notes: z.string().trim().max(1000).optional(),
  })
  .strict();

export const provisionMovementSchema = z
  .object({
    kind: z.enum(PROVISION_MOVEMENT_KINDS),
    date,
    amountKobo: kobo,
    description: z.string().trim().min(3).max(300),
    /** Optional for 'utilise': bank account paid from (defaults to BANK_DEFAULT) or custom payable/cash account */
    bankAccountId: z.string().uuid().optional(),
    offsetAccountId: z.string().uuid().optional(),
  })
  .strict();

export const clearAccrualSchema = z
  .object({
    date,
    amountKobo: kobo,
    contactId: z.string().uuid().optional(),
    reference: z.string().trim().min(2).max(120),
    notes: z.string().trim().max(500).optional(),
  })
  .strict();
