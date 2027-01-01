import { z } from 'zod';

const kobo = z.string().regex(/^\d{1,15}$/, 'Amount in kobo, digits only');
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const id = z.string().uuid();

export const groupJoinSchema = z
  .object({
    code: z.string().trim().min(40).max(200),
    /** 5001-10000 (>50%): consolidated subsidiary; 2000-5000 (20%-50%): equity-method associate */
    ownershipBp: z
      .number()
      .int()
      .min(
        2000,
        'Ownership must be at least 20% (2000 bp) for an associate or >50% for a subsidiary',
      )
      .max(10_000),
    /** the day the share was bought; an associate's profit counts from then. Today when left out */
    ownedFrom: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional(),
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
