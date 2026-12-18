import { addDays } from '@/lib/invoice-form';

export const PERIODS = ['month', 'lastMonth', 'quarter', 'year', 'days30'] as const;
export type PeriodKey = (typeof PERIODS)[number];

const pad = (n: number) => String(n).padStart(2, '0');

function lastDayOfMonth(y: number, m: number): string {
  return `${y}-${pad(m)}-${pad(new Date(Date.UTC(y, m, 0)).getUTCDate())}`;
}

/** The dates a dashboard period covers, ending today (Lagos time) unless it is a closed month. */
export function periodRange(key: PeriodKey, today: string): { from: string; to: string } {
  const y = Number(today.slice(0, 4));
  const m = Number(today.slice(5, 7));
  switch (key) {
    case 'month':
      return { from: `${today.slice(0, 7)}-01`, to: today };
    case 'lastMonth': {
      const ly = m === 1 ? y - 1 : y;
      const lm = m === 1 ? 12 : m - 1;
      return { from: `${ly}-${pad(lm)}-01`, to: lastDayOfMonth(ly, lm) };
    }
    case 'quarter': {
      const qm = Math.floor((m - 1) / 3) * 3 + 1;
      return { from: `${y}-${pad(qm)}-01`, to: today };
    }
    case 'year':
      return { from: `${y}-01-01`, to: today };
    case 'days30':
      return { from: addDays(today, -29), to: today };
  }
}

export function isPeriodKey(v: unknown): v is PeriodKey {
  return typeof v === 'string' && (PERIODS as readonly string[]).includes(v);
}

/**
 * How a figure moved against the period before. `pct` is set only where a percentage means
 * something: both periods on the same side of zero, and the earlier one not zero.
 */
export function change(current: bigint, previous: bigint) {
  const diff = current - previous;
  const pct =
    previous !== 0n && current >= 0n === previous > 0n
      ? Number((diff * 1000n) / (previous < 0n ? -previous : previous)) / 10
      : null;
  return { diff, pct, direction: diff > 0n ? 'up' : diff < 0n ? 'down' : 'flat' } as const;
}
