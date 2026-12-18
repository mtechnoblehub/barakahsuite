import { afterEach, describe, expect, it } from 'vitest';
import {
  formatNaira,
  isQuantity,
  localizeDigits,
  parseNairaToKobo,
  setDisplayDigits,
} from './money';

describe('formatNaira', () => {
  it('writes kobo as naira with grouping and two decimals, exactly', () => {
    expect([0n, 5n, 100n, 123_456n, 100_000_000_000n].map((k) => formatNaira(k))).toEqual([
      '₦0.00',
      '₦0.05',
      '₦1.00',
      '₦1,234.56',
      '₦1,000,000,000.00',
    ]);
    expect(formatNaira('-123456')).toBe('-₦1,234.56');
    expect(formatNaira('123456', { symbol: false })).toBe('1,234.56');
    expect(formatNaira(null)).toBe('');
    expect(formatNaira('9007199254740993')).toBe('₦90,071,992,547,409.93'); // past what a JS number can hold
  });
});

describe('parseNairaToKobo', () => {
  it('reads plain amounts', () => {
    const ok: Array<[string, bigint]> = [
      ['1,234.50', 123_450n],
      ['1234', 123_400n],
      ['1234.5', 123_450n],
      ['₦ 1,000', 100_000n],
      ['NGN1,000.05', 100_005n],
      ['0.05', 5n],
      ['  7 ', 700n],
      ['1 234.50', 123_450n],
    ];
    for (const [text, want] of ok) expect(parseNairaToKobo(text), text).toBe(want);
  });
  it('refuses what is not an amount instead of guessing', () => {
    for (const bad of [
      '',
      'abc',
      '1.234',
      '12,34',
      '1,2345.00',
      '1..0',
      '1e5',
      '--5',
      '5-',
      '$5',
      '1,000.',
      '.5',
    ])
      expect(parseNairaToKobo(bad), bad).toBeNull();
  });
  it('negatives only when allowed', () => {
    expect(parseNairaToKobo('-5')).toBeNull();
    expect(parseNairaToKobo('-5', { allowNegative: true })).toBe(-500n);
  });
  it('property: printing and reading agree for any whole-kobo amount', () => {
    for (const k of [0n, 1n, 99n, 100n, 101n, 99_999n, 123_456_789n, 9_007_199_254_740_993n])
      expect(parseNairaToKobo(formatNaira(k, { symbol: false }))).toBe(k);
  });
});

describe('isQuantity', () => {
  it('allows up to three decimals and refuses zero', () => {
    expect(['1', '1.5', '0.001', '12.345'].every(isQuantity)).toBe(true);
    expect(['0', '0.0', '1.2345', '-1', 'x', ''].some(isQuantity)).toBe(false);
  });
});

describe('Arabic-Indic digits', () => {
  afterEach(() => setDisplayDigits('latn'));
  it('writes amounts in the page digits, with the Arabic thousands and decimal marks', () => {
    setDisplayDigits('arab');
    expect(formatNaira(1250050n)).toBe('₦١٢٬٥٠٠٫٥٠');
    expect(formatNaira(-100n)).toBe('-₦١٫٠٠');
    setDisplayDigits('latn');
    expect(formatNaira(1250050n)).toBe('₦12,500.50');
  });
  it('reads amounts and quantities typed in either script', () => {
    expect(parseNairaToKobo('١٢٬٥٠٠٫٥٠')).toBe(1250050n);
    expect(parseNairaToKobo('۱۲۵')).toBe(12500n);
    expect(isQuantity('٣٫٥')).toBe(true);
  });
});

describe('localizeDigits', () => {
  afterEach(() => setDisplayDigits('latn'));
  it('writes numbers and percentages in the page digits', () => {
    expect(localizeDigits('12.5%')).toBe('12.5%');
    setDisplayDigits('arab');
    expect(localizeDigits('12.5%')).toBe('١٢٫٥٪');
    expect(localizeDigits('3/4')).toBe('٣/٤');
  });
});
