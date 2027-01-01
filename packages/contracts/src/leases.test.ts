import { describe, expect, it } from 'vitest';
import { leasePlan, leaseValue, monthsAfter } from './leases.js';

describe('what a lease is worth', () => {
  it('is the payments themselves without a rate, and less with one', () => {
    const at = (annualRateBp: number, paidIn: 'arrears' | 'advance' = 'arrears') =>
      leaseValue({ paymentKobo: 10_000_000n, months: 12, annualRateBp, paidIn });
    expect(at(0)).toBe(120_000_000n);
    // 100,000 a month for a year at 12%: 1,125,507.75
    expect(at(1200)).toBe(112_550_775n);
    // paid at the start of each month: 1,136,762.82 or .83
    expect(at(1200, 'advance') - 113_676_282n).toBeLessThanOrEqual(1n);
    expect(at(1200, 'advance')).toBeGreaterThanOrEqual(113_676_282n);
  });

  it('is paid off by its plan to the last kobo', () => {
    for (const paidIn of ['arrears', 'advance'] as const)
      for (const annualRateBp of [0, 1200, 2750]) {
        const i = { paymentKobo: 10_000_000n, months: 36, annualRateBp, paidIn };
        const value = leaseValue(i);
        const plan = leasePlan({ ...i, valueKobo: value, startsNow: paidIn === 'advance' });
        expect(plan).toHaveLength(36);
        expect(plan.at(-1)!.left).toBe(0n);
        expect(plan.reduce((s, r) => s + r.principal, 0n)).toBe(value);
        expect(plan.reduce((s, r) => s + r.payment, 0n)).toBe(360_000_000n);
        if (paidIn === 'advance') expect(plan[0]!.cost).toBe(0n);
      }
  });

  it('spreads the cost evenly when no rate is known', () => {
    const plan = leasePlan({
      valueKobo: 1_000_000n,
      paymentKobo: 400_000n,
      months: 3,
      annualRateBp: null,
      startsNow: false,
    });
    expect(plan.map((r) => r.principal)).toEqual([333_333n, 333_333n, 333_334n]);
    expect(plan.at(-1)!.left).toBe(0n);
  });
});

it('keeps to the last day of a shorter month', () => {
  expect(monthsAfter('2027-01-31', 1)).toBe('2027-02-28');
  expect(monthsAfter('2027-01-31', 2)).toBe('2027-03-31');
  expect(monthsAfter('2027-11-15', 3)).toBe('2028-02-15');
  expect(monthsAfter('2027-05-31', 0)).toBe('2027-05-31');
});
