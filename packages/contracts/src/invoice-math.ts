export const DEFAULT_VAT_BP = 750;

export const divRound = (a: bigint, b: bigint): bigint => (a * 2n + b) / (2n * b);

export interface LineInput {
  quantityMilli: bigint;
  unitPrice: bigint;
  discountBp: number;
  taxRateBp: number;
  whtRateBp?: number;
}
export interface LineAmounts {
  gross: bigint;
  discount: bigint;
  net: bigint;
  vat: bigint;
  wht?: bigint;
  total: bigint;
}

export function lineAmounts(l: LineInput): LineAmounts {
  if (l.quantityMilli <= 0n) throw new RangeError('Quantity must be above zero');
  if (l.unitPrice < 0n) throw new RangeError('Price cannot be negative');
  if (!Number.isInteger(l.discountBp) || l.discountBp < 0 || l.discountBp > 10_000)
    throw new RangeError('Discount must be 0 to 100 percent');
  if (!Number.isInteger(l.taxRateBp) || l.taxRateBp < 0 || l.taxRateBp > 10_000)
    throw new RangeError('Tax rate must be 0 to 100 percent');
  const whtBp = l.whtRateBp ?? 0;
  if (!Number.isInteger(whtBp) || whtBp < 0 || whtBp > 10_000)
    throw new RangeError('WHT rate must be 0 to 100 percent');
  const gross = divRound(l.quantityMilli * l.unitPrice, 1000n);
  const discount = divRound(gross * BigInt(l.discountBp), 10_000n);
  const net = gross - discount;
  const vat = divRound(net * BigInt(l.taxRateBp), 10_000n);
  const wht = whtBp > 0 ? divRound(net * BigInt(whtBp), 10_000n) : 0n;
  return { gross, discount, net, vat, ...(wht > 0n ? { wht } : {}), total: net + vat - wht };
}

export interface Totals {
  gross: bigint;
  discount: bigint;
  net: bigint;
  vat: bigint;
  wht?: bigint;
  total: bigint;
}

export function documentTotals(lines: LineAmounts[]): Totals {
  let gross = 0n;
  let discount = 0n;
  let net = 0n;
  let vat = 0n;
  let wht = 0n;
  let total = 0n;
  for (const l of lines) {
    gross += l.gross;
    discount += l.discount;
    net += l.net;
    vat += l.vat;
    wht += l.wht ?? 0n;
    total += l.total;
  }
  return { gross, discount, net, vat, ...(wht > 0n ? { wht } : {}), total };
}

export function toMilli(q: string): bigint {
  const [w, f = ''] = q.split('.');
  return BigInt(w!) * 1000n + BigInt(f.padEnd(3, '0'));
}
