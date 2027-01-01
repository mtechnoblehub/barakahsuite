import { z } from 'zod';
import type { AccountingFramework } from './org.js';

const id = z.string().uuid();
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const kobo = z.string().regex(/^\d{1,15}$/, 'Enter an amount in kobo');
const count = z.string().regex(/^[1-9]\d{0,14}$/, 'Enter a whole number of shares');
const reason = z.string().trim().min(3).max(1000);

// ------------------------------------------------------------------ going concern

export const GOING_CONCERN = {
  going_concern: 'The business can carry on, with no serious doubt',
  material_uncertainty: 'The business can carry on, but there is serious doubt to disclose',
  not_going_concern: 'The business will stop, so the usual basis does not apply',
} as const;
export type GoingConcern = keyof typeof GOING_CONCERN;
export const goingConcernSchema = z
  .object({
    yearEnd: date,
    conclusion: z.enum(Object.keys(GOING_CONCERN) as [GoingConcern, ...GoingConcern[]]),
    /** how far ahead was looked at: at least a year after the year end */
    coversUntil: date,
    basis: z.string().trim().min(20).max(5000),
    plans: z.string().trim().max(5000).optional(),
  })
  .strict()
  .refine((v) => v.conclusion === 'going_concern' || (v.plans ?? '').length >= 10, {
    path: ['plans'],
    message: 'Say what causes the doubt and what is planned about it',
  });

// ------------------------------------------------------------------ operations given up

export const SEGMENT_DIMENSIONS = {
  branch: 'Branch',
  department: 'Department',
  project: 'Project',
} as const;
export type SegmentDimension = keyof typeof SEGMENT_DIMENSIONS;
const dimension = z.enum(
  Object.keys(SEGMENT_DIMENSIONS) as [SegmentDimension, ...SegmentDimension[]],
);
export const discontinuedSchema = z
  .object({
    name: z.string().trim().min(2).max(120),
    dimension,
    refId: id,
    classifiedOn: date,
    reason,
  })
  .strict();
export const endDiscontinuedSchema = z.object({ endedOn: date }).strict();
export const segmentQuerySchema = z
  .object({ from: date.optional(), to: date.optional(), by: dimension })
  .strict();

// ------------------------------------------------------------------ shares

export const SHARE_EVENTS = {
  issue: 'Shares issued',
  buyback: 'Shares bought back',
  bonus: 'Bonus shares given free',
  split: 'Shares split or joined',
} as const;
export type ShareEventKind = keyof typeof SHARE_EVENTS;
export const shareEventSchema = z
  .object({
    kind: z.enum(Object.keys(SHARE_EVENTS) as [ShareEventKind, ...ShareEventKind[]]),
    date,
    shares: count.optional(),
    /** a bonus of 1 for every 4 held; a split of 1 share into 2 */
    ratioNew: z.number().int().min(1).max(100_000).optional(),
    ratioOld: z.number().int().min(1).max(100_000).optional(),
    note: z.string().trim().max(300).optional(),
  })
  .strict()
  .refine(
    (v) =>
      v.kind === 'issue' || v.kind === 'buyback'
        ? v.shares !== undefined && v.ratioNew === undefined && v.ratioOld === undefined
        : v.shares === undefined && v.ratioNew !== undefined && v.ratioOld !== undefined,
    { message: 'Give a number of shares, or the ratio of a bonus or a split', path: ['shares'] },
  );
export const potentialSharesSchema = z
  .object({
    name: z.string().trim().min(2).max(120),
    extraShares: count,
    /** what profit would rise by in a year if they became shares, after tax */
    yearlyEarningsKobo: kobo.optional(),
    from: date,
    to: date.optional(),
  })
  .strict()
  .refine((v) => !v.to || v.to >= v.from, {
    path: ['to'],
    message: 'The last day is before the first',
  });

export interface ShareChange {
  kind: ShareEventKind;
  date: string;
  shares?: bigint;
  ratioNew?: number;
  ratioOld?: number;
}
const dayNo = (d: string) => Math.round(Date.parse(`${d}T00:00:00Z`) / 86_400_000);

/**
 * Ordinary shares at the end of a period, and their average over it by how long each number was out. A bonus or a split
 * brought no money in, so it counts as if it had always been there, `asOf` being the last day such changes are known.
 */
export function weightedShares(events: ShareChange[], from: string, to: string, asOf = to) {
  const list = [...events]
    .filter((e) => e.date <= asOf)
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  /** what one share out before an event has become since: new shares for old, as a fraction */
  const grown = (i: number) => {
    let up = 1n;
    let down = 1n;
    for (const e of list.slice(i)) {
      if (e.kind === 'bonus') {
        up *= BigInt(e.ratioNew! + e.ratioOld!);
        down *= BigInt(e.ratioOld!);
      } else if (e.kind === 'split') {
        up *= BigInt(e.ratioNew!);
        down *= BigInt(e.ratioOld!);
      }
    }
    return { up, down };
  };
  const days = BigInt(dayNo(to) - dayNo(from) + 1);
  let end = 0n;
  // kept in parts of a share, or a third of one would be lost each time
  const UNIT = 1_000_000n;
  let weighted = 0n;
  list.forEach((e, i) => {
    if (e.date > to || !e.shares) return;
    const { up, down } = grown(i + 1);
    const n = ((e.kind === 'buyback' ? -e.shares : e.shares) * up * UNIT) / down;
    const out = e.date <= from ? days : BigInt(dayNo(to) - dayNo(e.date) + 1);
    end += n;
    weighted += n * out;
  });
  return { atEnd: end / UNIT, average: weighted / days / UNIT };
}

/** Earnings for one share in hundredths of a kobo; null without shares. */
export const perShare = (kobo: bigint, shares: bigint) =>
  shares > 0n ? (kobo * 100n) / shares : null;

/**
 * Options and convertibles are counted one by one, the most diluting first, and only while each makes the earnings of
 * one share smaller.
 */
export function dilute(
  earnings: bigint,
  shares: bigint,
  potential: Array<{ name: string; shares: bigint; earnings: bigint }>,
) {
  const used: string[] = [];
  let e = earnings;
  let s = shares;
  if (s <= 0n) return { earnings: e, shares: s, used };
  const ranked = [...potential]
    .filter((p) => p.shares > 0n)
    .sort((a, b) => (a.earnings * b.shares < b.earnings * a.shares ? -1 : 1));
  for (const p of ranked) {
    if (p.earnings * s >= e * p.shares) break;
    e += p.earnings;
    s += p.shares;
    used.push(p.name);
  }
  return { earnings: e, shares: s, used };
}

// ------------------------------------------------------------------ what a framework asks to be disclosed

/** Where an item is answered: a written note, a record, or figures the books already give. */
export interface Disclosure {
  key: string;
  label: string;
  note?: string;
  record?: 'going_concern' | 'shares' | 'segments' | 'approval';
}
const COMMON: Disclosure[] = [
  { key: 'policies', label: 'Accounting policies used', note: 'policies' },
  { key: 'judgements', label: 'Judgements and estimates that matter', note: 'judgements' },
  { key: 'going_concern', label: 'Whether the business can carry on', record: 'going_concern' },
  { key: 'related', label: 'Related parties and dealings with them', note: 'related_parties' },
  { key: 'commitments', label: 'Commitments and contingencies', note: 'commitments' },
  { key: 'restrictions', label: 'Limits on the use of cash and assets', note: 'restrictions' },
  { key: 'events', label: 'What happened after the year end', note: 'events' },
  { key: 'approval', label: 'Who approved the statements, and when', record: 'approval' },
];
const FULL: Disclosure[] = [
  ...COMMON,
  { key: 'risks', label: 'Financial risks and how they are managed', note: 'risks' },
];
const LISTED: Disclosure[] = [
  {
    key: 'segments',
    label: 'Results by segment (companies whose shares are traded)',
    note: 'segments',
  },
  {
    key: 'shares',
    label: 'Earnings per share (companies whose shares are traded)',
    record: 'shares',
  },
];
export const DISCLOSURES: Record<AccountingFramework, Disclosure[]> = {
  simplified_cash: COMMON.filter((d) => ['policies', 'restrictions', 'approval'].includes(d.key)),
  ifrs_sme_2027: COMMON,
  ifrs_19: COMMON,
  ifrs_full: [...FULL, ...LISTED],
  ifrs_18: [
    ...FULL,
    {
      key: 'measures',
      label: 'Performance measures of management’s own, such as EBITDA, and why they help',
      note: 'measures',
    },
    ...LISTED,
  ],
  aaoifi: [
    ...FULL,
    { key: 'shariah', label: 'Shariah supervision and compliance', note: 'shariah' },
    { key: 'zakah', label: 'How Zakah was worked out, and who pays it', note: 'zakah' },
    {
      key: 'account_holders',
      label: 'Investment account holders: how profit is shared, and the reserves kept',
      note: 'account_holders',
    },
    { key: 'charity', label: 'Income that had to be given away', note: 'charity' },
  ],
};

// ------------------------------------------------------------------ cash forecast

export const forecastItemSchema = z
  .object({
    label: z.string().trim().min(2).max(120),
    direction: z.enum(['in', 'out']),
    amountKobo: kobo.refine((v) => BigInt(v) > 0n, 'Enter an amount above zero'),
    dueDate: date,
    repeats: z.enum(['once', 'monthly']).optional(),
    untilDate: date.optional(),
  })
  .strict();
const assumptions = {
  /** how much of what customers owe comes in, in hundredths of a percent */
  collectBp: z.coerce.number().int().min(0).max(10_000),
  /** days after the due date that customers pay, and that the business pays */
  collectLate: z.coerce.number().int().min(0).max(180),
  payLate: z.coerce.number().int().min(0).max(180),
  /** costs above or below what is expected, in hundredths of a percent */
  costsBp: z.coerce.number().int().min(-10_000).max(20_000),
};
export const forecastScenarioSchema = z
  .object({ name: z.string().trim().min(2).max(80), ...assumptions })
  .strict();
export const forecastQuerySchema = z
  .object({
    weeks: z.coerce.number().int().min(4).max(53).optional(),
    scenarioId: z.string().max(40).optional(),
  })
  .strict();
export interface ForecastAssumptions {
  collectBp: number;
  collectLate: number;
  payLate: number;
  costsBp: number;
}
/** Always there to compare with; a business adds its own beside them. */
export const FORECAST_PRESETS: Record<string, { name: string } & ForecastAssumptions> = {
  expected: {
    name: 'Everything on its due date',
    collectBp: 10_000,
    collectLate: 0,
    payLate: 0,
    costsBp: 0,
  },
  slow: {
    name: 'Customers pay 30 days late',
    collectBp: 10_000,
    collectLate: 30,
    payLate: 0,
    costsBp: 0,
  },
  hard: {
    name: 'Customers pay 30 days late and a fifth never do, and costs rise 10%',
    collectBp: 8000,
    collectLate: 30,
    payLate: 0,
    costsBp: 1000,
  },
};

export const RELATED_PARTY_TYPES = [
  'director',
  'shareholder',
  'key_management',
  'subsidiary',
  'associate',
  'family_member',
  'affiliate',
  'other',
] as const;
export type RelatedPartyType = (typeof RELATED_PARTY_TYPES)[number];

const signedKoboStr = z.string().regex(/^-?\d{1,15}$/, 'Amount in kobo, digits only');

export const createRelatedPartySchema = z
  .object({
    partyName: z.string().trim().min(2).max(160),
    relationshipType: z.enum(RELATED_PARTY_TYPES),
    effectiveDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    transactionType: z.string().trim().min(2).max(120),
    description: z.string().trim().min(3).max(600),
    amountKobo: signedKoboStr.default('0'),
    outstandingBalanceKobo: signedKoboStr.default('0'),
    disclosureNotes: z.string().trim().max(1000).optional(),
  })
  .strict();

export const updateRelatedPartySchema = z
  .object({
    outstandingBalanceKobo: signedKoboStr.optional(),
    disclosureNotes: z.string().trim().max(1000).optional(),
    status: z.enum(['active', 'closed']).optional(),
  })
  .strict();
