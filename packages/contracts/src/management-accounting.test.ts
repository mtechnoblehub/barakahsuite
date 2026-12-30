import { describe, expect, it } from 'vitest';
import {
  allocateByBasisPoints,
  computeBreakEven,
  createAllocationProfileSchema,
} from './management-accounting.js';

describe('management accounting contracts', () => {
  it('allocates amounts by basis points with zero rounding drift', () => {
    const shares = allocateByBasisPoints(1_000_000n, [3333, 3333, 3334]);
    expect(shares.reduce((a, b) => a + b, 0n)).toBe(1_000_000n);
    expect(shares).toEqual([333_300n, 333_300n, 333_400n]);
  });

  it('computes break-even revenue and flags zero/negative contribution denominators', () => {
    // Fixed ₦600k, Revenue ₦1,000k, Variable ₦600k => CM ratio 40%, break-even = ₦1,500k
    const ok = computeBreakEven(60_000_000n, 100_000_000n, 60_000_000n);
    expect(ok.valid).toBe(true);
    expect(ok.contributionMarginRatioBp).toBe(4000);
    expect(ok.breakEvenRevenueKobo).toBe('150000000');

    const bad = computeBreakEven(60_000_000n, 100_000_000n, 110_000_000n);
    expect(bad.valid).toBe(false);
    expect(bad.breakEvenRevenueKobo).toBeNull();
  });

  it('requires allocation target weights to sum to 10,000 bp', () => {
    const id1 = '00000000-0000-4000-8000-000000000001';
    const id2 = '00000000-0000-4000-8000-000000000002';
    expect(
      createAllocationProfileSchema.safeParse({
        name: 'Rent split',
        driver: 'floor_area',
        sourceAccountId: id1,
        targets: [
          { departmentId: id1, label: 'Sales', weightBp: 6000 },
          { departmentId: id2, label: 'Ops', weightBp: 3000 },
        ],
      }).success,
    ).toBe(false);
  });
});
