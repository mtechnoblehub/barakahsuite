import { afterEach, describe, expect, it } from 'vitest';
import { num, pct, setFormatLocale, showDate, showDateTime, showMonth, words } from './format';

afterEach(() => setFormatLocale('en-NG'));

describe('partner hub formatting', () => {
  it('writes days the Nigerian way, read in Lagos', () => {
    expect(showDate('2026-12-10')).toBe('10 Dec 2026');
    expect(showDate('2026-11-07T23:30:00Z')).toBe('8 Nov 2026'); // already the 8th in Lagos
    expect(showDate(null)).toBe('—');
  });
  it('writes months, rates, numbers and keys in plain words', () => {
    expect(showMonth('2026-11')).toBe('Nov 2026');
    expect([pct(1000), pct(150), pct(25)]).toEqual(['10%', '1.5%', '0.25%']);
    expect(num(1200)).toBe('1,200');
    expect(words('kyc_review')).toBe('KYC review');
  });
  it('follows the page language: Hausa month names, Arabic months and Arabic-Indic digits', () => {
    setFormatLocale('ha-NG');
    expect(showDate('2026-12-10')).toBe('10 Dis 2026');
    setFormatLocale('ar-NG-u-nu-arab');
    expect(showDate('2026-12-10')).toBe('١٠ ديسمبر ٢٠٢٦');
    expect(showDateTime('2026-12-10T13:05:00Z')).toBe('١٠ ديسمبر ٢٠٢٦، ١٤:٠٥');
    expect(pct(150)).toBe('١٫٥٪');
    expect(num(1200)).toBe('١٬٢٠٠');
  });
});
