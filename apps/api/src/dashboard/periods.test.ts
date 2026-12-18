import { describe, expect, it } from 'vitest';
import { addMonths, bucketIndex, bucketStarts, granularityFor, previousPeriod } from './periods.js';

describe('previousPeriod', () => {
  it('compares month to date with the same days last month', () => {
    expect(previousPeriod('2026-12-01', '2026-12-14')).toEqual({
      from: '2026-11-01',
      to: '2026-11-14',
    });
  });

  it('keeps the day inside a shorter month', () => {
    expect(previousPeriod('2026-03-01', '2026-03-31')).toEqual({
      from: '2026-02-01',
      to: '2026-02-28',
    });
  });

  it('compares a quarter with the quarter before', () => {
    expect(previousPeriod('2026-10-01', '2026-12-14')).toEqual({
      from: '2026-07-01',
      to: '2026-09-14',
    });
  });

  it('compares a year to date with last year', () => {
    expect(previousPeriod('2026-01-01', '2026-12-14')).toEqual({
      from: '2025-01-01',
      to: '2025-12-14',
    });
  });

  it('compares any other range with the days just before it', () => {
    expect(previousPeriod('2026-12-08', '2026-12-14')).toEqual({
      from: '2026-12-01',
      to: '2026-12-07',
    });
  });
});

describe('addMonths', () => {
  it('crosses a year', () => expect(addMonths('2026-01-31', -1)).toBe('2025-12-31'));
  it('handles a leap year', () => expect(addMonths('2028-03-31', -1)).toBe('2028-02-29'));
});

describe('buckets', () => {
  it('picks days, weeks or months by length', () => {
    expect(granularityFor('2026-12-01', '2026-12-31')).toBe('day');
    expect(granularityFor('2026-10-01', '2026-12-31')).toBe('week');
    expect(granularityFor('2026-01-01', '2026-12-31')).toBe('month');
  });

  it('starts weeks on Monday, but never before the period', () => {
    // 2026-12-02 is a Wednesday
    expect(bucketStarts('2026-12-02', '2026-12-20', 'week')).toEqual([
      '2026-12-02',
      '2026-12-07',
      '2026-12-14',
    ]);
  });

  it('puts each date in its bucket', () => {
    const starts = bucketStarts('2026-01-01', '2026-03-15', 'month');
    expect(starts).toEqual(['2026-01-01', '2026-02-01', '2026-03-01']);
    expect(bucketIndex(starts, '2026-02-17')).toBe(1);
    expect(bucketIndex(starts, '2026-03-15')).toBe(2);
  });
});
