import { z } from 'zod';

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');

/** How leave not taken and gratuity are worked out. */
export const benefitPolicySchema = z
  .object({
    leaveTypeId: z.string().uuid().nullable(),
    workingDaysPerMonth: z.number().int().min(1).max(31),
    /** hundredths of a percent of a month's pay for each year of service: 10000 is one month a year */
    gratuityBp: z.number().int().min(0).max(60_000),
    gratuityAfterMonths: z.number().int().min(0).max(600),
  })
  .strict();
export const benefitRunSchema = z.object({ asOf: date }).strict();
export const benefitPaymentSchema = z
  .object({
    employeeId: z.string().uuid(),
    kind: z.enum(['leave', 'gratuity']),
    date,
    amount: z
      .string()
      .regex(/^\d{1,15}$/, 'Amount in kobo, digits only')
      .refine((v) => BigInt(v) > 0n, 'Amount must be more than zero'),
    method: z.enum(['cash', 'bank_transfer', 'cheque']),
    bankAccountId: z.string().uuid().optional(),
  })
  .strict();
