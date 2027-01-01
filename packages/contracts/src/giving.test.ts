import { describe, expect, it } from 'vitest';
import { FINANCING_TYPES, type FinancingTypeRule } from './financing.js';
import { createGivingPlanSchema, givingDates } from './giving.js';

describe('promised donations', () => {
  it('a month without the day uses its last day, and the next month is not affected', () => {
    expect(
      givingDates(
        { first: '2027-01-31', end: null, frequency: 'monthly' },
        '2027-01-01',
        '2027-04-30',
      ),
    ).toEqual(['2027-01-31', '2027-02-28', '2027-03-31', '2027-04-30']);
  });
  it('stops at the end date, and leaves out what comes before the first day asked for', () => {
    expect(
      givingDates(
        { first: '2027-01-01', end: '2027-01-20', frequency: 'weekly' },
        '2027-01-02',
        '2027-03-01',
      ),
    ).toEqual(['2027-01-08', '2027-01-15']);
  });
  it('refuses goods, and an end before the start', () => {
    const plan = {
      donorId: '11111111-1111-4111-8111-111111111111',
      fundId: '22222222-2222-4222-8222-222222222222',
      amountKobo: '500000',
      method: 'bank_transfer',
      frequency: 'monthly',
      firstDate: '2027-01-31',
    };
    expect(createGivingPlanSchema.safeParse(plan).success).toBe(true);
    expect(createGivingPlanSchema.safeParse({ ...plan, method: 'in_kind' }).success).toBe(false);
    expect(createGivingPlanSchema.safeParse({ ...plan, endDate: '2027-01-01' }).success).toBe(
      false,
    );
  });
});

describe('rules of the Islamic contracts', () => {
  it('each event is complete, and only points at what its contract has', () => {
    for (const [type, t] of Object.entries(FINANCING_TYPES) as Array<[string, FinancingTypeRule]>)
      for (const side of [t.received, t.provided]) {
        if (!side) continue;
        expect(Object.keys(side.events).length, type).toBeGreaterThan(0);
        for (const [kind, e] of Object.entries(side.events)) {
          const at = `${type}.${kind}`;
          expect(kind, at).toMatch(/^[a-z_]{3,40}$/);
          const ends = [e.dr, e.cr];
          if (e.how === 'move') expect(ends.every(Boolean), at).toBe(true);
          if (ends.includes('CARRY')) expect(side.carry && e.carry, at).toBeTruthy();
          if (ends.includes('ASSET')) expect(side.asset && e.asset, at).toBeTruthy();
          expect(ends.includes('CHOSEN'), at).toBe(Boolean(e.choose));
          for (const k of e.upTo?.kinds ?? []) expect(side.events[k], at).toBeDefined();
        }
      }
  });
});
