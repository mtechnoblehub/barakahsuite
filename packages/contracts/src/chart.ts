import { z } from 'zod';
import { JOURNAL_CURRENCIES } from './journal.js';
import { ACCOUNT_CLASS_KEYS } from './ledger.js';

export const ACCOUNT_TYPES = ['asset', 'liability', 'equity', 'income', 'expense'] as const;
export const accountCode = z
  .string()
  .trim()
  .regex(/^[0-9A-Za-z.-]{2,12}$/, 'Use 2 to 12 letters, digits, dots or dashes');

/** What an account can insist every line names. */
export const LINE_DIMENSIONS = {
  contact: 'Customer or supplier',
  project: 'Project',
  fund: 'Fund',
  branch: 'Branch',
  department: 'Department',
} as const;
export type LineDimension = keyof typeof LINE_DIMENSIONS;

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
/** What an account will take. Null clears a rule. */
const accountRules = {
  /** the only currency it takes */
  currency: z.enum(JOURNAL_CURRENCIES).nullable().optional(),
  /** the tax rate it is used with, for reference */
  taxRateId: z.string().uuid().nullable().optional(),
  /** the only fund whose money it may hold */
  fundId: z.string().uuid().nullable().optional(),
  /** the first and last day it may be posted to */
  validFrom: day.nullable().optional(),
  validTo: day.nullable().optional(),
  /** what every new line on it must name */
  requiredDimensions: z
    .array(z.enum(Object.keys(LINE_DIMENSIONS) as [LineDimension, ...LineDimension[]]))
    .max(5)
    .optional(),
};

export const accountSchema = z
  .object({
    code: accountCode,
    name: z.string().trim().min(2).max(120),
    type: z.enum(ACCOUNT_TYPES),
    parentId: z.string().uuid().nullable().optional(),
    isGroup: z.boolean().optional(),
    /** what it is on the statements; see ACCOUNT_CLASSES */
    accountClass: z.enum(ACCOUNT_CLASS_KEYS).optional(),
    /** when it falls due; null follows the account's class */
    term: z.enum(['current', 'non_current']).nullable().optional(),
    description: z.string().trim().max(500).optional(),
    ...accountRules,
  })
  .strict();

export const updateAccountSchema = z
  .object({
    code: accountCode.optional(),
    name: z.string().trim().min(2).max(120).optional(),
    parentId: z.string().uuid().nullable().optional(),
    accountClass: z.enum(ACCOUNT_CLASS_KEYS).optional(),
    /** when it falls due; null follows the account's class */
    term: z.enum(['current', 'non_current']).nullable().optional(),
    description: z.string().trim().max(500).optional(),
    ...accountRules,
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to change');

export const importAccountsSchema = z
  .object({ csv: z.string().min(1).max(400_000), commit: z.boolean() })
  .strict();

export const setMappingSchema = z
  .object({
    accountId: z.string().uuid(),
    /** the first day it applies; today when left out */
    effectiveFrom: day.optional(),
    reason: z.string().trim().min(3).max(300).optional(),
  })
  .strict();
