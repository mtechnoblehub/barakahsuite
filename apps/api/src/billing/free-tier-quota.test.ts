import { describe, expect, it } from 'vitest';
import { computeFreeTierMetrics, currentMonthWindow } from './free-tier-quota.service.js';

describe('computeFreeTierMetrics', () => {
  const start = new Date('2026-01-01T00:00:00Z');
  const end = new Date('2027-01-01T00:00:00Z');
  const mid = new Date('2026-06-01T00:00:00Z');

  it('tracks remaining documents and triggers reminders at 80%, 95%, and 100%', () => {
    const low = computeFreeTierMetrics({
      used: 500,
      limit: 1500,
      now: mid,
      cycleStartedAt: start,
      cycleEndsAt: end,
      exportDownloadedAt: null,
    });
    expect(low.remaining).toBe(1000);
    expect(low.percentUsed).toBe(33);
    expect(low.limitReached).toBe(false);
    expect(low.dueReminder).toBeNull();
    expect(low.canResetNow).toBe(false);

    const warn80 = computeFreeTierMetrics({
      used: 1200,
      limit: 1500,
      now: mid,
      cycleStartedAt: start,
      cycleEndsAt: end,
      exportDownloadedAt: null,
    });
    expect(warn80.percentUsed).toBe(80);
    expect(warn80.dueReminder).toBe('80');

    const warn95 = computeFreeTierMetrics({
      used: 1425,
      limit: 1500,
      now: mid,
      cycleStartedAt: start,
      cycleEndsAt: end,
      exportDownloadedAt: null,
    });
    expect(warn95.percentUsed).toBe(95);
    expect(warn95.dueReminder).toBe('95');

    const capped = computeFreeTierMetrics({
      used: 1500,
      limit: 1500,
      now: mid,
      cycleStartedAt: start,
      cycleEndsAt: end,
      exportDownloadedAt: null,
    });
    expect(capped.remaining).toBe(0);
    expect(capped.limitReached).toBe(true);
    expect(capped.dueReminder).toBe('100');
  });

  it('unlocks reset only when a backup was downloaded within 7 days in the current cycle', () => {
    const recentExport = new Date(mid.getTime() - 2 * 86_400_000);
    const staleExport = new Date(mid.getTime() - 10 * 86_400_000);
    const prevCycleExport = new Date('2025-12-31T23:00:00Z');

    expect(
      computeFreeTierMetrics({
        used: 1500,
        limit: 1500,
        now: mid,
        cycleStartedAt: start,
        cycleEndsAt: end,
        exportDownloadedAt: recentExport,
      }).canResetNow,
    ).toBe(true);

    expect(
      computeFreeTierMetrics({
        used: 1500,
        limit: 1500,
        now: mid,
        cycleStartedAt: start,
        cycleEndsAt: end,
        exportDownloadedAt: staleExport,
      }).canResetNow,
    ).toBe(false);

    expect(
      computeFreeTierMetrics({
        used: 1500,
        limit: 1500,
        now: mid,
        cycleStartedAt: start,
        cycleEndsAt: end,
        exportDownloadedAt: prevCycleExport,
      }).canResetNow,
    ).toBe(false);
  });

  it('marks cycleEnded and dueReminder=100 once the 1-year cycle date passes', () => {
    const afterEnd = new Date('2027-01-02T00:00:00Z');
    const res = computeFreeTierMetrics({
      used: 200,
      limit: 1500,
      now: afterEnd,
      cycleStartedAt: start,
      cycleEndsAt: end,
      exportDownloadedAt: null,
    });
    expect(res.cycleEnded).toBe(true);
    expect(res.dueReminder).toBe('100');
  });

  it('computes calendar-month windows including year rollover', () => {
    const dec = currentMonthWindow(new Date('2026-12-17T11:57:00Z'));
    expect(dec.start.toISOString()).toBe('2026-12-01T00:00:00.000Z');
    expect(dec.end.toISOString()).toBe('2027-01-01T00:00:00.000Z');

    const feb = currentMonthWindow(new Date('2026-02-28T23:59:59Z'));
    expect(feb.start.toISOString()).toBe('2026-02-01T00:00:00.000Z');
    expect(feb.end.toISOString()).toBe('2026-03-01T00:00:00.000Z');
  });
});
