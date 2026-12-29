import { z } from 'zod';
import { MANUAL_JOURNAL_TYPES } from './ledger.js';

const kobo = z.string().regex(/^\d{1,15}$/, 'Amount in kobo, digits only');
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const id = z.string().uuid();

/** What a journal may be written in. The books stay in naira. */
export const JOURNAL_CURRENCIES = ['NGN', 'USD', 'GBP', 'EUR', 'SAR', 'AED'] as const;

/** Naira for one unit of the foreign currency, to 8 places. */
const fxRate = z
  .string()
  .regex(/^\d{1,9}(\.\d{1,8})?$/, 'Enter the rate as naira for one unit, for example 1550.25')
  .refine((v) => Number(v) > 0, 'The rate must be above zero');

export const journalLineSchema = z
  .object({
    accountId: id,
    debit: kobo.optional(),
    credit: kobo.optional(),
    memo: z.string().trim().max(200).optional(),
    contactId: id.optional(),
    projectId: id.optional(),
    fundId: id.optional(),
    branchId: id.optional(),
    departmentId: id.optional(),
  })
  .strict();

const base = z
  .object({
    date,
    memo: z.string().trim().min(3).max(300),
    type: z.enum(MANUAL_JOURNAL_TYPES).optional(),
    /** what the amounts on the lines are in; naira when left out */
    currency: z.enum(JOURNAL_CURRENCIES).optional(),
    fxRate: fxRate.optional(),
    lines: z.array(journalLineSchema).min(2).max(100),
    /** save it although a journal with the same date and lines already exists */
    allowDuplicate: z.boolean().optional(),
  })
  .strict();
export const journalFields = base.shape;
export const journalSchema = base.refine(
  (v) => ((v.currency ?? 'NGN') === 'NGN') === (v.fxRate === undefined),
  { message: 'A journal in another currency needs its exchange rate', path: ['fxRate'] },
);

/** Foreign minor units to kobo at a rate, rounded to the nearest kobo. */
export function toKobo(amount: bigint, rate: string): bigint {
  const [whole, part = ''] = rate.split('.');
  const scaled = BigInt(whole + part.padEnd(8, '0').slice(0, 8));
  return (amount * scaled + 50_000_000n) / 100_000_000n;
}
