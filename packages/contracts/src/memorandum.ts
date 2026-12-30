import { z } from 'zod';
import { JOURNAL_CURRENCIES } from './journal.js';

/** Off-ledger memorandum registers (Accounting Module v2.0, Appendix A9). Never posted to the GL. */
export const MEMORANDUM_REGISTERS = {
  M01: 'Unfulfilled financing commitments',
  M02: 'Assets under management not controlled by operator',
  M03: 'Pledged collateral and custody evidence',
  M04: 'Potential contingent liabilities and guarantees',
  M05: 'Pending payment instruments and transfers not recognised as cash',
  M06: 'Budget commitments and purchase requisitions',
  M07: 'Non-adjusting post-reporting events and disclosure register',
  M08: 'Unaccepted fiscal invoice submission and exception records',
  M09: 'Conditional contributions and obligations pending recognition assessment',
} as const;
export type MemorandumRegisterCode = keyof typeof MEMORANDUM_REGISTERS;
export const MEMORANDUM_REGISTER_CODES = Object.keys(MEMORANDUM_REGISTERS) as [
  MemorandumRegisterCode,
  ...MemorandumRegisterCode[],
];

export const MEMORANDUM_STATUSES = [
  'open',
  'cleared',
  'expired',
  'cancelled',
  'recognised',
] as const;
export type MemorandumStatus = (typeof MEMORANDUM_STATUSES)[number];

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const minor = z.string().regex(/^\d{1,15}$/, 'Amount in minor units, digits only');

export const createMemorandumSchema = z
  .object({
    registerCode: z.enum(MEMORANDUM_REGISTER_CODES),
    reference: z.string().trim().min(2).max(60).optional(),
    title: z.string().trim().min(2).max(200),
    counterparty: z.string().trim().max(200).optional(),
    contactId: z.string().uuid().optional(),
    recordDate: date,
    maturityDate: date.optional(),
    currency: z.enum(JOURNAL_CURRENCIES).default('NGN'),
    amountMinor: minor.default('0'),
    notes: z.string().trim().max(2000).optional(),
  })
  .strict()
  .refine((v) => !v.maturityDate || v.maturityDate >= v.recordDate, {
    message: 'Maturity date cannot be before the record date',
    path: ['maturityDate'],
  });

export const updateMemorandumStatusSchema = z
  .object({
    status: z.enum(['cleared', 'expired', 'cancelled', 'recognised']),
    reason: z.string().trim().min(3, 'Give a reason').max(500),
    linkedEntryId: z.string().uuid().optional(),
  })
  .strict();
