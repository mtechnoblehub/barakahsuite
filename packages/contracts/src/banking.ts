import { z } from 'zod';
import { foreignCurrency, fxRate } from './currency.js';

const kobo = z.string().regex(/^\d{1,15}$/, 'Amount in kobo, digits only');
const signedKobo = z
  .string()
  .regex(/^-?\d{1,15}$/, 'Amount in kobo, digits only, negative for money out');
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const text = (max: number) => z.string().trim().max(max);

export const BANK_ACCOUNT_TYPES = ['bank', 'wallet', 'virtual', 'other'] as const;
export type BankAccountType = (typeof BANK_ACCOUNT_TYPES)[number];

export const bankAccountSchema = z
  .object({
    name: text(100).min(2),
    accountType: z.enum(BANK_ACCOUNT_TYPES).optional(),
    bankName: text(100).optional(),
    accountNumber: z
      .string()
      .regex(/^[0-9]{6,20}$/, 'Digits only')
      .optional(),

    bankCode: z
      .string()
      .regex(/^[0-9]{2,6}$/)
      .optional(),

    ledgerAccountId: z.string().uuid().optional(),

    openingBalance: kobo.optional(),

    openingDate: date.optional(),

    /** left out: naira. `openingBalance` is then in this currency, at `openingRate` */
    currency: foreignCurrency.optional(),
    openingRate: fxRate.optional(),
  })
  .strict()
  .refine((v) => !v.bankCode || /^[0-9]{10}$/.test(v.accountNumber ?? ''), {
    message: 'A bank account number is 10 digits',
    path: ['accountNumber'],
  });

/**
 * A corrected opening balance for a bank account: the amount it held on the day the business started recording it
 * (negative when overdrawn), and why it changes. 0 removes the opening balance.
 */
export const bankOpeningBalanceSchema = z
  .object({
    amount: signedKobo,
    date,
    reason: text(300).min(5, 'Say why the opening balance changes'),
    /** the exchange rate, for an account in another currency */
    rate: fxRate.optional(),
  })
  .strict();

export const verifyBankAccountSchema = z
  .object({
    bankCode: z.string().regex(/^[0-9]{2,6}$/),
    accountNumber: z.string().regex(/^[0-9]{10}$/, 'A bank account number is 10 digits'),
  })
  .strict();
export const updateBankAccountSchema = z
  .object({
    name: text(100).min(2).optional(),
    bankName: text(100).nullable().optional(),
    accountNumber: z
      .string()
      .regex(/^[0-9]{6,20}$/)
      .nullable()
      .optional(),
    isActive: z.boolean().optional(),

    bankCode: z
      .string()
      .regex(/^[0-9]{2,6}$/)
      .optional(),
  })
  .strict()
  .refine((v) => !v.bankCode || /^[0-9]{10}$/.test(v.accountNumber ?? ''), {
    message: 'A bank account number is 10 digits',
    path: ['accountNumber'],
  });

const importRow = z
  .object({
    date,
    description: text(300).min(1),
    reference: text(120).optional(),
    amount: signedKobo.refine((v) => BigInt(v) !== 0n, 'Not zero'),
    balance: signedKobo.optional(),
  })
  .strict();

export const importStatementSchema = z
  .object({
    csv: z.string().min(1).max(900_000).optional(),
    content: z.string().min(1).max(900_000).optional(),
    format: z.enum(['auto', 'csv', 'ofx', 'mt940']).optional(),
    rows: z.array(importRow).min(1).max(5000).optional(),
    dateOrder: z.enum(['dmy', 'mdy']).optional(),
    fileName: text(200).optional(),
  })
  .strict()
  .refine(
    (v) => {
      const hasRaw = v.csv !== undefined || v.content !== undefined;
      return hasRaw !== (v.rows !== undefined);
    },
    {
      message: 'Send either csv/content or rows, not both',
      path: ['csv'],
    },
  );

export const matchSchema = z.object({ journalLineId: z.string().uuid() }).strict();

/** One statement line against several entries, or several against one. */
export const matchSeveralSchema = z
  .object({
    statementLineIds: z.array(z.string().uuid()).min(1).max(100),
    journalLineIds: z.array(z.string().uuid()).min(1).max(100),
    /** the two sides differ on purpose: the rest of the larger one stays open */
    partial: z.boolean().optional(),
  })
  .strict()
  .refine((v) => v.statementLineIds.length === 1 || v.journalLineIds.length === 1, {
    message: 'Choose one line on one of the two sides',
    path: ['journalLineIds'],
  });

/** Who is finding out about a line the books do not explain; null hands it back. */
export const assignLineSchema = z
  .object({
    userId: z.string().uuid().nullable(),
    note: z.string().trim().max(300).optional(),
  })
  .strict();

export const bookLineSchema = z
  .object({ accountId: z.string().uuid(), memo: text(200).optional(), rate: fxRate.optional() })
  .strict();

export const reconciliationSchema = z
  .object({ asOf: date, statementBalance: signedKobo, note: text(300).optional() })
  .strict();
export const updateReconciliationSchema = reconciliationSchema.partial().strict();

export const transferSchema = z
  .object({
    fromAccountId: z.string().uuid(),
    toAccountId: z.string().uuid(),
    amount: kobo,
    date,
    reference: text(120).optional(),
    /** what arrived, in the other account's currency, when the two accounts differ */
    toAmount: kobo.optional(),
    /** naira for one unit, when neither side is naira */
    rate: fxRate.optional(),
  })
  .strict();

export const bookQuerySchema = z
  .object({
    from: date.optional(),
    to: date.optional(),
    format: z.enum(['json', 'xlsx', 'pdf']).optional(),
  })
  .strict();

// ------------------------------------------------------------------ virtual accounts

/** A partner bank's key, as GET /virtual-account/banks lists them. */
export const virtualAccountBankKey = z
  .string()
  .trim()
  .regex(/^[a-z0-9_]{2,40}$/, 'Choose a bank');

export const openVirtualAccountSchema = z.object({ bankKey: virtualAccountBankKey }).strict();

/** Development only: pretend someone paid into the business's virtual account. Amount in whole naira. */
export const simulateVirtualPaymentSchema = z
  .object({
    amount: z.number().int().min(1).max(100_000_000),
    payerName: z.string().trim().min(1).max(120).optional(),
    reference: z.string().trim().max(120).optional(),
  })
  .strict();

/** Staff switching a partner bank on or off for new businesses. */
export const updateVirtualAccountBankSchema = z
  .object({
    enabled: z.boolean().optional(),
    name: z.string().trim().min(2).max(100).optional(),
    sortOrder: z.number().int().min(0).max(10_000).optional(),
  })
  .strict();
