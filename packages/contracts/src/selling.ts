import { z } from 'zod';
import { lineSchema } from './sales.js';

const kobo = z.string().regex(/^\d{1,15}$/, 'Amount in kobo, digits only');
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const text = (max: number) => z.string().trim().max(max);
const method = z.enum(['cash', 'bank_transfer', 'cheque', 'card', 'pos', 'mobile_money']);
const id = z.string().uuid();
const money = {
  date,
  amount: kobo,
  method,
  bankAccountId: id.optional(),
  reference: text(120).optional(),
};
const oneEarner = (v: { userId?: string; agentId?: string }) =>
  (v.userId === undefined) !== (v.agentId === undefined);
const ONE_EARNER = 'Choose a member of the team or an outside agent, not both';

export const COMMISSION_BASES = {
  invoiced: 'When the invoice is issued',
  collected: 'As the customer pays',
} as const;
export type CommissionBasis = keyof typeof COMMISSION_BASES;

/** With neither a person nor an agent, the rate is for everyone on the team who makes a sale. */
export const commissionRateSchema = z
  .object({
    userId: id.optional(),
    agentId: id.optional(),
    rateBp: z.number().int().min(1).max(10_000),
    basis: z.enum(['invoiced', 'collected']),
    startsOn: date,
  })
  .strict()
  .refine((v) => !(v.userId && v.agentId), { message: ONE_EARNER });
export const endCommissionRateSchema = z.object({ endsOn: date }).strict();
export const agentCustomersSchema = z.object({ customerIds: z.array(id).max(1000) }).strict();
export const commissionRunSchema = z.object({ upTo: date }).strict();
export const commissionPaymentSchema = z
  .object({
    userId: id.optional(),
    agentId: id.optional(),
    ...money,
    /** withholding tax kept back from an outside agent, inside `amount` */
    wht: kobo.optional(),
  })
  .strict()
  .refine(oneEarner, { message: ONE_EARNER });

export const marketplaceSchema = z
  .object({ name: text(80).min(2), isActive: z.boolean().optional() })
  .strict();

const orderBase = {
  marketplaceId: id,
  /** the marketplace's own order number: the same one cannot be recorded twice */
  orderRef: text(80).min(1),
  date,
  /** record it although a sale of the same amount was made on the same day */
  notDuplicate: z.boolean().optional(),
};
export const marketplaceOrderSchema = z.discriminatedUnion('role', [
  /** our goods: the whole price is our sale, and the marketplace's cut is a cost */
  z
    .object({
      role: z.literal('principal'),
      ...orderBase,
      branchId: id.optional(),
      lines: z.array(lineSchema).min(1).max(100),
    })
    .strict(),
  /** someone else's goods: only our commission is income, the rest is owed to them */
  z
    .object({
      role: z.literal('agent'),
      ...orderBase,
      ownerId: id,
      description: text(300).min(1),
      gross: kobo,
      /** our commission before VAT */
      commission: kobo,
      commissionVat: kobo.optional(),
    })
    .strict(),
]);
export const marketplaceReturnSchema = z
  .object({ date, reason: text(500).min(3), restock: z.boolean() })
  .strict();
export const marketplacePayoutSchema = z
  .object({
    marketplaceId: id,
    movementIds: z.array(id).min(1).max(1000),
    date,
    /** what reached the bank */
    received: kobo,
    /** the part of what was kept that was for delivery; the rest was the marketplace's commission */
    delivery: kobo.optional(),
    bankAccountId: id.optional(),
    reference: text(120).optional(),
  })
  .strict();
export const ownerPaymentSchema = z.object({ ownerId: id, ...money }).strict();
