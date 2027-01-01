import type { PostingLine } from '../core/ledger/domain/posting.js';

export {
  DEFAULT_VAT_BP,
  divRound,
  documentTotals,
  lineAmounts,
  type LineAmounts,
  type LineInput,
  type Totals,
} from '@barakah/contracts';
import type { Totals } from '@barakah/contracts';

export type InvoiceStatus =
  | 'draft'
  | 'submitted'
  | 'partially_paid'
  | 'paid'
  | 'overdue'
  | 'cancelled';

export function invoiceStatus(i: {
  issued: boolean;
  cancelled: boolean;
  total: bigint;
  settled: bigint;
  dueDate: string;
  today: string;
}): InvoiceStatus {
  if (i.cancelled) return 'cancelled';
  if (!i.issued) return 'draft';
  if (i.settled >= i.total) return 'paid';
  if (i.settled > 0n) return 'partially_paid';
  if (i.dueDate < i.today) return 'overdue';
  return 'submitted';
}

export type Bucket = 'current' | 'd1_30' | 'd31_60' | 'd61_90' | 'over_90';
export const BUCKETS: Bucket[] = ['current', 'd1_30', 'd31_60', 'd61_90', 'over_90'];
const DAY = 86_400_000;
export function ageingBucket(
  dueDate: string,
  asOf: string,
  [first, second, third]: number[] = [30, 60, 90],
): Bucket {
  const late = Math.floor((Date.parse(asOf) - Date.parse(dueDate)) / DAY);
  if (late <= 0) return 'current';
  if (late <= first!) return 'd1_30';
  if (late <= second!) return 'd31_60';
  if (late <= third!) return 'd61_90';
  return 'over_90';
}

export function spreadByWeight(total: bigint, weights: bigint[]): bigint[] {
  const sum = weights.reduce((s, w) => s + w, 0n);
  if (sum <= 0n) return weights.map((_, i) => (i === 0 ? total : 0n));
  let left = total;
  return weights.map((w, i) => {
    const share = i === weights.length - 1 ? left : (total * w) / sum;
    left -= share;
    return share;
  });
}

export function invoiceLines(
  t: Totals & { vatWithheld?: bigint },
  contactId: string,
  branchId?: string,
  cost: bigint = 0n,

  revenue?: Array<{ accountCode?: string; net: bigint }>,
): PostingLine[] {
  const earned: PostingLine[] = revenue?.length
    ? revenue
        .filter((r) => r.net > 0n)
        .map((r) =>
          r.accountCode
            ? { accountCode: r.accountCode, credit: r.net, branchId }
            : { accountKey: 'SALES_REVENUE', credit: r.net, branchId },
        )
    : [{ accountKey: 'SALES_REVENUE', credit: t.net, branchId }];
  const wht = t.wht ?? 0n;
  const vatWithheld = t.vatWithheld ?? 0n;
  return [
    { accountKey: 'AR_CONTROL', debit: t.total, contactId, branchId },
    ...(wht > 0n ? [{ accountKey: 'WHT_RECEIVABLE', debit: wht, branchId }] : []),
    ...(vatWithheld > 0n ? [{ accountKey: 'VAT_WITHHELD', debit: vatWithheld, branchId }] : []),
    ...earned,
    ...(t.vat > 0n ? [{ accountKey: 'VAT_OUTPUT', credit: t.vat, branchId }] : []),
    ...(cost > 0n
      ? [
          { accountKey: 'COGS', debit: cost, branchId },
          { accountKey: 'INVENTORY', credit: cost, branchId },
        ]
      : []),
  ];
}

/** The mirror of `invoiceLines`: `cost` is the value of goods that came back into stock. */
export function creditNoteLines(
  t: Totals & { vatWithheld?: bigint },
  contactId: string,
  branchId?: string,

  revenue?: Array<{ accountCode?: string; net: bigint }>,
  cost: bigint = 0n,
  /** the part the invoice no longer needs: owed back to the customer */
  held: bigint = 0n,
): PostingLine[] {
  const one = (code: string | undefined, amount: bigint): PostingLine =>
    code
      ? { accountCode: code, debit: amount, branchId }
      : { accountKey: 'SALES_REVENUE', debit: amount, branchId };
  const debits: PostingLine[] =
    t.net <= 0n
      ? []
      : revenue && revenue.length > 1
        ? spreadByWeight(
            t.net,
            revenue.map((r) => r.net),
          )
            .map((amount, i) => one(revenue[i]!.accountCode, amount))
            .filter((l) => (l.debit ?? 0n) > 0n)
        : [one(revenue?.[0]?.accountCode, t.net)];
  const wht = t.wht ?? 0n;
  const vatWithheld = t.vatWithheld ?? 0n;
  return [
    ...debits,
    ...(t.vat > 0n ? [{ accountKey: 'VAT_OUTPUT', debit: t.vat, branchId }] : []),
    ...(t.total > held
      ? [{ accountKey: 'AR_CONTROL', credit: t.total - held, contactId, branchId }]
      : []),
    ...(held > 0n ? [{ accountKey: 'CUSTOMER_REFUNDS', credit: held, contactId, branchId }] : []),
    ...(wht > 0n ? [{ accountKey: 'WHT_RECEIVABLE', credit: wht, branchId }] : []),
    ...(vatWithheld > 0n ? [{ accountKey: 'VAT_WITHHELD', credit: vatWithheld, branchId }] : []),
    ...(cost > 0n
      ? [
          { accountKey: 'INVENTORY', debit: cost, branchId },
          { accountKey: 'COGS', credit: cost, branchId },
        ]
      : []),
  ];
}
export const METHODS = ['cash', 'bank_transfer', 'cheque', 'card', 'pos', 'mobile_money'] as const;
export type Method = (typeof METHODS)[number];

export const holding = (
  method: Method,
  bankCode?: string,
): Pick<PostingLine, 'accountKey' | 'accountCode'> =>
  method === 'cash'
    ? { accountKey: 'CASH' }
    : bankCode
      ? { accountCode: bankCode }
      : { accountKey: 'BANK_DEFAULT' };

export const receiptLines = (
  amount: bigint,
  method: Method,
  contactId: string,
  branchId?: string,
  bankCode?: string,
  /** `held`: the part paid ahead of any invoice. `into`: where the money sits when not in cash or the bank. */
  opts: { held?: bigint; into?: string } = {},
): PostingLine[] => {
  const held = opts.held ?? 0n;
  return [
    {
      ...(opts.into ? { accountKey: opts.into } : holding(method, bankCode)),
      debit: amount,
      branchId,
    },
    ...(amount > held
      ? [{ accountKey: 'AR_CONTROL', credit: amount - held, contactId, branchId }]
      : []),
    ...(held > 0n ? [{ accountKey: 'CUSTOMER_ADVANCES', credit: held, contactId, branchId }] : []),
  ];
};

export function autoAllocate(
  amount: bigint,
  owing: Array<{ id: string; due: string; outstanding: bigint }>,
): { allocations: Array<{ id: string; amount: bigint }>; unallocated: bigint } {
  let left = amount;
  const allocations: Array<{ id: string; amount: bigint }> = [];
  for (const o of [...owing]
    .filter((x) => x.outstanding > 0n)
    .sort((a, b) => (a.due < b.due ? -1 : a.due > b.due ? 1 : a.id < b.id ? -1 : 1))) {
    if (left <= 0n) break;
    const take = left < o.outstanding ? left : o.outstanding;
    allocations.push({ id: o.id, amount: take });
    left -= take;
  }
  return { allocations, unallocated: left };
}

// ------------------------------------------------------------------ purchases

export interface CostPart {
  code: string;
  net: bigint;
}

export function billPostingLines(
  parts: CostPart[],
  vat: bigint,
  total: bigint,
  contactId: string,
  branchId?: string,
  /** goods already taken in from a goods receipt: what they were received at, and what the bill charges for them */
  received: { value: bigint; billed: bigint } = { value: 0n, billed: 0n },
): PostingLine[] {
  const byCode = new Map<string, bigint>();
  for (const p of parts) byCode.set(p.code, (byCode.get(p.code) ?? 0n) + p.net);
  const variance = received.billed - received.value;
  return [
    ...(received.value > 0n
      ? [{ accountKey: 'GOODS_RECEIVED', debit: received.value, contactId, branchId }]
      : []),
    ...(variance > 0n ? [{ accountKey: 'PURCHASE_VARIANCE', debit: variance, branchId }] : []),
    ...(variance < 0n ? [{ accountKey: 'PURCHASE_VARIANCE', credit: -variance, branchId }] : []),
    ...[...byCode.entries()]
      .filter(([, n]) => n > 0n)
      .map(([code, net]): PostingLine => ({ accountCode: code, debit: net, branchId })),
    ...(vat > 0n ? [{ accountKey: 'VAT_INPUT', debit: vat, branchId }] : []),
    { accountKey: 'AP_CONTROL', credit: total, contactId, branchId },
  ];
}

export function supplierCreditPostingLines(
  parts: CostPart[],
  vat: bigint,
  total: bigint,
  contactId: string,
  branchId?: string,
  /** the part the bill no longer needs: owed back by the supplier */
  held: bigint = 0n,
  /** credited beyond what came off the stock (below zero: less than came off) */
  variance: bigint = 0n,
): PostingLine[] {
  const byCode = new Map<string, bigint>();
  for (const p of parts) byCode.set(p.code, (byCode.get(p.code) ?? 0n) + p.net);
  return [
    ...(total > held
      ? [{ accountKey: 'AP_CONTROL', debit: total - held, contactId, branchId }]
      : []),
    ...(held > 0n ? [{ accountKey: 'SUPPLIER_REFUNDS', debit: held, contactId, branchId }] : []),
    ...[...byCode.entries()]
      .filter(([, n]) => n > 0n)
      .map(([code, net]): PostingLine => ({ accountCode: code, credit: net, branchId })),
    ...(variance > 0n ? [{ accountKey: 'PURCHASE_VARIANCE', credit: variance, branchId }] : []),
    ...(variance < 0n ? [{ accountKey: 'PURCHASE_VARIANCE', debit: -variance, branchId }] : []),
    ...(vat > 0n ? [{ accountKey: 'VAT_INPUT', credit: vat, branchId }] : []),
  ];
}

export const supplierPaymentLines = (
  amount: bigint,
  method: Method,
  contactId: string,
  branchId?: string,
  bankCode?: string,
  /**
   * `held`: the part paid ahead of any bill. `wht`: the part kept back for the tax authority.
   * `investing`: the part that pays for equipment or other long-term assets.
   */
  opts: { held?: bigint; wht?: bigint; investing?: bigint } = {},
): PostingLine[] => {
  const held = opts.held ?? 0n;
  const wht = opts.wht ?? 0n;
  const investing = opts.investing ?? 0n;
  const owed = amount - held;
  return [
    ...(owed > investing
      ? [{ accountKey: 'AP_CONTROL', debit: owed - investing, contactId, branchId }]
      : []),
    ...(investing > 0n
      ? [
          {
            accountKey: 'AP_CONTROL',
            debit: investing,
            contactId,
            branchId,
            cashFlow: 'investing' as const,
          },
        ]
      : []),
    ...(held > 0n ? [{ accountKey: 'SUPPLIER_ADVANCES', debit: held, contactId, branchId }] : []),
    { ...holding(method, bankCode), credit: amount - wht, branchId },
    ...(wht > 0n ? [{ accountKey: 'WHT_PAYABLE', credit: wht, branchId }] : []),
  ];
};

export const requisitionLines = (
  amount: bigint,
  code: string,
  method: Method,
  branchId?: string,
  bankCode?: string,
  wht: bigint = 0n,
): PostingLine[] => [
  { accountCode: code, debit: amount, branchId },
  { ...holding(method, bankCode), credit: amount - wht, branchId },
  ...(wht > 0n ? [{ accountKey: 'WHT_PAYABLE', credit: wht, branchId }] : []),
];
