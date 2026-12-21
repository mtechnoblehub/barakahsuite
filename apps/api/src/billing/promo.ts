import { DomainError } from '../common/domain-error.js';
import type { Tx } from '../db/db.service.js';
import { addMonths } from './subscription.logic.js';

/** A promo code as stored (promo_codes). */
export interface PromoRow {
  id: string;
  code: string;
  name: string;
  description: string | null;
  kind: 'percent' | 'amount' | 'free_time';
  percent_bps: number | null;
  amount_kobo: string | null;
  bonus_months: number;
  bonus_days: number;
  plan_keys: string[];
  periods: string[];
  audience: 'everyone' | 'new' | 'existing';
  starts_at: Date | null;
  ends_at: Date | null;
  max_redemptions: number | null;
  per_business_limit: number;
  redeemed_count: number;
  partner_id: string | null;
  partner_code: string | null;
  status: 'draft' | 'active' | 'inactive';
}

/** What a valid code does to one price. */
export interface PromoQuote {
  promo: PromoRow;
  listAmount: bigint;
  discount: bigint;
  total: bigint;
  bonusMonths: number;
  bonusDays: number;
}

/** Codes are typed by people: case and stray spaces are forgiven. */
export const normaliseCode = (code: string) => code.trim().toUpperCase().replace(/\s+/g, '');

const no = (code: string, message: string) =>
  new DomainError(code, 422, message, [{ path: 'promoCode', message, code }]);

/** The discount a code gives on a price, never more than the price. Free time gives no discount. */
export function discountFor(
  promo: Pick<PromoRow, 'kind' | 'percent_bps' | 'amount_kobo'>,
  price: bigint,
) {
  if (promo.kind === 'percent') return (price * BigInt(promo.percent_bps ?? 0)) / 10_000n;
  if (promo.kind === 'amount') {
    const off = BigInt(promo.amount_kobo ?? 0);
    return off > price ? price : off;
  }
  return 0n;
}

/**
 * Checks a code for one business paying for one plan and period, inside that business's transaction, and works
 * out what it does. Refuses, in words, a code that does not exist, is not live, has run out, does not cover this
 * plan, period or customer, or that this business has already used as often as allowed (counting an invoice it
 * opened with the code and has not paid yet, so the same code cannot price two invoices at once).
 */
export async function quotePromo(
  tx: Tx,
  input: { code: string; planKey: string; period: 'monthly' | 'yearly'; price: bigint; now: Date },
): Promise<PromoQuote> {
  const code = normaliseCode(input.code);
  const promo = (await tx.query<PromoRow>(`SELECT * FROM promo_codes WHERE code = $1`, [code]))
    .rows[0];
  if (!promo || promo.status !== 'active')
    throw no('PROMO_INVALID', 'That promo code is not valid');
  if (promo.starts_at && input.now < new Date(promo.starts_at))
    throw no('PROMO_NOT_STARTED', 'That promo code cannot be used yet');
  if (promo.ends_at && input.now >= new Date(promo.ends_at))
    throw no('PROMO_ENDED', 'That promo code has ended');
  if (promo.max_redemptions !== null && promo.redeemed_count >= promo.max_redemptions)
    throw no('PROMO_USED_UP', 'That promo code has been fully used');
  if (promo.plan_keys.length && !promo.plan_keys.includes(input.planKey))
    throw no('PROMO_NOT_FOR_PLAN', 'That promo code does not apply to this plan');
  if (promo.periods.length && !promo.periods.includes(input.period))
    throw no(
      'PROMO_NOT_FOR_PERIOD',
      `That promo code is only for ${promo.periods.join(' or ')} billing`,
    );
  if (promo.audience !== 'everyone') {
    const paidBefore = !!(
      await tx.query(`SELECT 1 FROM billing_invoices WHERE status = 'paid' LIMIT 1`)
    ).rowCount;
    if (promo.audience === 'new' && paidBefore)
      throw no('PROMO_NEW_ONLY', 'That promo code is only for new customers');
    if (promo.audience === 'existing' && !paidBefore)
      throw no('PROMO_EXISTING_ONLY', 'That promo code is only for existing customers');
  }
  const used = (
    await tx.query<{ n: number }>(
      `SELECT count(*)::int AS n
         FROM promo_redemptions r JOIN billing_invoices i ON i.id = r.invoice_id
        WHERE r.promo_id = $1 AND (r.status = 'applied' OR i.status = 'open')`,
      [promo.id],
    )
  ).rows[0]!.n;
  if (used >= promo.per_business_limit)
    throw no('PROMO_ALREADY_USED', 'Your business has already used that promo code');

  const discount = discountFor(promo, input.price);
  return {
    promo,
    listAmount: input.price,
    discount,
    total: input.price - discount,
    bonusMonths: promo.bonus_months,
    bonusDays: promo.bonus_days,
  };
}

/** Records the code against the invoice it priced (pending until the invoice is paid). */
export async function recordPromoUse(
  tx: Tx,
  tenantId: string,
  invoiceId: string,
  q: PromoQuote,
): Promise<void> {
  await tx.query(
    `INSERT INTO promo_redemptions (tenant_id, promo_id, invoice_id, list_amount, discount_kobo, bonus_months, bonus_days)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [
      tenantId,
      q.promo.id,
      invoiceId,
      q.listAmount.toString(),
      q.discount.toString(),
      q.bonusMonths,
      q.bonusDays,
    ],
  );
}

/** Adds whole months then days to a date, as a code's free time does. */
export function addBonus(end: Date, months: number, days: number): Date {
  const d = months ? addMonths(end, months) : new Date(end);
  return new Date(d.getTime() + days * 86_400_000);
}

/**
 * A paid invoice's code is used: its redemption counts, the code's total goes up, and a partner's code credits the
 * business to that partner when it has no partner yet, so the partner's referral and commission follow as usual.
 */
export async function completePromoUse(tx: Tx, tenantId: string, invoiceId: string, now: Date) {
  const r = (
    await tx.query<{ promo_id: string }>(
      `UPDATE promo_redemptions SET status = 'applied', applied_at = $2
        WHERE invoice_id = $1 AND status = 'pending' RETURNING promo_id`,
      [invoiceId, now.toISOString()],
    )
  ).rows[0];
  if (!r) return;
  const promo = (
    await tx.query<{ partner_code: string | null }>(
      `UPDATE promo_codes SET redeemed_count = redeemed_count + 1, updated_at = $2 WHERE id = $1
       RETURNING partner_code`,
      [r.promo_id, now.toISOString()],
    )
  ).rows[0];
  if (promo?.partner_code)
    await tx.query(
      `UPDATE tenants SET referral_code = $2 WHERE id = $1 AND (referral_code IS NULL OR referral_code = '')`,
      [tenantId, promo.partner_code],
    );
}
