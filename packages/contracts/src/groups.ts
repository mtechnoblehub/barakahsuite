import { z } from 'zod';

const kobo = z.string().regex(/^\d{1,15}$/, 'Amount in kobo, digits only');
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const id = z.string().uuid();

export const groupJoinSchema = z
  .object({
    code: z.string().trim().min(40).max(200),
    /** the share of the company that is owned; only one that is controlled is added in full */
    ownershipBp: z
      .number()
      .int()
      .min(5001, 'Only a company you own more than half of is added in full')
      .max(10_000),
  })
  .strict();
export const groupContactSchema = z.object({ contactId: id, companyId: id.nullable() }).strict();
export const groupEliminationSchema = z
  .object({
    date,
    reason: z.string().trim().min(3).max(300),
    lines: z
      .array(z.object({ companyId: id, accountId: id, debit: kobo, credit: kobo }).strict())
      .min(2)
      .max(20),
  })
  .strict()
  .refine((v) => v.lines.every((l) => (BigInt(l.debit) === 0n) !== (BigInt(l.credit) === 0n)), {
    message: 'Each line is either a debit or a credit',
    path: ['lines'],
  })
  .refine((v) => v.lines.reduce((s, l) => s + BigInt(l.debit) - BigInt(l.credit), 0n) === 0n, {
    message: 'Debits and credits must be equal',
    path: ['lines'],
  });
