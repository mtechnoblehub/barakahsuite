export type DepreciationMethod = 'straight_line' | 'reducing_balance';

export function divHalfUp(num: bigint, den: bigint): bigint {
  if (den <= 0n) throw new Error('Division by zero');
  if (num <= 0n) return 0n;
  return (num + den / 2n) / den;
}

export function residualFromBps(cost: bigint, bps: number): bigint {
  if (cost <= 0n || bps <= 0) return 0n;
  return divHalfUp(cost * BigInt(bps), 10_000n);
}

export function monthlyDepreciation(input: {
  purchaseCost: bigint;
  residualValue: bigint;
  usefulLifeMonths: number;
  method: DepreciationMethod;
  accumulatedDepreciation: bigint;
  /** set once the asset was revalued or impaired: what it was worth then, and the months it had left */
  basis?: { amount: bigint; months: number } | null;
}): bigint {
  const { purchaseCost, residualValue, method, accumulatedDepreciation, basis } = input;
  const usefulLifeMonths = basis?.months ?? input.usefulLifeMonths;
  if (usefulLifeMonths <= 0) return 0n;
  const depreciableBase = purchaseCost > residualValue ? purchaseCost - residualValue : 0n;
  const remaining =
    depreciableBase > accumulatedDepreciation ? depreciableBase - accumulatedDepreciation : 0n;
  if (remaining <= 0n) return 0n;

  let charge: bigint;
  if (method === 'straight_line') {
    charge = divHalfUp(
      basis ? basis.amount - residualValue : depreciableBase,
      BigInt(usefulLifeMonths),
    );
  } else {
    // Double-declining (reducing) balance: 2 / usefulLifeMonths applied to current net book value
    const nbv =
      purchaseCost > accumulatedDepreciation ? purchaseCost - accumulatedDepreciation : 0n;
    charge = divHalfUp(nbv * 2n, BigInt(usefulLifeMonths));
  }

  // Clamp to remaining depreciable value; if remaining is tiny (<= 1 kobo rounding dust), finish it cleanly
  if (charge > remaining) return remaining;
  if (charge === 0n && remaining > 0n) return remaining;
  return charge;
}

/** A row of the register, as far as its value goes. */
export interface AssetValueRow {
  purchase_cost: string;
  residual_value: string;
  useful_life_months: number | string;
  depreciation_method: string;
  accumulated_depreciation: string;
  revaluation_kobo: string;
  impairment_kobo: string;
  dep_base_kobo: string | null;
  dep_life_months: number | string | null;
}

/** What an asset cost, what valuations added or took off, and what it is worth in the books now. */
export function assetValue(x: AssetValueRow) {
  const revaluation = BigInt(x.revaluation_kobo);
  const impairment = BigInt(x.impairment_kobo);
  const accumulated = BigInt(x.accumulated_depreciation);
  const gross = BigInt(x.purchase_cost) + revaluation;
  const carrying = gross - impairment - accumulated;
  return {
    revaluation,
    impairment,
    accumulated,
    /** the cost with what valuations added: the balance of the asset's account */
    gross,
    carrying: carrying > 0n ? carrying : 0n,
  };
}

export function depreciationOf(x: AssetValueRow): bigint {
  const v = assetValue(x);
  return monthlyDepreciation({
    purchaseCost: v.gross - v.impairment,
    residualValue: BigInt(x.residual_value),
    usefulLifeMonths: Number(x.useful_life_months),
    method: x.depreciation_method as DepreciationMethod,
    accumulatedDepreciation: v.accumulated,
    basis:
      x.dep_base_kobo === null
        ? null
        : { amount: BigInt(x.dep_base_kobo), months: Number(x.dep_life_months) },
  });
}

/**
 * How many months of depreciation are left, before a change in value. Null when nothing is left to depreciate, so
 * nobody but the owner can say how long it will still be used.
 */
export function monthsLeft(x: AssetValueRow): number | null {
  const v = assetValue(x);
  const left = v.carrying - BigInt(x.residual_value);
  const charge = depreciationOf(x);
  if (left <= 0n || charge <= 0n) return null;
  // a declining balance keeps its rate, which comes from the whole life
  if (x.depreciation_method !== 'straight_line')
    return Number(x.dep_life_months ?? x.useful_life_months);
  return Math.min(600, Number((left + charge - 1n) / charge));
}

export function disposalOutcome(input: {
  purchaseCost: bigint;
  accumulatedDepreciation: bigint;
  proceeds: bigint;
}): { netBookValue: bigint; gainLoss: bigint } {
  const netBookValue =
    input.purchaseCost > input.accumulatedDepreciation
      ? input.purchaseCost - input.accumulatedDepreciation
      : 0n;
  const gainLoss = input.proceeds - netBookValue;
  return { netBookValue, gainLoss };
}

export function periodEndDate(year: number, month: number): string {
  return new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
}

export function isFutureMonth(year: number, month: number, todayIso: string): boolean {
  const cy = Number(todayIso.slice(0, 4));
  const cm = Number(todayIso.slice(5, 7));
  return year > cy || (year === cy && month > cm);
}
