import { DomainError } from '../common/domain-error.js';
import type { Tx } from '../db/db.service.js';
import type { EntitlementsService } from '../access/entitlements.service.js';
import { SUPPORTED_CURRENCIES } from './currencies.service.js';
import type { PostingLine } from '../core/ledger/domain/posting.js';
import { clearedBy, foreignOutstanding, parseRate, toNaira } from './fx.logic.js';
import { autoAllocate } from './sales.logic.js';

export const isForeign = (currency: string | null | undefined): currency is string =>
  Boolean(currency) && currency !== 'NGN';

/** The plan must include other currencies, and the currency must be one the app knows. */
export async function assertForeign(tx: Tx, entitlements: EntitlementsService, currency: string) {
  if (!SUPPORTED_CURRENCIES.some((c) => c.code === currency && !c.isBase))
    throw new DomainError('INVALID_CURRENCY', 422, `${currency} is not a currency you can use`);
  if (!(await entitlements.snapshotInTx(tx)).features.multi_currency)
    throw new DomainError(
      'MULTI_CURRENCY_UPGRADE_REQUIRED',
      402,
      'Working in other currencies is part of the Growth Standard plan and above',
    );
}

/** The rate given, or the last one saved on or before the day. */
export async function rateOn(tx: Tx, currency: string, date: string, given?: string) {
  const rate =
    given ??
    ((
      await tx.query(
        `SELECT rate_to_ngn::text AS r FROM currency_rates
          WHERE currency_code=$1 AND effective_date <= $2::date ORDER BY effective_date DESC LIMIT 1`,
        [currency, date],
      )
    ).rows[0]?.r as string | undefined);
  if (!rate)
    throw new DomainError(
      'RATE_REQUIRED',
      422,
      `There is no ${currency} exchange rate for ${date}. Enter the rate`,
    );
  try {
    parseRate(rate);
  } catch (e) {
    throw new DomainError('INVALID_RATE', 422, (e as Error).message);
  }
  return rate;
}

/** A foreign amount as a posting line needs it: its naira, and what it came from. */
export function converted(currency: string, amount: bigint, rate: string) {
  const naira = toNaira(amount, rate);
  if (naira <= 0n)
    throw new DomainError('INVALID_AMOUNT', 422, 'The amount is less than one kobo at that rate');
  return { naira, fx: { currency, amount, rate } };
}

/** What a line on a bank account moved in the account's own currency. Needs `jl` and its account as `acc`. */
export const SIGNED_AMOUNT = `CASE WHEN acc.currency IS NULL OR acc.currency = 'NGN' THEN jl.debit - jl.credit
  WHEN jl.debit > 0 THEN jl.fx_amount ELSE -jl.fx_amount END`;

export interface DocumentCurrency<L> {
  currency: string;
  rate: string;
  /** the lines priced in naira */
  lines: L[];
  /** the lines as they were entered, in the document's own currency; null for naira */
  own: L[] | null;
}

/** An invoice or a bill in another currency, priced in naira for the books at the rate of its day. */
export async function documentCurrency<L extends { unitPrice: string }>(
  tx: Tx,
  entitlements: EntitlementsService,
  i: { currency?: string; exchangeRate?: string; lines: L[] },
  date: string,
): Promise<DocumentCurrency<L>> {
  if (!i.currency) return { currency: 'NGN', rate: '1', lines: i.lines, own: null };
  await assertForeign(tx, entitlements, i.currency);
  const rate = await rateOn(tx, i.currency, date, i.exchangeRate);
  return {
    currency: i.currency,
    rate,
    lines: i.lines.map((l) => ({
      ...l,
      unitPrice: toNaira(BigInt(l.unitPrice), rate).toString(),
    })),
    own: i.lines,
  };
}

/** What a document says about its own currency; null for naira. */
export function foreignView(
  d: { currency: string; exchange_rate: string; foreign_total: string | null; total: string },
  settled: bigint,
  open: boolean,
) {
  if (d.foreign_total === null) return null;
  return {
    currency: d.currency,
    rate: String(d.exchange_rate).replace(/\.?0+$/, ''),
    total: String(d.foreign_total),
    outstanding: open
      ? foreignOutstanding({
          total: BigInt(d.total),
          foreignTotal: BigInt(d.foreign_total),
          settled,
        }).toString()
      : '0',
  };
}

const fail = (code: string, status: number, msg: string) => new DomainError(code, status, msg);

const OPEN_DOCUMENTS = {
  customer: `SELECT d.id, d.number, d.due_date::text AS due, d.currency, d.total, d.foreign_total,
       COALESCE((SELECT SUM(a.amount) FROM allocations a WHERE a.invoice_id = d.id), 0) AS settled
     FROM sales_invoices d WHERE d.contact_id=$1 AND d.status='issued' ORDER BY d.id FOR UPDATE OF d`,
  supplier: `SELECT d.id, d.number, d.due_date::text AS due, d.currency, d.total, d.foreign_total,
       COALESCE((SELECT SUM(a.amount) FROM payables_allocations a WHERE a.bill_id = d.id), 0) AS settled
     FROM bills d WHERE d.contact_id=$1 AND d.status='posted' ORDER BY d.id FOR UPDATE OF d`,
};

export interface Settlement {
  /** the naira the money is worth on its own day */
  worth: bigint;
  /** the naira it takes off what is owed, with anything paid ahead */
  total: bigint;
  held: bigint;
  parts: Array<{ id: string; amount: bigint }>;
}

/**
 * Money in another currency against documents in that currency. Each document is cleared at its own rate, so `worth`
 * and `total` differ by what the rate did in between. Money paid ahead is taken at the rate of its day.
 */
export async function settleForeign(
  tx: Tx,
  side: keyof typeof OPEN_DOCUMENTS,
  contactId: string,
  money: { currency: string; amount: bigint; rate: string },
  chosen: Array<{ id: string; amount: bigint }> | null,
): Promise<Settlement> {
  const docs = (await tx.query(OPEN_DOCUMENTS[side], [contactId])).rows.map((d) => ({
    id: d.id as string,
    number: d.number as string,
    due: d.due as string,
    currency: d.currency as string,
    total: BigInt(d.total),
    foreignTotal: BigInt(d.foreign_total ?? 0),
    settled: BigInt(d.settled),
  }));
  const own = docs.filter((d) => d.currency === money.currency && d.foreignTotal > 0n);
  const take =
    chosen ??
    autoAllocate(
      money.amount,
      own.map((d) => ({ id: d.id, due: d.due, outstanding: foreignOutstanding(d) })),
    ).allocations;
  const parts = take.map((p) => {
    const d = docs.find((x) => x.id === p.id);
    if (!d) throw fail('NOT_OPEN', 409, 'One of those is not open for payment with this contact');
    if (!own.includes(d))
      throw fail(
        'CURRENCY_MISMATCH',
        422,
        `${d.number} is in ${d.currency}, so it cannot be paid in ${money.currency}`,
      );
    if (p.amount <= 0n) throw fail('INVALID_AMOUNT', 422, 'Amounts must be above zero');
    if (p.amount > foreignOutstanding(d))
      throw fail('OVER_ALLOCATION', 409, `That is more ${d.currency} than ${d.number} still owes`);
    return { id: d.id, amount: clearedBy(d, p.amount) };
  });
  const used = take.reduce((s, p) => s + p.amount, 0n);
  if (used > money.amount)
    throw fail('OVER_ALLOCATION', 422, 'More is allocated than the payment is for');
  const held = toNaira(money.amount - used, money.rate);
  const cleared = parts.reduce((s, p) => s + p.amount, 0n);
  return { worth: toNaira(money.amount, money.rate), total: cleared + held, held, parts };
}

/** Naira cannot be set against a document in another currency: the rate of the day would be lost. */
export async function assertNairaDocuments(
  tx: Tx,
  table: 'sales_invoices' | 'bills',
  ids: string[],
) {
  const d = (
    await tx.query(
      `SELECT number, currency FROM ${table} WHERE id = ANY($1::uuid[]) AND foreign_total IS NOT NULL LIMIT 1`,
      [ids],
    )
  ).rows[0];
  if (d)
    throw fail(
      'CURRENCY_MISMATCH',
      422,
      `${d.number} is in ${d.currency}. Record the payment in ${d.currency} with the day's rate, even if the bank turned it into naira`,
    );
}

/** The bank a foreign payment goes through is kept in that currency, or in naira when the bank converted it. */
export async function bankFx(
  tx: Tx,
  bankAccountId: string | null | undefined,
  money: { currency: string; amount: bigint; rate: string } | null,
) {
  const bank = bankAccountId
    ? ((await tx.query(`SELECT currency FROM bank_accounts WHERE id=$1`, [bankAccountId])).rows[0]
        ?.currency as string | undefined)
    : undefined;
  if (!isForeign(bank)) return undefined;
  if (bank !== money?.currency)
    throw fail(
      'CURRENCY_MISMATCH',
      422,
      `That bank account is kept in ${bank}. Choose another account, or record the money in ${bank}`,
    );
  return money;
}

/** `made`: above zero for a gain. */
export const exchangeLines = (made: bigint, branchId?: string): PostingLine[] =>
  made === 0n
    ? []
    : made > 0n
      ? [{ accountKey: 'FX_GAIN', credit: made, branchId }]
      : [{ accountKey: 'FX_LOSS', debit: -made, branchId }];

export const paymentFxView = (r: {
  currency: string;
  fx_amount: string | null;
  fx_rate: string | null;
  fx_difference: string;
}) =>
  r.fx_amount === null
    ? null
    : {
        currency: r.currency,
        amount: String(r.fx_amount),
        rate: String(r.fx_rate).replace(/\.?0+$/, ''),
        /** naira gained (above zero) or lost against the rate of what it paid */
        difference: String(r.fx_difference),
      };
