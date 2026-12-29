import { describe, expect, it } from 'vitest';
import {
  clearedBy,
  divideRounded,
  foreignOutstanding,
  impliedRate,
  parseRate,
  toNaira,
} from '../src/accounting/fx.logic.js';

describe('money in another currency', () => {
  it('turns foreign money into naira without losing a kobo to floating point', () => {
    expect(toNaira(100_00n, '1550.25')).toBe(155_025_00n);
    expect(toNaira(1n, '0.5')).toBe(1n); // a half rounds up
    expect(divideRounded(-5n, 2n)).toBe(-3n);
    expect(toNaira(9_007_199_254_740_993n, '1')).toBe(9_007_199_254_740_993n);
  });

  it('refuses a rate that is not a plain number above zero', () => {
    for (const bad of ['0', '0.00', '-1', '1e3', '', '1.123456789', 'abc'])
      expect(() => parseRate(bad)).toThrow();
  });

  it('works out the rate from both sides of a transfer', () => {
    expect(impliedRate(1_550_000_00n, 1_000_00n)).toBe('1550');
    expect(impliedRate(155_025_00n, 100_00n)).toBe('1550.25');
  });

  it('clears a document exactly, in one payment or in several', () => {
    const d = { total: 100_01n, foreignTotal: 3_00n, settled: 0n };
    expect(clearedBy(d, 3_00n)).toBe(100_01n);
    let settled = 0n;
    for (const part of [1_00n, 1_00n]) settled += clearedBy({ ...d, settled }, part);
    const left = foreignOutstanding({ ...d, settled });
    expect(left).toBe(1_00n);
    settled += clearedBy({ ...d, settled }, left);
    expect(settled).toBe(d.total);
    expect(foreignOutstanding({ ...d, settled })).toBe(0n);
    expect(() => clearedBy(d, 3_01n)).toThrow();
  });
});
