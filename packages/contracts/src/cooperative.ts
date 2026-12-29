import { z } from 'zod';
import { contactSchema } from './sales.js';

const kobo = z.string().regex(/^\d{1,15}$/, 'Amount in kobo, digits only');
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const text = (max: number) => z.string().trim().max(max);
const id = z.string().uuid();

/** Where a member's money sits. A fee belongs to the cooperative, so it sits nowhere. */
export type CoopPot = 'shares' | 'contributions' | 'savings' | 'welfare' | 'ajo' | 'surplus';
export const COOP_POTS: Record<CoopPot, string> = {
  shares: 'Shares',
  contributions: 'Refundable contributions',
  savings: 'Savings',
  welfare: 'Welfare',
  ajo: 'Ajo/Esusu',
  surplus: 'Share of surplus to collect',
};
export const COOP_PAYMENTS = {
  fee: { label: 'Membership fee', out: false, pot: null },
  shares: { label: 'Shares bought', out: false, pot: 'shares' },
  contribution: { label: 'Refundable contribution', out: false, pot: 'contributions' },
  savings: { label: 'Savings paid in', out: false, pot: 'savings' },
  welfare: { label: 'Welfare contribution', out: false, pot: 'welfare' },
  ajo: { label: 'Ajo contribution', out: false, pot: 'ajo' },
  shares_back: { label: 'Shares given back', out: true, pot: 'shares' },
  contribution_back: { label: 'Contribution given back', out: true, pot: 'contributions' },
  savings_out: { label: 'Savings withdrawn', out: true, pot: 'savings' },
  welfare_benefit: { label: 'Welfare benefit', out: true, pot: 'welfare' },
  ajo_payout: { label: 'Ajo collected', out: true, pot: 'ajo' },
  surplus_paid: { label: 'Share of surplus paid', out: true, pot: 'surplus' },
} as const satisfies Record<string, { label: string; out: boolean; pot: CoopPot | null }>;
export type CoopPaymentKind = keyof typeof COOP_PAYMENTS;
export const COOP_PAYMENT_KINDS = Object.keys(COOP_PAYMENTS) as [
  CoopPaymentKind,
  ...CoopPaymentKind[],
];

export const coopSettingsSchema = z
  .object({
    /** true: given back when a member asks, so a debt. False: a stake in the cooperative */
    sharesRefundable: z.boolean(),
    sharePrice: kobo.refine((v) => v !== '0' && !/^0+$/.test(v), 'The price must be above zero'),
  })
  .strict();

export const coopMemberSchema = z
  .object({
    /** someone already in the contacts */
    contactId: id.optional(),
    person: contactSchema.pick({ name: true, phone: true, email: true, address: true }).optional(),
    number: text(30).min(1).optional(),
    joinedOn: date,
  })
  .strict()
  .refine((v) => (v.contactId === undefined) !== (v.person === undefined), {
    message: 'Choose a contact or enter a new person',
  });
export const coopLeaveSchema = z.object({ leftOn: date }).strict();

export const coopPaymentSchema = z
  .object({
    memberId: id,
    kind: z.enum(COOP_PAYMENT_KINDS),
    date,
    amount: kobo,
    method: z
      .enum(['cash', 'bank_transfer', 'cheque', 'card', 'pos', 'mobile_money'])
      .default('cash'),
    bankAccountId: id.optional(),
    reference: text(120).optional(),
    note: text(300).optional(),
    groupId: id.optional(),
    round: z.number().int().min(1).max(200).optional(),
    /** money the books already hold: only the member's own record is added */
    alreadyInBooks: z.boolean().optional(),
  })
  .strict()
  .refine(
    (v) =>
      v.kind === 'ajo' || v.kind === 'ajo_payout'
        ? v.groupId !== undefined && v.round !== undefined
        : v.groupId === undefined && v.round === undefined,
    { message: 'Ajo payments need a group and a round, and only they do' },
  )
  .refine((v) => !v.alreadyInBooks || !COOP_PAYMENTS[v.kind].out, {
    message: 'Only money that came in can be marked as already in the books',
  });

export const coopGoalSchema = z
  .object({ name: text(80).min(2), target: kobo, setAside: kobo, byDate: date.nullable() })
  .strict();
export const coopGoalUpdateSchema = z
  .object({ setAside: kobo.optional(), isOpen: z.boolean().optional() })
  .strict();

export const AJO_EVERY = { week: 'Week', fortnight: 'Two weeks', month: 'Month' } as const;
export const coopGroupSchema = z
  .object({
    name: text(80).min(2),
    amount: kobo,
    every: z.enum(['week', 'fortnight', 'month']),
    startsOn: date,
    /** in the order they collect */
    memberIds: z.array(id).min(2).max(200),
  })
  .strict()
  .refine((v) => new Set(v.memberIds).size === v.memberIds.length, {
    message: 'Each member collects once in a cycle',
    path: ['memberIds'],
  });

/** Not by savings: savings are a debt to the member, and a return on a debt would be interest. */
export const SURPLUS_BASES = {
  shares: 'By the shares each member holds',
  purchases: 'By what each member bought this year',
  equal: 'The same for every member',
} as const;
export const coopDistributionSchema = z
  .object({ asOf: date, basis: z.enum(['shares', 'purchases', 'equal']), total: kobo })
  .strict();

const quantity = z.string().regex(/^\d{1,9}(\.\d{1,3})?$/, 'Enter a quantity such as 2 or 1.5');
export const coopOrderSchema = z
  .object({
    title: text(120).min(2),
    unitPrice: kobo,
    taxRateBp: z.number().int().min(0).max(10_000).default(0),
    itemId: id.optional(),
    closesOn: date,
  })
  .strict();
export const coopOrderLinesSchema = z
  .object({ lines: z.array(z.object({ memberId: id, quantity }).strict()).max(500) })
  .strict()
  .refine((v) => new Set(v.lines.map((l) => l.memberId)).size === v.lines.length, {
    message: 'Each member has one line',
    path: ['lines'],
  });
