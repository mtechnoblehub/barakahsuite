import { z } from 'zod';

const kobo = z
  .string()
  .regex(/^\d{1,15}$/, 'Amount in kobo, digits only')
  .refine((v) => BigInt(v) > 0n, 'Amount must be more than zero');
const koboOrZero = z.string().regex(/^\d{1,15}$/, 'Amount in kobo, digits only');
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');

export const POOL_MANDATES = ['unrestricted', 'restricted'] as const;
export type PoolMandate = (typeof POOL_MANDATES)[number];

export const createInvestmentPoolSchema = z
  .object({
    name: z.string().trim().min(2).max(150),
    mandate: z.enum(POOL_MANDATES),
    assetAccountId: z.string().uuid(),
    shariahApprovalRef: z.string().trim().min(2).max(120),
    notes: z.string().trim().max(1000).optional(),
  })
  .strict();

/** Money put into a pool, an investment already in the books given to it, or money taken back out. */
export const poolMovementSchema = z
  .object({
    kind: z.enum(['funded', 'already_held', 'withdrawn']),
    date,
    amountKobo: kobo,
    bankAccountId: z.string().uuid().optional(),
    notes: z.string().trim().max(500).optional(),
  })
  .strict();

export const poolTransferSchema = z
  .object({
    sourcePoolId: z.string().uuid(),
    destinationPoolId: z.string().uuid(),
    date,
    amountKobo: kobo,
    valuationBasis: z.string().trim().min(3).max(300),
  })
  .strict()
  .refine((v) => v.sourcePoolId !== v.destinationPoolId, {
    message: 'Source and destination pools must be different',
    path: ['destinationPoolId'],
  });

export const poolReserveSchema = z
  .object({
    reserveType: z.enum(['per', 'irr']),
    date,
    amountKobo: kobo,
    /** Approved pool result / fund component account debited */
    sourceAccountId: z.string().uuid(),
    beneficiaryNote: z.string().trim().min(3).max(300),
    shariahRef: z.string().trim().min(2).max(120),
  })
  .strict();

export const createQuasiEquitySchema = z
  .object({
    investorName: z.string().trim().min(2).max(200),
    poolId: z.string().uuid().optional(),
    mandate: z.enum(POOL_MANDATES),
    profitShareBp: z.number().int().min(1).max(10_000),
    shariahRef: z.string().trim().min(2).max(120),
  })
  .strict();

export const quasiEquityMovementSchema = z
  .object({
    kind: z.enum(['subscription', 'redemption']),
    date,
    amountKobo: kobo,
    bankAccountId: z.string().uuid().optional(),
    notes: z.string().trim().max(500).optional(),
  })
  .strict();

export const createAumHoldingSchema = z
  .object({
    clientName: z.string().trim().min(2).max(200),
    custodianName: z.string().trim().min(2).max(200),
    assetDescription: z.string().trim().min(3).max(300),
    mandate: z.string().trim().min(2).max(200),
    units: z.coerce.number().min(0),
    valuationKobo: koboOrZero,
    valuationDate: date,
    notes: z.string().trim().max(1000).optional(),
  })
  .strict();

export const recordAumFeeSchema = z
  .object({
    date,
    amountKobo: kobo,
    receivedInCash: z.boolean().default(false),
    bankAccountId: z.string().uuid().optional(),
    description: z.string().trim().min(3).max(300),
  })
  .strict();

export const releasePoolReserveSchema = z
  .object({
    reserveKind: z.enum(['per', 'irr']),
    date,
    amountKobo: kobo,
    description: z.string().trim().min(3).max(300),
  })
  .strict();

export const updateAumHoldingSchema = z
  .object({
    valuationKobo: koboOrZero.optional(),
    valuationDate: date.optional(),
    units: z.coerce.number().min(0).optional(),
    status: z.enum(['active', 'closed']).optional(),
    notes: z.string().trim().max(1000).optional(),
  })
  .strict();

export const createTakafulOperatorFundSchema = z
  .object({
    code: z.string().trim().min(2).max(24),
    name: z.string().trim().min(2).max(150),
    model: z.enum(['wakala', 'mudarabah', 'hybrid']).default('wakala'),
    wakalaFeeBp: z.coerce.number().int().min(0).max(5000).default(1500),
    surplusShareParticipantBp: z.coerce.number().int().min(0).max(10000).default(7000),
  })
  .strict();

export const recordTakafulOperatorTxnSchema = z
  .object({
    txnType: z.enum([
      'contribution',
      'claim_paid',
      'qard_support',
      'qard_repayment',
      'surplus_distribution',
    ]),
    txnDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD'),
    amountKobo: z
      .string()
      .regex(/^\d{1,15}$/)
      .refine((v) => BigInt(v) > 0n, 'Amount must be greater than zero'),
    counterparty: z.string().trim().max(150).optional(),
    description: z.string().trim().min(2).max(400),
  })
  .strict();

export const createUnitFundSchema = z
  .object({
    code: z.string().trim().min(2).max(24),
    name: z.string().trim().min(2).max(150),
    currency: z.string().trim().length(3).default('NGN'),
    initialNavPerUnitKobo: z
      .string()
      .regex(/^\d{1,15}$/)
      .refine((v) => BigInt(v) > 0n, 'Initial NAV per unit must be positive')
      .default('10000'),
    managementFeeBp: z.coerce.number().int().min(0).max(1000).default(150),
  })
  .strict();

export const recordUnitFundTxnSchema = z
  .object({
    txnType: z.enum(['subscription', 'redemption', 'nav_valuation', 'dividend_distribution']),
    txnDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD'),
    investorName: z.string().trim().max(150).optional(),
    amountKobo: z
      .string()
      .regex(/^\d{1,15}$/)
      .refine((v) => BigInt(v) > 0n, 'Amount must be greater than zero'),
    notes: z.string().trim().max(400).optional(),
  })
  .strict();
