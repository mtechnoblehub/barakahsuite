import { z } from 'zod';
import { MANUAL_JOURNAL_TYPES } from './ledger.js';

const kobo = z.string().regex(/^\d{1,15}$/, 'Amount in kobo, digits only');
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');

export const journalSchema = z
  .object({
    date,
    memo: z.string().trim().min(3).max(300),
    type: z.enum(MANUAL_JOURNAL_TYPES).optional(),
    lines: z
      .array(
        z
          .object({
            accountId: z.string().uuid(),
            debit: kobo.optional(),
            credit: kobo.optional(),
            memo: z.string().trim().max(200).optional(),
          })
          .strict(),
      )
      .min(2)
      .max(100),
    /** save it although a journal with the same date and lines already exists */
    allowDuplicate: z.boolean().optional(),
  })
  .strict();
