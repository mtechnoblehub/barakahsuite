/**
 * Dates for the dashboard: which earlier period a figure is compared with, and how a period is cut
 * into buckets for the cash chart. Plain ISO dates (YYYY-MM-DD), no time zones: the caller has already
 * settled "today" in Lagos time.
 */

const pad = (n: number) => String(n).padStart(2, '0');
const toIso = (d: Date) =>
  `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
const fromIso = (s: string) => new Date(`${s}T00:00:00Z`);
const daysInMonth = (y: number, m0: number) => new Date(Date.UTC(y, m0 + 1, 0)).getUTCDate();

export function addDays(iso: string, n: number): string {
  const d = fromIso(iso);
  d.setUTCDate(d.getUTCDate() + n);
  return toIso(d);
}

/** Same day `n` months earlier, kept inside the month (31 March less one month is 28 or 29 February). */
export function addMonths(iso: string, n: number): string {
  const [y, m, d] = iso.split('-').map(Number) as [number, number, number];
  const total = y * 12 + (m - 1) + n;
  const ny = Math.floor(total / 12);
  const nm = total % 12;
  return `${ny}-${pad(nm + 1)}-${pad(Math.min(d, daysInMonth(ny, nm)))}`;
}

export function daysBetween(from: string, to: string): number {
  return Math.round((fromIso(to).getTime() - fromIso(from).getTime()) / 86_400_000) + 1;
}

/**
 * The period a figure is compared with. A period that starts on the 1st (this month, this quarter,
 * this year, so far) is compared with the same stretch of the months before it: 1 to 14 December
 * against 1 to 14 November. Any other period is compared with the same number of days just before it.
 */
export function previousPeriod(from: string, to: string): { from: string; to: string } {
  if (from.endsWith('-01')) {
    const [fy, fm] = from.split('-').map(Number) as [number, number];
    const [ty, tm] = to.split('-').map(Number) as [number, number];
    const months = (ty - fy) * 12 + (tm - fm) + 1;
    return { from: addMonths(from, -months), to: addMonths(to, -months) };
  }
  const len = daysBetween(from, to);
  return { from: addDays(from, -len), to: addDays(from, -1) };
}

export type Granularity = 'day' | 'week' | 'month';

/** Days up to about two months, weeks up to about six, months beyond. */
export function granularityFor(from: string, to: string): Granularity {
  const days = daysBetween(from, to);
  return days <= 62 ? 'day' : days <= 186 ? 'week' : 'month';
}

/** The first day of each bucket from `from` to `to`; weeks start on Monday, months on the 1st. */
export function bucketStarts(from: string, to: string, g: Granularity): string[] {
  const out: string[] = [];
  if (g === 'day') {
    for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
    return out;
  }
  if (g === 'week') {
    const dow = (fromIso(from).getUTCDay() + 6) % 7; // Monday = 0
    for (let d = addDays(from, -dow); d <= to; d = addDays(d, 7)) out.push(d < from ? from : d);
    return out;
  }
  for (let d = `${from.slice(0, 7)}-01`; d <= to; d = addMonths(d, 1))
    out.push(d < from ? from : d);
  return out;
}

/** Which bucket a date falls in, given the sorted bucket starts. */
export function bucketIndex(starts: string[], date: string): number {
  let i = 0;
  while (i + 1 < starts.length && starts[i + 1]! <= date) i++;
  return i;
}
