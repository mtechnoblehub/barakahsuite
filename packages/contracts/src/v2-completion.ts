import { z } from 'zod';

const kobo = z
  .string()
  .regex(/^\d{1,15}$/, 'Amount in kobo, digits only')
  .refine((v) => BigInt(v) > 0n, 'Amount must be more than zero');
const koboOrZero = z.string().regex(/^\d{1,15}$/, 'Amount in kobo, digits only');
const signedKobo = z.string().regex(/^-?\d{1,15}$/, 'Signed amount in kobo, digits only');
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');

export const VOUCHER_CATEGORIES = {
  receipt: 'Receipt voucher',
  payment: 'Payment voucher',
  contra: 'Contra voucher',
  journal: 'Journal voucher',
  credit_debit: 'Credit / debit note voucher',
  petty_cash: 'Petty cash voucher',
  revaluation: 'Revaluation voucher',
  write_off: 'Impairment / write-off voucher',
  period_close: 'Period close voucher',
  opening: 'Opening balance voucher',
} as const;
export type VoucherCategory = keyof typeof VOUCHER_CATEGORIES;
export const VOUCHER_CATEGORY_KEYS = Object.keys(VOUCHER_CATEGORIES) as [
  VoucherCategory,
  ...VoucherCategory[],
];

/** Computes IFRS 3 goodwill or bargain purchase gain from consideration + NCI - identifiable net assets FV. */
export function computeGoodwill(
  considerationKobo: bigint,
  nciKobo: bigint,
  netAssetsFvKobo: bigint,
): { goodwillKobo: bigint; bargainPurchaseKobo: bigint } {
  const diff = considerationKobo + nciKobo - netAssetsFvKobo;
  return diff >= 0n
    ? { goodwillKobo: diff, bargainPurchaseKobo: 0n }
    : { goodwillKobo: 0n, bargainPurchaseKobo: -diff };
}

/** Computes unrealised intercompany profit still sitting in closing inventory. */
export function computeUnrealisedInventoryProfit(
  intercompanyProfitKobo: bigint,
  unsoldPercentBp: number,
): bigint {
  if (intercompanyProfitKobo <= 0n || unsoldPercentBp <= 0) return 0n;
  return (intercompanyProfitKobo * BigInt(unsoldPercentBp) + 5_000n) / 10_000n;
}

export const createSnapshotSchema = z
  .object({
    statementType: z.enum([
      'profit_and_loss',
      'balance_sheet',
      'cash_flow',
      'oci',
      'trial_balance',
    ]),
    periodLabel: z.string().trim().min(2).max(60),
    fromDate: date.optional(),
    asOfDate: date,
  })
  .strict();

export const restateSnapshotSchema = z
  .object({
    reason: z.string().trim().min(5, 'Provide a clear restatement reason').max(500),
  })
  .strict();

const productionQuantity = z
  .string()
  .regex(/^\d{1,9}(\.\d{1,3})?$/, 'Enter a quantity with up to 3 decimals')
  .refine((v) => Number(v) > 0, 'The quantity must be above zero');

export const createProductionBatchSchema = z
  .object({
    /** the stock item this batch makes */
    productItemId: z.string().uuid(),
    date,
    warehouseId: z.string().uuid().optional(),
    /** taken out of stock at what they cost */
    materials: z
      .array(z.object({ itemId: z.string().uuid(), quantity: productionQuantity }).strict())
      .min(1)
      .max(100),
    notes: z.string().trim().max(500).optional(),
  })
  .strict();

export const productionOverheadSchema = z
  .object({
    date,
    amountKobo: kobo,
    description: z.string().trim().min(3).max(300),
  })
  .strict();

export const completeProductionSchema = z
  .object({
    date,
    abnormalWasteKobo: koboOrZero.default('0'),
    /** how many good units came out; left out only when everything was wasted */
    finishedQuantity: productionQuantity.optional(),
    warehouseId: z.string().uuid().optional(),
    /** only for a batch started before batches were tied to an item */
    productItemId: z.string().uuid().optional(),
    notes: z.string().trim().max(500).optional(),
  })
  .strict();

export const createIntangibleProjectSchema = z
  .object({
    title: z.string().trim().min(2).max(200),
    phase: z.enum(['research', 'development']),
    criteriaMet: z.boolean().default(false),
    criteriaEvidence: z.string().trim().max(500).optional(),
    usefulLifeMonths: z.number().int().min(1).max(240).optional(),
  })
  .strict()
  .refine(
    (v) => (v.phase === 'development' && v.criteriaMet ? Boolean(v.criteriaEvidence) : true),
    {
      message: 'Document feasibility & viability evidence before capitalising development costs',
      path: ['criteriaEvidence'],
    },
  );

export const intangibleSpendSchema = z
  .object({
    date,
    amountKobo: kobo,
    description: z.string().trim().min(3).max(300),
    bankAccountId: z.string().uuid().optional(),
  })
  .strict();

export const intangibleAmortiseSchema = z
  .object({
    date,
    amountKobo: kobo,
    notes: z.string().trim().max(500).optional(),
  })
  .strict();

export const createAcquisitionSchema = z
  .object({
    subsidiaryName: z.string().trim().min(2).max(200),
    acquisitionDate: date,
    ownershipBp: z.number().int().min(5001).max(10_000),
    considerationKobo: koboOrZero,
    nciKobo: koboOrZero.default('0'),
    netAssetsFvKobo: signedKobo,
    /** the part of that fair value which is not in the company's own books */
    fairValueUpliftKobo: signedKobo.default('0'),
    companyId: z.string().uuid().optional(),
    investmentAccountId: z.string().uuid().optional(),
    notes: z.string().trim().max(1000).optional(),
  })
  .strict()
  .refine((v) => Boolean(v.companyId) === Boolean(v.investmentAccountId), {
    message: 'Choose both the company in the group and the account its cost was recorded in',
    path: ['investmentAccountId'],
  });

/** Brings an acquisition recorded on its own into the group statements. */
export const linkAcquisitionSchema = z
  .object({
    companyId: z.string().uuid(),
    investmentAccountId: z.string().uuid(),
    fairValueUpliftKobo: signedKobo.default('0'),
  })
  .strict();

export const transitionIntangibleSchema = z
  .object({
    date,
    usefulLifeMonths: z.number().int().min(1).max(600),
    criteriaNote: z.string().trim().min(5).max(500),
  })
  .strict();

export const disposeIntangibleSchema = z
  .object({
    date,
    proceedsKobo: koboOrZero.default('0'),
    bankAccountId: z.string().uuid().optional(),
    reason: z.string().trim().min(3).max(500),
  })
  .strict();

export const createInvestmentPropertySchema = z
  .object({
    code: z.string().trim().min(2).max(24),
    name: z.string().trim().min(2).max(160),
    location: z.string().trim().max(240).optional(),
    acquisitionDate: date,
    costKobo: kobo,
    valuationModel: z.enum(['fair_value', 'cost']).default('fair_value'),
    notes: z.string().trim().max(500).optional(),
  })
  .strict();

export const revalueInvestmentPropertySchema = z
  .object({
    valuationDate: date,
    newFairValueKobo: koboOrZero,
    valuerName: z.string().trim().min(2).max(160),
    basis: z.string().trim().min(3).max(240),
  })
  .strict();

export const createIas19ScheduleSchema = z
  .object({
    planName: z.string().trim().min(2).max(160),
    valuationDate: date,
    openingObligationKobo: koboOrZero,
    currentServiceCostKobo: koboOrZero,
    netFinanceCostKobo: koboOrZero,
    benefitsPaidKobo: koboOrZero.default('0'),
    actuarialRemeasurementOciKobo: signedKobo.default('0'),
    discountRateBp: z.coerce.number().int().min(0).max(5000),
    salaryGrowthBp: z.coerce.number().int().min(0).max(5000).default(0),
    actuaryName: z.string().trim().min(2).max(160),
  })
  .strict();

export const upsertIas29IndexSchema = z
  .object({
    periodMonth: z.string().regex(/^\d{4}-\d{2}$/, 'Use YYYY-MM'),
    cpiIndex: z.coerce.number().positive(),
    source: z.string().trim().min(2).max(120).default('NBS CPI'),
  })
  .strict();
