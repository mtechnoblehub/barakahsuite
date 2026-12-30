import { describe, expect, it } from 'vitest';
import {
  createProvisionSchema,
  createScheduleSchema,
  provisionMovementSchema,
  scheduleMonthlyDates,
  splitScheduleAmounts,
} from './schedules.js';

describe('accounting schedules & provisions contracts', () => {
  it('splits total kobo across periods with zero rounding drift', () => {
    const parts = splitScheduleAmounts(1_000_000n, 3);
    expect(parts).toEqual([333_333n, 333_333n, 333_334n]);
    expect(parts.reduce((a, b) => a + b, 0n)).toBe(1_000_000n);
  });

  it('generates monthly schedule dates clamping month-end days cleanly', () => {
    expect(scheduleMonthlyDates('2026-01-31', 4)).toEqual([
      '2026-01-31',
      '2026-02-28',
      '2026-03-31',
      '2026-04-30',
    ]);
  });

  it('validates schedule and provision schemas', () => {
    const id = '00000000-0000-4000-8000-000000000001';
    expect(
      createScheduleSchema.safeParse({
        kind: 'prepayment',
        title: 'Annual office rent',
        balanceAccountId: id,
        recognitionAccountId: id,
        totalKobo: '12000000',
        startDate: '2026-01-01',
        periods: 12,
      }).success,
    ).toBe(true);

    expect(
      createProvisionSchema.safeParse({
        kind: 'warranty',
        title: 'Q4 product warranty',
        provisionAccountId: id,
        expenseAccountId: id,
        amountKobo: '500000',
        date: '2026-12-30',
      }).success,
    ).toBe(true);

    expect(
      provisionMovementSchema.safeParse({
        kind: 'utilise',
        date: '2026-12-30',
        amountKobo: '100000',
        description: 'Paid customer warranty claim',
      }).success,
    ).toBe(true);
  });
});
