import { z } from 'zod';

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const kobo = z.string().regex(/^\d{1,15}$/, 'Amount in kobo, digits only');
const signedKobo = z.string().regex(/^-?\d{1,15}$/, 'Signed amount in kobo, digits only');

export const TAX_FILING_TYPES = {
  vat: 'Value Added Tax (VAT)',
  wht: 'Withholding Tax (WHT)',
  paye: 'Pay-As-You-Earn (PAYE)',
  cit: 'Company Income Tax (CIT)',
  development_levy: 'Development Levy',
  other: 'Other Statutory Tax',
} as const;
export type TaxFilingType = keyof typeof TAX_FILING_TYPES;
export const TAX_FILING_TYPE_KEYS = Object.keys(TAX_FILING_TYPES) as [
  TaxFilingType,
  ...TaxFilingType[],
];

export const DEFERRED_TAX_CATEGORIES = {
  ppe: 'Property, plant & equipment',
  receivables: 'Receivables & impairment allowances',
  provisions: 'Provisions & accruals',
  leases: 'Leases / right-of-use assets',
  tax_losses: 'Unused tax losses & credits',
  other: 'Other temporary differences',
} as const;
export type DeferredTaxCategory = keyof typeof DEFERRED_TAX_CATEGORIES;
export const DEFERRED_TAX_CATEGORY_KEYS = Object.keys(DEFERRED_TAX_CATEGORIES) as [
  DeferredTaxCategory,
  ...DeferredTaxCategory[],
];

/** Computes taxable profit from accounting profit + net book-to-tax adjustments (disallowable expenses less allowances). */
export function computeTaxableProfit(
  accountingProfitKobo: bigint,
  adjustmentsKobo: bigint,
): bigint {
  return accountingProfitKobo + adjustmentsKobo;
}

/** Applies an effective-dated basis-point rate (e.g. 3000 = 30.00%, 400 = 4.00%) to a positive taxable base. */
export function computeTaxFromRateBp(baseKobo: bigint, rateBp: number): bigint {
  if (baseKobo <= 0n || rateBp <= 0) return 0n;
  return (baseKobo * BigInt(rateBp) + 5_000n) / 10_000n;
}

/**
 * IAS 12 temporary difference and deferred tax calculation.
 * - Asset: carrying > taxBase => taxable difference => Deferred Tax Liability (DTL); carrying < taxBase => DTA.
 * - Liability: carrying > taxBase => deductible difference => Deferred Tax Asset (DTA); carrying < taxBase => DTL.
 */
export function computeDeferredTax(
  carryingKobo: bigint,
  taxBaseKobo: bigint,
  rateBp: number,
  basisType: 'asset' | 'liability',
): { temporaryDiffKobo: bigint; kind: 'asset' | 'liability'; amountKobo: bigint } {
  const diff = carryingKobo - taxBaseKobo;
  const absDiff = diff < 0n ? -diff : diff;
  const amountKobo = computeTaxFromRateBp(absDiff, rateBp);
  const isDtl = basisType === 'asset' ? diff >= 0n : diff < 0n;
  return {
    temporaryDiffKobo: diff,
    kind: isDtl ? 'liability' : 'asset',
    amountKobo,
  };
}

export const createTaxFilingSchema = z
  .object({
    taxType: z.enum(TAX_FILING_TYPE_KEYS),
    authority: z.string().trim().min(2).max(120).default('NRS'),
    periodLabel: z.string().trim().min(2).max(60),
    periodStart: date,
    periodEnd: date,
    dueDate: date,
    accountingProfitKobo: signedKobo.optional(),
    taxAdjustmentsKobo: signedKobo.default('0'),
    /** Effective-dated rate in basis points (e.g. 3000 for 30%, 400 for 4%). Never hardcoded. */
    rateBp: z.number().int().min(0).max(10_000).optional(),
    /** Optional explicit assessed amount; if omitted and profit+rateBp are given, computed automatically. */
    assessedKobo: kobo.optional(),
    notes: z.string().trim().max(1000).optional(),
  })
  .strict()
  .refine((v) => v.periodEnd >= v.periodStart, {
    message: 'Period end date cannot be before period start date',
    path: ['periodEnd'],
  });

export const accrueTaxFilingSchema = z
  .object({
    date,
  })
  .strict();

export const markTaxFiledSchema = z
  .object({
    filingReference: z.string().trim().min(2).max(120),
    filedDate: date.optional(),
  })
  .strict();

export const createDeferredTaxSchema = z
  .object({
    asOfDate: date,
    title: z.string().trim().min(2).max(200),
    category: z.enum(DEFERRED_TAX_CATEGORY_KEYS),
    basisType: z.enum(['asset', 'liability']),
    carryingAmountKobo: signedKobo,
    taxBaseKobo: signedKobo,
    rateBp: z.number().int().min(1).max(10_000),
    recognitionDestination: z.enum(['pnl', 'oci', 'equity']).default('pnl'),
    postToLedger: z.boolean().default(true),
    notes: z.string().trim().max(1000).optional(),
  })
  .strict();

export const createWhtCertificateSchema = z
  .object({
    certificateNo: z.string().trim().min(2).max(100),
    issuedDate: date,
    taxAuthority: z.string().trim().min(2).max(120).default('FIRS / NRS'),
    contactId: z.string().uuid().optional(),
    amountKobo: kobo,
    notes: z.string().trim().max(500).optional(),
  })
  .strict();

export const applyWhtCertificateSchema = z
  .object({
    filingId: z.string().uuid().optional(),
    notes: z.string().trim().max(500).optional(),
  })
  .strict();

/** What NRS gave the business when it enrolled for e-invoicing. */
export const eInvoiceSetupSchema = z
  .object({
    businessId: z
      .string()
      .trim()
      .uuid('The business ID from the NRS portal is a long code with dashes'),
    serviceId: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^[A-Z0-9]{4,12}$/, 'The service ID is 4 to 12 letters and numbers'),
    city: z.string().trim().min(2).max(100),
    /** used for lines whose item has no code of its own */
    productCode: z
      .string()
      .trim()
      .regex(/^\d{4}(\.\d{2,6})?$/, 'A code such as 2523.10 for goods, or 6201 for a service'),
  })
  .strict();

export const submitFiscalInvoiceSchema = z
  .object({
    sourceType: z.enum(['sales_invoice', 'credit_note', 'debit_note']),
    sourceId: z.string().uuid(),
    accessPoint: z.string().trim().min(2).max(80).default('nrs_sandbox'),
  })
  .strict();

export const recordFiscalResponseSchema = z
  .object({
    status: z.enum(['accepted', 'rejected']),
    authorityReference: z.string().trim().min(2).max(120).optional(),
    rejectionReason: z.string().trim().min(3).max(500).optional(),
  })
  .strict()
  .refine(
    (v) => (v.status === 'accepted' ? Boolean(v.authorityReference) : Boolean(v.rejectionReason)),
    {
      message: 'Accepted responses need an authority reference; rejected responses need a reason',
    },
  );
