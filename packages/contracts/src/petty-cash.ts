import { z } from 'zod';

const kobo = z
  .string()
  .regex(/^\d{1,15}$/, 'Amount in kobo, digits only')
  .refine((v) => BigInt(v) > 0n, 'Amount must be more than zero');
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');

export const PETTY_CASH_VOUCHER_KINDS = ['fund', 'expense', 'replenish'] as const;
export type PettyCashVoucherKind = (typeof PETTY_CASH_VOUCHER_KINDS)[number];

export const pettyCashFundSchema = z
  .object({
    name: z.string().trim().min(2).max(120),
    /** Optional specific cash account; defaults to 1102 Petty cash */
    accountId: z.string().uuid().optional(),
    custodianId: z.string().uuid().optional(),
    floatLimitKobo: kobo,
    singleVoucherLimitKobo: kobo.nullable().optional(),
  })
  .strict()
  .refine(
    (v) =>
      !v.singleVoucherLimitKobo || BigInt(v.singleVoucherLimitKobo) <= BigInt(v.floatLimitKobo),
    {
      message: 'Single voucher limit cannot exceed the float limit',
      path: ['singleVoucherLimitKobo'],
    },
  );

export const updatePettyCashFundSchema = z
  .object({
    name: z.string().trim().min(2).max(120).optional(),
    custodianId: z.string().uuid().nullable().optional(),
    floatLimitKobo: kobo.optional(),
    singleVoucherLimitKobo: kobo.nullable().optional(),
    isActive: z.boolean().optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to change');

export const pettyCashVoucherSchema = z
  .object({
    kind: z.enum(PETTY_CASH_VOUCHER_KINDS),
    date,
    payee: z.string().trim().max(200).optional(),
    description: z.string().trim().min(3).max(300),
    amountKobo: kobo,
    /** Required for 'expense': the expense or asset account debited */
    expenseAccountId: z.string().uuid().optional(),
    /** Optional for 'fund'/'replenish': the bank account money comes from (defaults to BANK_DEFAULT) */
    bankAccountId: z.string().uuid().optional(),
    reference: z.string().trim().max(120).optional(),
  })
  .strict()
  .refine((v) => (v.kind === 'expense' ? Boolean(v.expenseAccountId) : true), {
    message: 'Choose the expense or asset account for this petty cash voucher',
    path: ['expenseAccountId'],
  });

/** Counting the cash in a fund. A difference is posted once a second person agrees. */
export const pettyCashCountSchema = z
  .object({
    countedKobo: z.string().regex(/^\d{1,15}$/, 'Amount in kobo, digits only'),
    note: z.string().trim().max(500).optional(),
  })
  .strict();
