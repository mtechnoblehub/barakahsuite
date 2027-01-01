import { z } from 'zod';

const kobo = z
  .string()
  .regex(/^\d{1,15}$/, 'Amount in kobo, digits only')
  .refine((v) => BigInt(v) > 0n, 'Amount must be more than zero');
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');

export const createTransitTransferSchema = z
  .object({
    sourceBankId: z.string().uuid(),
    destinationBankId: z.string().uuid(),
    date,
    amountKobo: kobo,
    reference: z.string().trim().max(120).optional(),
    notes: z.string().trim().max(500).optional(),
  })
  .strict()
  .refine((v) => v.sourceBankId !== v.destinationBankId, {
    message: 'Source and destination bank accounts must be different',
    path: ['destinationBankId'],
  });

export const receiveTransitTransferSchema = z
  .object({
    date,
  })
  .strict();

export const createArApOffsetSchema = z
  .object({
    contactId: z.string().uuid(),
    date,
    amountKobo: kobo,
    /** Written set-off agreement or signed authorisation reference (required by TX028) */
    agreementRef: z
      .string()
      .trim()
      .min(3, 'Provide the written set-off agreement reference')
      .max(120),
    notes: z.string().trim().max(500).optional(),
    invoiceAllocations: z
      .array(z.object({ invoiceId: z.string().uuid(), amountKobo: kobo }).strict())
      .optional(),
    billAllocations: z
      .array(z.object({ billId: z.string().uuid(), amountKobo: kobo }).strict())
      .optional(),
  })
  .strict();
