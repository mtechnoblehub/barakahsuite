import { z } from 'zod';

const kobo = z.string().regex(/^\d{1,15}$/, 'Amount in kobo, digits only');
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');

export const NISAB_STANDARDS = ['gold', 'silver'] as const;
export type NisabStandard = (typeof NISAB_STANDARDS)[number];

export const ISLAMIC_FUND_TYPES = [
  'zakah',
  'sadaqah',
  'waqf',
  'qard_hasan',
  'general_donation',
  'grant',
  'commercial',
  'owner_capital',
  'financier',
  'mudarabah',
  'musharakah',
  'cooperative',
  'welfare',
  'project',
] as const;
export type IslamicFundType = (typeof ISLAMIC_FUND_TYPES)[number];

export const ISLAMIC_PAYMENT_METHODS = [
  'cash',
  'bank_transfer',
  'card',
  'pos',
  'mobile_money',
  'in_kind',
] as const;

export const WAQF_ASSET_TYPES = [
  'land',
  'building',
  'equipment',
  'investment',
  'cash_waqf',
  'other',
] as const;
export type WaqfAssetType = (typeof WAQF_ASSET_TYPES)[number];

/** The eight recipients of Zakah (asnaf, Qur'an 9:60). */
export const ZAKAH_ASNAF = [
  'faqir',
  'miskin',
  'amil',
  'muallaf',
  'riqab',
  'gharimin',
  'fisabilillah',
  'ibn_sabil',
] as const;
export type ZakahAsnaf = (typeof ZAKAH_ASNAF)[number];

/** Beneficiary categories: the asnaf, plus general welfare for those helped from Sadaqah, Waqf and other funds. */
export const BENEFICIARY_CATEGORIES = [...ZAKAH_ASNAF, 'general_welfare'] as const;
export type BeneficiaryCategory = (typeof BENEFICIARY_CATEGORIES)[number];

export const BENEFICIARY_CATEGORY_LABEL: Record<BeneficiaryCategory, string> = {
  faqir: 'Al-Fuqara (the poor)',
  miskin: 'Al-Masakin (the needy)',
  amil: 'Al-Amilin (Zakah administrators)',
  muallaf: "Al-Mu'allafah (new Muslims, hearts to be reconciled)",
  riqab: 'Ar-Riqab (freeing captives)',
  gharimin: 'Al-Gharimin (people in debt)',
  fisabilillah: 'Fi Sabilillah (in the cause of Allah)',
  ibn_sabil: 'Ibn as-Sabil (stranded travellers)',
  general_welfare: 'General welfare (not a Zakah category)',
};

export const FUND_TYPE_LABEL: Record<IslamicFundType, string> = {
  zakah: 'Zakah',
  sadaqah: 'Sadaqah',
  waqf: 'Waqf',
  qard_hasan: 'Qard Hasan',
  general_donation: 'General donation',
  grant: 'Grant',
  commercial: 'Commercial',
  owner_capital: 'Owner capital',
  financier: 'Financier',
  mudarabah: 'Mudarabah',
  musharakah: 'Musharakah',
  cooperative: 'Cooperative',
  welfare: 'Welfare',
  project: 'Project',
};

/** Whose money a fund holds: the organisation's own fund, or money it holds and passes on for others. */
export const FUND_TREATMENTS = ['own', 'agency'] as const;
export type FundTreatment = (typeof FUND_TREATMENTS)[number];
export const FUND_TREATMENT_LABEL: Record<FundTreatment, string> = {
  own: 'Our own fund',
  agency: 'Held for others',
};

export const updateZakahSettingsSchema = z
  .object({
    nisabStandard: z.enum(NISAB_STANDARDS).optional(),
    calculationMethod: z.enum(['net_zakatable_assets', 'working_capital', 'manual']).optional(),
    hawlDayHijri: z.coerce.number().int().min(1).max(30).optional(),
    hawlMonthHijri: z.coerce.number().int().min(1).max(12).optional(),
    rateBps: z.coerce.number().int().min(1).max(1000).optional(),
    accrualEnabled: z.boolean().optional(),
    defaultBeneficiaryId: z.string().uuid().nullable().optional(),
    nisabOverrideKobo: kobo.nullable().optional(),
    nisabOverrideReason: z.string().trim().max(300).nullable().optional(),
    hawlStartDate: isoDate.nullable().optional(),
  })
  .strict();

export const createZakahAssessmentSchema = z
  .object({
    mode: z.enum(['ledger', 'manual']),
    assessmentDate: isoDate,
    nisabStandard: z.enum(NISAB_STANDARDS).default('gold'),
    cashAndBankKobo: kobo.optional(),
    receivablesKobo: kobo.optional(),
    inventoryKobo: kobo.optional(),
    shortTermInvestmentsKobo: kobo.optional(),
    deductibleLiabilitiesKobo: kobo.optional(),
    /** other amounts to add to or take off the Zakah base, each with its reason */
    adjustments: z
      .array(
        z
          .object({
            label: z.string().trim().min(2).max(120),
            amountKobo: kobo.refine((v) => BigInt(v) > 0n, 'Adjustment must be more than zero'),
            effect: z.enum(['add', 'deduct']),
            reason: z.string().trim().min(3).max(300),
          })
          .strict(),
      )
      .max(20)
      .optional(),
    /** 'owner': a sole proprietor's own Zakah, paid by the business as drawings and never its expense */
    payer: z.enum(['business', 'owner']).default('business'),
    overrideReason: z.string().trim().max(300).optional(),
  })
  .strict();

export const recordZakahPaymentSchema = z
  .object({
    amountKobo: kobo.refine((v) => BigInt(v) > 0n, 'Payment amount must be positive'),
    paidDate: isoDate,
    method: z.enum(ISLAMIC_PAYMENT_METHODS),
    recipientName: z.string().trim().min(2).max(200),
    beneficiaryId: z.string().uuid().optional(),
    bankAccountId: z.string().uuid().optional(),
    /** paid in kind: the account that held what was given */
    givenFromAccountId: z.string().uuid().optional(),
    notes: z.string().trim().max(500).optional(),
  })
  .strict();

export const reverseZakahPaymentSchema = z
  .object({ date: isoDate, reason: z.string().trim().min(3).max(300) })
  .strict();

export const createIslamicFundSchema = z
  .object({
    code: z
      .string()
      .trim()
      .min(2)
      .max(24)
      .regex(/^[A-Z0-9_-]+$/),
    name: z.string().trim().min(2).max(150),
    fundType: z.enum(ISLAMIC_FUND_TYPES),
    purpose: z.string().trim().min(3).max(500),
    restricted: z.boolean().default(true),
    openingBalanceKobo: kobo.default('0'),
    openingDate: isoDate.optional(),
    /** the opening money is already counted in the books, in a bank balance for example */
    openingInBooks: z.boolean().default(false),
    accountId: z.string().uuid().optional(),
    /** left out, the organisation's usual choice */
    treatment: z.enum(FUND_TREATMENTS).optional(),
    /** the bank account that holds this fund's money; left out, it is kept apart in its own account */
    bankAccountId: z.string().uuid().optional(),
    administrator: z.string().trim().max(160).optional(),
    /** whose money it is, when it is held for others */
    ownerName: z.string().trim().max(160).optional(),
    currency: z.string().trim().length(3).default('NGN'),
  })
  .strict();

export const updateIslamicFundSchema = z
  .object({
    name: z.string().trim().min(2).max(120).optional(),
    purpose: z.string().trim().min(3).max(500).optional(),
    administrator: z.string().trim().max(160).optional(),
    status: z.enum(['active', 'closed', 'archived']).optional(),
  })
  .strict();

export const createIslamicDonorSchema = z
  .object({
    donorType: z.enum(['individual', 'organisation']),
    name: z.string().trim().min(2).max(180),
    email: z.string().trim().email().max(200).optional(),
    phone: z.string().trim().max(40).optional(),
    anonymous: z.boolean().default(false),
  })
  .strict();

export const createIslamicCampaignSchema = z
  .object({
    fundId: z.string().uuid(),
    name: z.string().trim().min(2).max(180),
    description: z.string().trim().max(1000).optional(),
    targetAmountKobo: kobo.refine((v) => BigInt(v) > 0n, 'Target must be positive'),
    startDate: isoDate,
    endDate: isoDate.optional(),
    paymentUrl: z
      .string()
      .trim()
      .url('Enter a valid payment link URL')
      .max(500)
      .refine((v) => /^https?:\/\//i.test(v), 'Payment link must start with http:// or https://')
      .optional(),
  })
  .strict();

/**
 * What a donation was. Money and cash are posted to the books; items are counted into the donated
 * items list by quantity and unit, with no price; "other" (help in kind that is not stock, such as a
 * service) is described, and may carry a value.
 */
export const DONATION_KINDS = ['money', 'cash', 'items', 'other'] as const;
export type DonationKind = (typeof DONATION_KINDS)[number];
export const DONATION_KIND_LABEL: Record<DonationKind, string> = {
  money: 'Money (transfer, card, POS, mobile money)',
  cash: 'Cash',
  items: 'Items (food, clothes, materials)',
  other: 'Other (services, use of property)',
};

/** Units donated items are counted in; any other short unit may be typed. */
export const STOCK_UNITS = [
  'pieces',
  'bags',
  'cartons',
  'packs',
  'boxes',
  'bundles',
  'sets',
  'bottles',
  'tins',
  'kg',
  'g',
  'litres',
  'metres',
  'yards',
] as const;

const quantity = z
  .union([z.number(), z.string().regex(/^\d{1,11}(\.\d{1,3})?$/, 'Up to 3 decimal places')])
  .transform((v) => Number(v))
  .refine((v) => Number.isFinite(v) && v > 0, 'Quantity must be more than zero');

export const donatedItemLineSchema = z
  .object({
    /** an item already on the list ... */
    itemId: z.string().uuid().optional(),
    /** ... or a new one, added to the list as it is received */
    name: z.string().trim().min(2).max(120).optional(),
    unit: z.string().trim().min(1).max(30).optional(),
    quantity,
  })
  .strict()
  .refine((l) => Boolean(l.itemId) || (Boolean(l.name) && Boolean(l.unit)), {
    message: 'Choose an item, or give a new item a name and unit',
  });

export const recordDonationSchema = z
  .object({
    donorId: z.string().uuid().optional(),
    fundId: z.string().uuid(),
    campaignId: z.string().uuid().optional(),
    /** what was given; worked out from the method when left out */
    kind: z.enum(DONATION_KINDS).optional(),
    amountKobo: kobo.default('0'),
    donationDate: isoDate,
    method: z.enum(ISLAMIC_PAYMENT_METHODS).optional(),
    description: z.string().trim().max(500).optional(),
    items: z.array(donatedItemLineSchema).max(50).optional(),
    notes: z.string().trim().max(500).optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    const kind =
      v.kind ?? (v.method === 'cash' ? 'cash' : v.method === 'in_kind' ? 'items' : 'money');
    if ((kind === 'money' || kind === 'cash') && BigInt(v.amountKobo) <= 0n)
      ctx.addIssue({
        code: 'custom',
        path: ['amountKobo'],
        message: 'Donation amount must be positive',
      });
    if (kind === 'money' && !v.method)
      ctx.addIssue({ code: 'custom', path: ['method'], message: 'Say how the money was given' });
    // older callers send only a method: the stricter rules apply when the kind is given
    if (v.kind === 'items' && !v.items?.length)
      ctx.addIssue({ code: 'custom', path: ['items'], message: 'List the items given' });
    if (v.kind === 'other' && !v.description)
      ctx.addIssue({ code: 'custom', path: ['description'], message: 'Describe what was given' });
  });

export const createStockItemSchema = z
  .object({
    name: z.string().trim().min(2).max(120),
    unit: z.string().trim().min(1).max(30),
    category: z.string().trim().max(60).optional(),
    description: z.string().trim().max(300).optional(),
  })
  .strict();

export const ISSUE_RECIPIENT_TYPES = ['individual', 'cluster'] as const;

export const issueItemsSchema = z
  .object({
    /** one beneficiary, or a group such as a village, camp or school */
    recipientType: z.enum(ISSUE_RECIPIENT_TYPES),
    beneficiaryId: z.string().uuid().optional(),
    clusterName: z.string().trim().min(2).max(160).optional(),
    clusterSize: z.coerce.number().int().min(1).max(1_000_000).optional(),
    location: z.string().trim().max(200).optional(),
    projectId: z.string().uuid().optional(),
    issueDate: isoDate,
    purpose: z.string().trim().min(3).max(500),
    lines: z
      .array(z.object({ itemId: z.string().uuid(), quantity }).strict())
      .min(1, 'Add at least one item')
      .max(50),
    /** when the items were given a value: the fund they belong to and what these were worth */
    fundId: z.string().uuid().optional(),
    valueKobo: kobo.optional(),
  })
  .strict()
  .refine((v) => Boolean(v.fundId) === Boolean(v.valueKobo && BigInt(v.valueKobo) > 0n), {
    message: 'Give both the fund and the value, or neither',
    path: ['valueKobo'],
  })
  .superRefine((v, ctx) => {
    if (v.recipientType === 'individual' && !v.beneficiaryId)
      ctx.addIssue({ code: 'custom', path: ['beneficiaryId'], message: 'Choose the beneficiary' });
    if (v.recipientType === 'cluster' && (!v.clusterName || !v.clusterSize))
      ctx.addIssue({
        code: 'custom',
        path: ['clusterName'],
        message: 'Name the group and say how many people are in it',
      });
  });

export const createBeneficiarySchema = z
  .object({
    name: z.string().trim().min(2).max(180),
    category: z.enum(BENEFICIARY_CATEGORIES),
    phone: z.string().trim().max(40).optional(),
    householdSize: z.coerce.number().int().min(1).max(50).optional(),
    address: z.string().trim().max(300).optional(),
    notes: z.string().trim().max(500).optional(),
  })
  .strict();

export const createDisbursementSchema = z
  .object({
    fundId: z.string().uuid(),
    beneficiaryId: z.string().uuid(),
    amountKobo: kobo.refine((v) => BigInt(v) > 0n, 'Disbursement amount must be positive'),
    purpose: z.string().trim().min(3).max(500),
    disbursementDate: isoDate,
    method: z.enum(ISLAMIC_PAYMENT_METHODS),
    /** the programme (project) this disbursement serves */
    projectId: z.string().uuid().optional(),
  })
  .strict();

export const decideDisbursementSchema = z
  .object({
    decision: z.enum(['approved', 'rejected']),
    note: z.string().trim().max(500).optional(),
  })
  .strict();

/** The deed that made it Waqf, and who the founder named to benefit from it. */
const waqfDeed = {
  deedReference: z.string().trim().max(120).optional(),
  deedDate: isoDate.nullable().optional(),
  beneficiaries: z
    .array(
      z
        .object({
          name: z.string().trim().min(2).max(160),
          sharePercent: z.number().positive().max(100).optional(),
        })
        .strict(),
    )
    .max(50)
    .refine(
      (v) => v.reduce((t, b) => t + (b.sharePercent ?? 0), 0) <= 100.0001,
      'The shares add up to more than 100%',
    )
    .optional(),
};
export const updateWaqfAssetSchema = z
  .object({ purpose: z.string().trim().min(3).max(500).optional(), ...waqfDeed })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to change');
export const createWaqfAssetSchema = z
  .object({
    assetCode: z.string().trim().min(2).max(40),
    name: z.string().trim().min(2).max(180),
    assetType: z.enum(WAQF_ASSET_TYPES),
    capitalValueKobo: kobo.refine((v) => BigInt(v) > 0n, 'Capital value must be positive'),
    purpose: z.string().trim().min(3).max(500),
    acquiredDate: isoDate,
    /** endowed by a donor (the usual case), bought with Waqf money, or built */
    acquisitionType: z.enum(['purchased', 'built', 'donated']).default('donated'),
    donorName: z.string().trim().max(200).optional(),
    ...waqfDeed,
    /** the Waqf fund it belongs to: this is what puts it in the books */
    fundId: z.string().uuid().optional(),
  })
  .strict();

/** Income, upkeep and distributions; then changes in what the asset itself is worth, and its sale. */
export const WAQF_TXN_TYPES = [
  'income',
  'expense',
  'distribution',
  'impairment',
  'valuation_gain',
  'disposal',
  'corpus_addition',
  'income_reinvestment',
] as const;
export type WaqfTxnType = (typeof WAQF_TXN_TYPES)[number];

export const recordWaqfTransactionSchema = z
  .object({
    txnType: z.enum(WAQF_TXN_TYPES),
    amountKobo: kobo.refine((v) => BigInt(v) > 0n, 'Amount must be positive'),
    txnDate: isoDate,
    description: z.string().trim().min(3).max(500),
    beneficiaryId: z.string().uuid().optional(),
    /** who allowed upkeep to be paid from Waqf capital, when income does not cover it */
    authority: z.string().trim().min(5).max(500).optional(),
  })
  .strict();

export const createQardHasanLoanSchema = z
  .object({
    employeeId: z.string().uuid().optional(),
    beneficiaryId: z.string().uuid().optional(),
    fundId: z.string().uuid().optional(),
    principalKobo: kobo.refine((v) => BigInt(v) > 0n, 'Principal must be positive'),
    /** Months to repay over. Optional when a monthly repayment is given: the tenure then follows from it. */
    tenureMonths: z.coerce.number().int().min(1).max(120).optional(),
    /** The repayment rate: what is repaid each month (for staff, deducted from each regular payroll run). */
    monthlyRepaymentKobo: kobo
      .refine((v) => BigInt(v) > 0n, 'Monthly repayment must be positive')
      .optional(),
    disbursedDate: isoDate,
    /** When repayment starts: the first instalment's due date, and for staff the first payroll month deducted. */
    firstDueDate: isoDate,
    purpose: z.string().trim().min(3).max(500),
    /** For a staff loan: deduct repayments from payroll automatically. Defaults to true. */
    deductViaPayroll: z.boolean().optional(),
    /** How a staff loan was paid out, for the ledger: cash, or the default bank account. Defaults to bank transfer. */
    disbursementMethod: z.enum(['cash', 'bank_transfer']).optional(),
  })
  .strict()
  .refine((v) => Boolean(v.employeeId || v.beneficiaryId), {
    message: 'Select a staff member or beneficiary',
    path: ['employeeId'],
  })
  .refine((v) => v.tenureMonths !== undefined || v.monthlyRepaymentKobo !== undefined, {
    message: 'Give a monthly repayment or a tenure',
    path: ['monthlyRepaymentKobo'],
  })
  .refine(
    (v) =>
      v.monthlyRepaymentKobo === undefined ||
      BigInt(v.monthlyRepaymentKobo) <= BigInt(v.principalKobo),
    {
      message: 'Monthly repayment cannot be more than the amount lent',
      path: ['monthlyRepaymentKobo'],
    },
  )
  .refine(
    (v) =>
      v.monthlyRepaymentKobo === undefined ||
      (BigInt(v.principalKobo) + BigInt(v.monthlyRepaymentKobo) - 1n) /
        BigInt(v.monthlyRepaymentKobo) <=
        120n,
    {
      message: 'At this monthly repayment the loan would take more than 120 months',
      path: ['monthlyRepaymentKobo'],
    },
  )
  .refine((v) => v.firstDueDate >= v.disbursedDate, {
    message: 'Repayment cannot start before the loan is given',
    path: ['firstDueDate'],
  });

export const recordQardHasanRepaymentSchema = z
  .object({
    amountKobo: kobo.refine((v) => BigInt(v) > 0n, 'Repayment amount must be positive'),
    paidDate: isoDate,
    method: z.enum(ISLAMIC_PAYMENT_METHODS),
    reference: z.string().trim().max(120).optional(),
  })
  .strict();

export const recordPurificationEntrySchema = z
  .object({
    direction: z.enum(['inflow', 'designation', 'disbursement']),
    amountKobo: kobo.refine((v) => BigInt(v) > 0n, 'Amount must be positive'),
    entryDate: isoDate,
    sourceOrRecipient: z.string().trim().min(2).max(200),
    notes: z.string().trim().min(3).max(500),
    method: z.enum(ISLAMIC_PAYMENT_METHODS).default('bank_transfer'),
    shariahReference: z.string().trim().max(120).optional(),
  })
  .strict();

export const decidePurificationSchema = z
  .object({
    decision: z.enum(['approve', 'reject']),
    shariahReference: z.string().trim().max(120).optional(),
    reason: z.string().trim().max(500).optional(),
  })
  .strict();

// ---------------------------------------------------------------- Zakah & Waqf workspace (foundation plan)

export const updateIslamicDonorSchema = z
  .object({
    donorType: z.enum(['individual', 'organisation']).optional(),
    name: z.string().trim().min(2).max(180).optional(),
    email: z.string().trim().email().max(200).nullable().optional(),
    phone: z.string().trim().max(40).nullable().optional(),
    anonymous: z.boolean().optional(),
  })
  .strict();

export const updateBeneficiarySchema = z
  .object({
    name: z.string().trim().min(2).max(180).optional(),
    category: z.enum(BENEFICIARY_CATEGORIES).optional(),
    phone: z.string().trim().max(40).nullable().optional(),
    householdSize: z.coerce.number().int().min(1).max(50).nullable().optional(),
    address: z.string().trim().max(300).nullable().optional(),
    notes: z.string().trim().max(500).nullable().optional(),
    status: z.enum(['active', 'inactive']).optional(),
  })
  .strict();

export const createFundAllocationSchema = z
  .object({
    fundId: z.string().uuid(),
    projectId: z.string().uuid(),
    amountKobo: kobo.refine((v) => BigInt(v) > 0n, 'Allocation amount must be positive'),
    allocationDate: isoDate,
    note: z.string().trim().max(500).optional(),
  })
  .strict();

export const foundationPeriodSchema = z
  .object({
    from: isoDate.optional(),
    to: isoDate.optional(),
  })
  .strict();

// ---------------------------------------------------------------- Foundation accreditation & featuring

export const FOUNDATION_FOCUS = ['zakah', 'waqf', 'zakah_waqf'] as const;

/** A Zakah & Waqf organisation asking to be listed among the accredited foundations businesses remit to. */
export const foundationAccreditationSchema = z
  .object({
    name: z.string().trim().min(3).max(180),
    registrationNo: z.string().trim().min(3).max(60),
    email: z.string().trim().email().max(180),
    phone: z.string().trim().max(40).optional(),
    focus: z.enum(FOUNDATION_FOCUS),
    description: z.string().trim().min(20).max(1000),
    location: z.string().trim().max(160).optional(),
    website: z.string().trim().url().max(200).optional(),
    bankName: z.string().trim().min(2).max(120),
    bankAccountNo: z
      .string()
      .trim()
      .regex(/^\d{10}$/, 'Account number is 10 digits'),
    bankAccountName: z.string().trim().min(2).max(180),
    note: z.string().trim().max(500).optional(),
  })
  .strict();

export const foundationFeatureRequestSchema = z
  .object({ note: z.string().trim().max(500).optional() })
  .strict();

export const foundationRequestDecisionSchema = z
  .object({
    decision: z.enum(['approved', 'declined']),
    note: z.string().trim().max(500).optional(),
  })
  .strict()
  .refine((v) => v.decision === 'approved' || Boolean(v.note), {
    message: 'Say why the request is declined',
    path: ['note'],
  });

// ---------------------------------------------------------------- Fund accounting (accounting framework, phase 5)

const positive = (message: string) => kobo.refine((v) => BigInt(v) > 0n, message);

export const fundSettingsSchema = z.object({ defaultTreatment: z.enum(FUND_TREATMENTS) }).strict();

/** Gives an older fund accounts of its own: what it holds is moved out of the shared account. */
export const setUpFundAccountsSchema = z
  .object({
    treatment: z.enum(FUND_TREATMENTS),
    date: isoDate,
    /** where the money sits from now on; left out, in the account kept for this kind of fund */
    bankAccountId: z.string().uuid().optional(),
    administrator: z.string().trim().max(160).optional(),
    ownerName: z.string().trim().max(160).optional(),
  })
  .strict();

export const requestFundMovementSchema = z
  .object({
    kind: z.enum(['transfer', 'administration']),
    fundId: z.string().uuid(),
    toFundId: z.string().uuid().optional(),
    amountKobo: positive('Amount must be more than zero'),
    date: isoDate,
    reason: z.string().trim().min(3).max(500),
    /** the ruling, donor's permission or decision that allows a restricted fund to be used this way */
    authority: z.string().trim().min(5).max(500).optional(),
  })
  .strict()
  .refine((v) => (v.kind === 'transfer') === Boolean(v.toFundId), {
    message: 'Choose the fund to move the money to',
    path: ['toFundId'],
  });

export const decideFundMovementSchema = z
  .object({
    decision: z.enum(['approved', 'rejected']),
    note: z.string().trim().max(500).optional(),
  })
  .strict();

export const CHARITY_KINDS = ['sadaqah', 'waqf'] as const;
/** Sadaqah or Waqf a business gives away from its own money. */
export const recordCharitySchema = z
  .object({
    kind: z.enum(CHARITY_KINDS),
    recipient: z.string().trim().min(2).max(200),
    amountKobo: positive('Amount must be more than zero'),
    date: isoDate,
    method: z.enum(['cash', 'bank_transfer']),
    bankAccountId: z.string().uuid().optional(),
    reference: z.string().trim().max(120).optional(),
    notes: z.string().trim().max(500).optional(),
  })
  .strict();

export const waiveQardSchema = z
  .object({
    amountKobo: positive('Amount must be more than zero'),
    date: isoDate,
    reason: z.string().trim().min(3).max(500),
  })
  .strict();

/** What is expected never to be repaid. Zero takes an earlier estimate away. */
export const qardAllowanceSchema = z
  .object({ allowanceKobo: kobo, date: isoDate, reason: z.string().trim().min(3).max(500) })
  .strict();

export const rescheduleQardSchema = z
  .object({
    monthlyRepaymentKobo: positive('Monthly repayment must be positive'),
    firstDueDate: isoDate,
    reason: z.string().trim().min(3).max(500),
  })
  .strict();

/** Puts a loan or Waqf asset recorded before funds had accounts into the books. */
export const bringIntoBooksSchema = z
  .object({ date: isoDate, fundId: z.string().uuid().optional() })
  .strict();

export const receiveQardSchema = z
  .object({
    lenderName: z.string().trim().min(2).max(200),
    /** the financier it belongs to, when they are in the list of financiers */
    partyId: z.string().uuid().optional(),
    amountKobo: positive('Amount must be more than zero'),
    receivedDate: isoDate,
    dueDate: isoDate.optional(),
    purpose: z.string().trim().min(3).max(500),
    method: z.enum(['cash', 'bank_transfer']),
    bankAccountId: z.string().uuid().optional(),
  })
  .strict()
  .refine((v) => !v.dueDate || v.dueDate >= v.receivedDate, {
    message: 'It cannot fall due before it is received',
    path: ['dueDate'],
  });

export const settleQardReceivedSchema = z
  .object({
    /** 'waiver': the lender forgave this part */
    kind: z.enum(['repayment', 'waiver']),
    amountKobo: positive('Amount must be more than zero'),
    date: isoDate,
    method: z.enum(['cash', 'bank_transfer']).default('bank_transfer'),
    bankAccountId: z.string().uuid().optional(),
    note: z.string().trim().max(500).optional(),
  })
  .strict()
  .refine((v) => v.kind === 'repayment' || (v.note?.length ?? 0) >= 3, {
    message: 'Say how the lender agreed to forgive it',
    path: ['note'],
  });

export const createQardApplicationSchema = z
  .object({
    beneficiaryId: z.string().uuid(),
    fundId: z.string().uuid().optional(),
    requestedKobo: positive('Requested amount must be greater than zero'),
    tenureMonths: z.coerce.number().int().min(1).max(120),
    purpose: z.string().trim().min(3).max(500),
    eligibilityScore: z.coerce.number().int().min(0).max(100).optional(),
    eligibilityNotes: z.string().trim().max(500).optional(),
    guarantorName: z.string().trim().max(150).optional(),
    guarantorPhone: z.string().trim().max(40).optional(),
  })
  .strict();

export const decideQardApplicationSchema = z
  .object({
    decision: z.enum(['under_review', 'approved', 'rejected']),
    eligibilityScore: z.coerce.number().int().min(0).max(100).optional(),
    decisionNote: z.string().trim().max(500).optional(),
  })
  .strict();

export const disburseQardApplicationSchema = z
  .object({
    disbursedDate: isoDate,
    firstDueDate: isoDate,
    method: z.enum(['cash', 'bank_transfer']).default('bank_transfer'),
    bankAccountId: z.string().uuid().optional(),
    fundId: z.string().uuid().optional(),
  })
  .strict();

export const updateQardHardshipSchema = z
  .object({
    hardshipStatus: z.enum(['none', 'requested', 'approved_deferral', 'waived_to_sadaqah']),
    reason: z.string().trim().min(3).max(500).optional(),
    deferredUntil: isoDate.nullable().optional(),
  })
  .strict();
