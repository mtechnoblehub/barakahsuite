import { z } from 'zod';

const kobo = z.string().regex(/^[1-9]\d{0,14}$/, 'Amount in kobo, digits only, above zero');
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const text = (max: number) => z.string().trim().max(max);
const method = z.enum(['cash', 'bank_transfer', 'cheque', 'card', 'pos', 'mobile_money']);

export const OWNER_ENTRY_KINDS = {
  money_in: 'Money put in',
  money_out: 'Money taken out',
  dividend: 'Dividend declared',
  dividend_payment: 'Dividend paid',
} as const;
export type OwnerEntryKind = keyof typeof OWNER_ENTRY_KINDS;

const common = {
  date,
  amount: kobo,
  person: text(120).optional(),
  reference: text(120).optional(),
};
const paid = { method, bankAccountId: z.string().uuid().optional() };

/** Money between the business and its owners. None of it is income or an expense. */
export const ownerEntrySchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('money_in'),
      ...common,
      ...paid,
      /** the capital account it belongs to; left out, the owner's capital */
      accountId: z.string().uuid().optional(),
    })
    .strict(),
  z.object({ kind: z.literal('money_out'), ...common, ...paid }).strict(),
  z.object({ kind: z.literal('dividend'), ...common }).strict(),
  z
    .object({
      kind: z.literal('dividend_payment'),
      ...common,
      ...paid,
      dividendId: z.string().uuid(),
      /** the part of `amount` kept back for the tax authority */
      wht: z
        .string()
        .regex(/^\d{1,15}$/, 'Amount in kobo, digits only')
        .optional(),
    })
    .strict(),
]);
export type OwnerEntryInput = z.infer<typeof ownerEntrySchema>;
