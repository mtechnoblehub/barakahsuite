import { z } from 'zod';
import { invoiceSchema, lineSchema } from './sales.js';
import { billSchema } from './purchases.js';
import { TEMPLATE_FREQUENCIES } from './close.js';

const kobo = z.string().regex(/^\d{1,15}$/, 'Amount in kobo, digits only');
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const text = (max: number) => z.string().trim().max(max);
const method = z.enum(['cash', 'bank_transfer', 'cheque', 'card', 'pos', 'mobile_money']);
const id = z.string().uuid();

/** Changes to what is owed that are neither a payment nor a credit note. `approval`: a second person agrees first. */
export const ADJUSTMENTS = {
  bad_debt_allowance: { label: 'Set aside for bad debts', approval: true },
  bad_debt_release: { label: 'Bad debt allowance released', approval: true },
  bad_debt_write_off: { label: 'Bad debt written off', approval: true },
  bad_debt_recovery: { label: 'Bad debt recovered', approval: false },
  retention_held: { label: 'Retention held', approval: false },
  retention_released: { label: 'Retention released', approval: false },
  chargeback_opened: { label: 'Card payment disputed', approval: false },
  chargeback_won: { label: 'Dispute won', approval: false },
  chargeback_lost: { label: 'Dispute lost', approval: true },
  chargeback_returned: { label: 'Dispute lost, customer owes again', approval: false },
} as const;
export type AdjustmentKind = keyof typeof ADJUSTMENTS;
export const ADJUSTMENT_KINDS = Object.keys(ADJUSTMENTS) as [AdjustmentKind, ...AdjustmentKind[]];

const base = { date, amount: kobo, reason: text(500).min(3) };
const money = { method, bankAccountId: id.optional() };
export const adjustmentSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('bad_debt_allowance'), ...base, contactId: id.optional() }).strict(),
  z.object({ kind: z.literal('bad_debt_release'), ...base, contactId: id.optional() }).strict(),
  z.object({ kind: z.literal('bad_debt_write_off'), ...base, invoiceId: id }).strict(),
  z.object({ kind: z.literal('bad_debt_recovery'), ...base, parentId: id, ...money }).strict(),
  z
    .object({
      kind: z.literal('retention_held'),
      ...base,
      invoiceId: id.optional(),
      billId: id.optional(),
      /** when it should be released */
      dueDate: date.optional(),
    })
    .strict(),
  z.object({ kind: z.literal('retention_released'), ...base, parentId: id }).strict(),
  z
    .object({
      kind: z.literal('chargeback_opened'),
      ...base,
      receiptId: id,
      bankAccountId: id.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('chargeback_won'),
      ...base,
      parentId: id,
      bankAccountId: id.optional(),
    })
    .strict(),
  z.object({ kind: z.literal('chargeback_lost'), ...base, parentId: id }).strict(),
  z.object({ kind: z.literal('chargeback_returned'), ...base, parentId: id }).strict(),
]);
export type AdjustmentInput = z.infer<typeof adjustmentSchema>;

export const decisionSchema = z
  .object({ decision: z.enum(['approved', 'rejected']), note: text(500).optional() })
  .strict()
  .refine((v) => v.decision === 'approved' || (v.note ?? '').length >= 3, {
    message: 'Say why',
    path: ['note'],
  });

/** An extra charge to a customer on top of an invoice already sent. */
export const debitNoteSchema = z
  .object({
    invoiceId: id,
    issueDate: date,
    dueDate: date.optional(),
    reason: text(500).min(3),
    lines: z.array(lineSchema).min(1).max(200),
  })
  .strict();

const schedule = {
  name: text(120).min(2),
  frequency: z.enum(TEMPLATE_FREQUENCIES),
  firstDate: date,
  endDate: date.optional(),
  /** days to pay; left out, the customer's or supplier's own terms */
  dueDays: z.number().int().min(0).max(365).optional(),
};
export const recurringDocumentSchema = z
  .discriminatedUnion('kind', [
    z
      .object({
        kind: z.literal('invoice'),
        ...schedule,
        document: invoiceSchema.omit({ issueDate: true, dueDate: true }).strict(),
      })
      .strict(),
    z
      .object({
        kind: z.literal('bill'),
        ...schedule,
        document: billSchema.omit({ billDate: true, dueDate: true, supplierRef: true }).strict(),
      })
      .strict(),
  ])
  .refine((v) => !v.endDate || v.endDate >= v.firstDate, {
    message: 'The last date is before the first',
    path: ['endDate'],
  });

/** Freight, duty and similar charges added to what goods cost. */
export const landedCostSchema = z
  .object({
    date,
    /** the bill the charge is on, and the account it was recorded in */
    costBillId: id,
    accountId: id,
    amount: kobo,
    basis: z.enum(['value', 'quantity']),
    /** the bills the goods came on */
    goodsBillIds: z.array(id).min(1).max(20),
  })
  .strict();

export const openTillSchema = z
  .object({
    openingFloat: kobo,
    /** where the float was taken from; left out when it is already in the cash account */
    floatAccountId: id.optional(),
    branchId: id.optional(),
  })
  .strict();
export const closeTillSchema = z.object({ counted: kobo, note: text(500).optional() }).strict();
