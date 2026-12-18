export function timesheetCost(hoursHundredths: number, hourlyRateKobo: bigint): bigint {
  if (hoursHundredths <= 0 || hourlyRateKobo <= 0n) return 0n;
  return (BigInt(hoursHundredths) * hourlyRateKobo + 50n) / 100n;
}

export function progressPercent(done: number, total: number): number {
  if (total <= 0) return 0;
  return Math.min(100, Math.round((done * 100) / total));
}

export function marginBps(revenue: bigint, cost: bigint): number | null {
  if (revenue <= 0n) return null;
  const profit = revenue - cost;
  return Number((profit * 10_000n) / revenue);
}

export function budgetComparison(budget: bigint, actual: bigint) {
  const variance = budget - actual;
  const overBudget = actual > budget;
  const utilisationBps = budget > 0n ? Number((actual * 10_000n) / budget) : 0;
  return { variance, overBudget, utilisationBps };
}

const CODE_SKIP = new Set([
  'a',
  'an',
  'and',
  'the',
  'of',
  'for',
  'to',
  'in',
  'on',
  'at',
  'by',
  '&',
]);

/**
 * The letters a project code starts with, taken from its name: "Ramadan Food Drive 1448" gives
 * "RFD", "Borehole" gives "BOR". Numbers and short joining words are left out; no usable name
 * gives "PRJ".
 */
export function projectCodeStem(name: string): string {
  const words = name
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9\s&]/g, ' ')
    .split(/\s+/)
    .filter((w) => w && !CODE_SKIP.has(w.toLowerCase()) && !/^\d+$/.test(w));
  if (words.length === 0) return 'PRJ';
  if (words.length === 1) return words[0]!.slice(0, 3).toUpperCase().padEnd(3, 'X');
  return words
    .slice(0, 4)
    .map((w) => w[0]!)
    .join('')
    .toUpperCase();
}

/** The next free "STEM-001" style code, given the codes already used. */
export function nextProjectCode(stem: string, used: string[]): string {
  const re = new RegExp(`^${stem}-(\\d+)$`, 'i');
  const top = used.reduce((m, c) => {
    const hit = re.exec(c.trim());
    return hit ? Math.max(m, Number(hit[1])) : m;
  }, 0);
  return `${stem}-${String(top + 1).padStart(3, '0')}`;
}
