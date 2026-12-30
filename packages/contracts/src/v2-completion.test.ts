import { describe, expect, it } from 'vitest';
import {
  computeGoodwill,
  computeUnrealisedInventoryProfit,
  createIntangibleProjectSchema,
} from './v2-completion.js';

describe('phase 22 v2.0 completion contracts', () => {
  it('computes IFRS 3 goodwill and bargain purchase gain accurately', () => {
    expect(computeGoodwill(80_000_000n, 20_000_000n, 90_000_000n)).toEqual({
      goodwillKobo: 10_000_000n,
      bargainPurchaseKobo: 0n,
    });
    expect(computeGoodwill(70_000_000n, 15_000_000n, 90_000_000n)).toEqual({
      goodwillKobo: 0n,
      bargainPurchaseKobo: 5_000_000n,
    });
  });

  it('computes unrealised intercompany inventory profit cleanly', () => {
    expect(computeUnrealisedInventoryProfit(2_000_000n, 4000)).toBe(800_000n);
  });

  it('requires evidence before capitalising development costs', () => {
    expect(
      createIntangibleProjectSchema.safeParse({
        title: 'Internal ERP module',
        phase: 'development',
        criteriaMet: true,
      }).success,
    ).toBe(false);
    expect(
      createIntangibleProjectSchema.safeParse({
        title: 'Internal ERP module',
        phase: 'development',
        criteriaMet: true,
        criteriaEvidence: 'Board feasibility sign-off #2026-11',
        usefulLifeMonths: 36,
      }).success,
    ).toBe(true);
  });
});
