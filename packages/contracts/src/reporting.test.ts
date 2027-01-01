import { describe, expect, it } from 'vitest';
import {
  dilute,
  goingConcernSchema,
  perShare,
  type ShareChange,
  shareEventSchema,
  weightedShares,
} from './reporting.js';

const issue = (date: string, shares: bigint): ShareChange => ({ kind: 'issue', date, shares });

describe('average number of shares', () => {
  it('counts each number for the days it was out', () => {
    // 1,000 all year and 730 more for the last 73 days of 365
    const w = weightedShares(
      [issue('2024-05-01', 1000n), issue('2025-10-20', 730n)],
      '2025-01-01',
      '2025-12-31',
    );
    expect(w).toEqual({ atEnd: 1730n, average: 1146n });
  });
  it('takes bought back shares out from that day', () => {
    const w = weightedShares(
      [issue('2024-05-01', 1000n), { kind: 'buyback', date: '2025-12-31', shares: 365n }],
      '2025-01-01',
      '2025-12-31',
    );
    expect(w).toEqual({ atEnd: 635n, average: 999n });
  });
  it('treats a bonus and a split as always there, even one made after the period', () => {
    const events: ShareChange[] = [
      issue('2024-05-01', 1000n),
      { kind: 'bonus', date: '2025-07-01', ratioNew: 1, ratioOld: 4 },
      { kind: 'split', date: '2026-02-01', ratioNew: 2, ratioOld: 1 },
    ];
    expect(weightedShares(events, '2025-01-01', '2025-12-31').average).toBe(1250n);
    expect(weightedShares(events, '2025-01-01', '2025-12-31', '2026-03-01').average).toBe(2500n);
    expect(weightedShares(events, '2024-01-01', '2024-12-31', '2026-03-01').atEnd).toBe(2500n);
  });
  it('is nothing before the first share', () => {
    expect(weightedShares([issue('2026-01-01', 5n)], '2025-01-01', '2025-12-31').average).toBe(0n);
    expect(perShare(100n, 0n)).toBeNull();
  });
});

describe('diluted earnings', () => {
  it('uses only what makes a share earn less, the most diluting first', () => {
    const d = dilute(1000n, 100n, [
      { name: 'Dear', shares: 10n, earnings: 200n },
      { name: 'Options', shares: 50n, earnings: 0n },
      { name: 'Convertible', shares: 50n, earnings: 100n },
    ]);
    expect(d).toEqual({ earnings: 1100n, shares: 200n, used: ['Options', 'Convertible'] });
  });
  it('leaves everything out of a loss', () => {
    expect(dilute(-1000n, 100n, [{ name: 'Options', shares: 50n, earnings: 0n }]).used).toEqual([]);
  });
});

it('asks for a plan when there is doubt, and for shares or a ratio', () => {
  const g = { yearEnd: '2026-12-31', coversUntil: '2027-12-31', basis: 'Orders cover next year.' };
  expect(goingConcernSchema.safeParse({ ...g, conclusion: 'going_concern' }).success).toBe(true);
  expect(goingConcernSchema.safeParse({ ...g, conclusion: 'material_uncertainty' }).success).toBe(
    false,
  );
  const e = { date: '2026-01-01' };
  expect(shareEventSchema.safeParse({ ...e, kind: 'issue', shares: '5' }).success).toBe(true);
  expect(shareEventSchema.safeParse({ ...e, kind: 'issue' }).success).toBe(false);
  expect(shareEventSchema.safeParse({ ...e, kind: 'bonus', shares: '5' }).success).toBe(false);
  expect(
    shareEventSchema.safeParse({ ...e, kind: 'split', ratioNew: 2, ratioOld: 1 }).success,
  ).toBe(true);
});
