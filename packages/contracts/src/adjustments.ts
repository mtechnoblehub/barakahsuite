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
    basis: z.enum(['value', 'quantity', 'weight']),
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
/** What extra cash in a till turned out to be. */
export const classifySurplusSchema = z
  .object({
    accountId: id,
    note: z.string().trim().min(3).max(300),
    date: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional(),
  })
  .strict();
export const closeTillSchema = z.object({ counted: kobo, note: text(500).optional() }).strict();

const three = z
  .array(z.number().int().min(1).max(3650))
  .length(3)
  .refine((v) => v[0]! < v[1]! && v[1]! < v[2]!, 'Each number of days must be more than the last');
/** `30,60,90`: the last day of the first three late bands of an ageing report. */
export const ageingBandsParam = z
  .string()
  .regex(/^\d{1,4},\d{1,4},\d{1,4}$/, 'Three numbers of days, such as 30,60,90')
  .transform((v) => v.split(',').map(Number))
  .pipe(three);

/** How much of what customers owe is not expected, by how late it is. Rates in hundredths of a percent. */
export const creditLossRatesSchema = z
  .object({ bands: three, rates: z.array(z.number().int().min(0).max(10_000)).length(5) })
  .strict();
export const applyCreditLossSchema = z.object({ date, reason: text(500).min(3) }).strict();

/** Part of a receipt taken off an invoice, to another invoice of the customer or back to their credit. */
export const moveAllocationSchema = z
  .object({
    fromInvoiceId: id,
    toInvoiceId: id.optional(),
    amount: kobo.refine((v) => BigInt(v) > 0n, 'The amount must be above zero'),
    reason: text(300).min(3),
  })
  .strict()
  .refine((v) => v.fromInvoiceId !== v.toInvoiceId, {
    message: 'Choose a different invoice',
    path: ['toInvoiceId'],
  });

export const DEPOSIT_DIRECTIONS = {
  paid: 'Paid to someone',
  received: 'Received from someone',
} as const;
export type DepositDirection = keyof typeof DEPOSIT_DIRECTIONS;
export const securityDepositSchema = z
  .object({
    direction: z.enum(['paid', 'received']),
    contactId: id,
    date,
    dueBack: date.optional(),
    amount: kobo.refine((v) => BigInt(v) > 0n, 'The amount must be above zero'),
    method,
    bankAccountId: id.optional(),
    description: text(300).min(3),
  })
  .strict();
/** Money handed back, or kept by whoever held it: then it is a cost or an income. */
export const settleDepositSchema = z
  .discriminatedUnion('kind', [
    z
      .object({ kind: z.literal('returned'), date, amount: kobo, note: text(300).min(3), ...money })
      .strict(),
    z
      .object({
        kind: z.literal('kept'),
        date,
        amount: kobo,
        note: text(300).min(3),
        accountId: id,
      })
      .strict(),
  ])
  .refine((v) => BigInt(v.amount) > 0n, {
    message: 'The amount must be above zero',
    path: ['amount'],
  });
