/**
 * Money in another currency. Amounts are in the smallest unit of their currency (cents, kobo). A rate is the naira for
 * one unit of the currency, kept to 8 decimals and never held as a floating point number.
 */
const SCALE = 100_000_000n;

export function parseRate(rate: string): bigint {
  const m = /^(\d{1,10})(?:\.(\d{1,8}))?$/.exec(rate.trim());
  const scaled = m ? BigInt(m[1]!) * SCALE + BigInt((m[2] ?? '').padEnd(8, '0')) : 0n;
  if (scaled <= 0n) throw new Error('An exchange rate must be above zero, with at most 8 decimals');
  return scaled;
}

/** Halves are rounded away from zero, as the rest of the books do. */
export function divideRounded(a: bigint, b: bigint): bigint {
  const negative = a < 0n !== b < 0n;
  const x = a < 0n ? -a : a;
  const y = b < 0n ? -b : b;
  const q = (2n * x + y) / (2n * y);
  return negative ? -q : q;
}

export const toNaira = (foreign: bigint, rate: string): bigint =>
  divideRounded(foreign * parseRate(rate), SCALE);

/** The rate two amounts imply, for a transfer where both sides are known. */
export function impliedRate(naira: bigint, foreign: bigint): string {
  if (naira <= 0n || foreign <= 0n) throw new Error('Both amounts must be above zero');
  const scaled = divideRounded(naira * SCALE, foreign);
  const decimals = (scaled % SCALE).toString().padStart(8, '0').replace(/0+$/, '');
  return `${scaled / SCALE}${decimals ? `.${decimals}` : ''}`;
}

export interface ForeignDocument {
  /** naira and foreign totals of the document, and the naira already settled */
  total: bigint;
  foreignTotal: bigint;
  settled: bigint;
}

/** What is still owed in the document's own currency. */
export function foreignOutstanding(d: ForeignDocument): bigint {
  const left = d.total - d.settled;
  return left <= 0n ? 0n : divideRounded(d.foreignTotal * left, d.total);
}

/** The naira a foreign payment takes off the document. Paying all of it leaves nothing behind, whatever the rounding. */
export function clearedBy(d: ForeignDocument, foreignPaid: bigint): bigint {
  const owed = foreignOutstanding(d);
  if (foreignPaid <= 0n) throw new Error('The amount must be above zero');
  if (foreignPaid > owed) throw new Error('That is more than is owed');
  const left = d.total - d.settled;
  if (foreignPaid === owed) return left;
  const cleared = divideRounded(d.total * foreignPaid, d.foreignTotal);
  return cleared < left ? cleared : left;
}
