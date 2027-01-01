import { z } from 'zod';
import { allocationsSchema } from './sales.js';

const kobo = z.string().regex(/^\d{1,15}$/, 'Amount in kobo, digits only');
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const text = (max: number) => z.string().trim().max(max);
const method = z.enum(['cash', 'bank_transfer', 'cheque', 'card', 'pos', 'mobile_money']);

/** Credit a customer holds with us (receipt, credit_note) or we hold with a supplier (payment, supplier_credit_note). */
export const REFUND_SOURCES = [
  'receipt',
  'credit_note',
  'payment',
  'supplier_credit_note',
] as const;
export type RefundSource = (typeof REFUND_SOURCES)[number];

export const refundSchema = z
  .object({
    sourceType: z.enum(REFUND_SOURCES),
    sourceId: z.string().uuid(),
    date,
    amount: kobo,
    method,
    bankAccountId: z.string().uuid().optional(),
    reference: text(120).optional(),
    notes: text(500).optional(),
  })
  .strict();

export const SETTLEMENT_CHANNELS = { pos: 'Card and POS', gateway: 'Online payments' } as const;
export type SettlementChannel = keyof typeof SETTLEMENT_CHANNELS;

export const settlementSchema = z
  .object({
    channel: z.enum(['pos', 'gateway']),
    receiptIds: z.array(z.string().uuid()).min(1).max(500),
    date,
    /** what reached the bank; the rest of the receipts' total was the provider's fee */
    received: kobo,
    bankAccountId: z.string().uuid().optional(),
    reference: text(120).optional(),
  })
  .strict();

export const settlementSettingSchema = z.object({ enabled: z.boolean() }).strict();

/** Taxes a business holds and pays over, and the tax credits each can be settled with instead of money. */
export const TAXES = {
  vat: { label: 'VAT', key: 'VAT_OUTPUT', credits: ['VAT_INPUT', 'VAT_WITHHELD'] },
  wht: { label: 'Withholding tax', key: 'WHT_PAYABLE', credits: [] },
  paye: { label: 'PAYE', key: 'PAYE_PAYABLE', credits: [] },
  pension: { label: 'Pension', key: 'PENSION_PAYABLE', credits: [] },
  nhf: { label: 'National Housing Fund', key: 'NHF_PAYABLE', credits: [] },
  income_tax: {
    label: 'Company income tax',
    key: 'INCOME_TAX_PAYABLE',
    credits: ['WHT_RECEIVABLE'],
  },
  development_levy: {
    label: 'Development levy',
    key: 'DEV_LEVY_PAYABLE',
    credits: [],
  },
} as const;
export type Tax = keyof typeof TAXES;
export const TAX_KEYS = Object.keys(TAXES) as [Tax, ...Tax[]];

export const taxPaymentSchema = z
  .object({
    tax: z.enum(TAX_KEYS),
    date,
    period: text(60).optional(),
    /** money paid; may be 0 when tax credits cover it all */
    amount: kobo,
    credits: z
      .object({
        VAT_INPUT: kobo.optional(),
        VAT_WITHHELD: kobo.optional(),
        WHT_RECEIVABLE: kobo.optional(),
      })
      .strict()
      .optional(),
    method,
    bankAccountId: z.string().uuid().optional(),
    reference: text(120).optional(),
  })
  .strict();

/** Where a refund from the tax authority can come from: tax credits not used, and tax paid that was not owed. */
export const TAX_REFUND_SOURCES = {
  VAT_INPUT: 'VAT you paid suppliers',
  VAT_WITHHELD: 'VAT customers kept back',
  WHT_RECEIVABLE: 'Withholding tax customers kept back',
  VAT_OUTPUT: 'VAT paid over by mistake',
  WHT_PAYABLE: 'Withholding tax paid over by mistake',
  PAYE_PAYABLE: 'PAYE paid over by mistake',
  INCOME_TAX_PAYABLE: 'Company income tax paid over by mistake',
} as const;
export type TaxRefundSource = keyof typeof TAX_REFUND_SOURCES;
export const TAX_REFUND_SOURCE_KEYS = Object.keys(TAX_REFUND_SOURCES) as [
  TaxRefundSource,
  ...TaxRefundSource[],
];
export const taxRefundSchema = z
  .object({
    source: z.enum(TAX_REFUND_SOURCE_KEYS),
    date,
    amount: kobo,
    period: text(60).optional(),
    method,
    bankAccountId: z.string().uuid().optional(),
    reference: text(120).optional(),
  })
  .strict();

/** Says which customer money in a virtual account came from. Without allocations the oldest invoices are paid first. */
export const assignVirtualPaymentSchema = z
  .object({ contactId: z.string().uuid(), allocations: allocationsSchema.optional() })
  .strict();

/** Taxes paid over every month, and when each is usually due. A business checks the day before turning it on. */
export const MONTHLY_TAXES = {
  vat: { dueDay: 21, monthsAfter: 1 },
  wht: { dueDay: 21, monthsAfter: 1 },
  paye: { dueDay: 10, monthsAfter: 1 },
  pension: { dueDay: 7, monthsAfter: 1 },
  nhf: { dueDay: 30, monthsAfter: 1 },
} as const satisfies Partial<Record<Tax, { dueDay: number; monthsAfter: number }>>;
export type MonthlyTax = keyof typeof MONTHLY_TAXES;
export const MONTHLY_TAX_KEYS = Object.keys(MONTHLY_TAXES) as [MonthlyTax, ...MonthlyTax[]];

export const taxCalendarSchema = z
  .object({
    tax: z.enum(MONTHLY_TAX_KEYS),
    dueDay: z.number().int().min(1).max(31),
    monthsAfter: z.number().int().min(0).max(3),
    isActive: z.boolean(),
  })
  .strict();

/** The due date of a month's tax: the last day of the month where it has no such day. */
export function taxDueDate(month: string, dueDay: number, monthsAfter: number): string {
  const [y, m] = month.split('-').map(Number) as [number, number];
  const last = new Date(Date.UTC(y, m - 1 + monthsAfter + 1, 0));
  return `${last.toISOString().slice(0, 8)}${String(Math.min(dueDay, last.getUTCDate())).padStart(2, '0')}`;
}
