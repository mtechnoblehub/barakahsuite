import { z } from 'zod';

/** Naira for one unit of the currency, as text so it is never rounded by a floating point number. */
export const fxRate = z
  .string()
  .trim()
  .regex(/^\d{1,10}(\.\d{1,6})?$/, 'Enter a rate such as 1550.25')
  .refine((v) => /[1-9]/.test(v), 'The rate must be above zero');

/** The currency an invoice, a bill or a payment is in. Its amounts are then in that currency's smallest unit. */
export const foreignCurrency = z
  .string()
  .regex(/^[A-Z]{3}$/, 'Use a 3-letter currency code')
  .refine((v) => v !== 'NGN', 'Leave the currency out for naira');

export const inCurrency = {
  currency: foreignCurrency.optional(),
  /** left out: the last rate saved on or before the day */
  exchangeRate: fxRate.optional(),
};

export const revaluationSchema = z
  .object({
    asOf: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD'),
    /** by currency; one left out uses the last rate saved on or before the day */
    rates: z.record(foreignCurrency, fxRate).optional(),
  })
  .strict();
