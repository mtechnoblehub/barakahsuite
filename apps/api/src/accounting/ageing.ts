import { ageingBucket, BUCKETS } from './sales.logic.js';

/** Narrows an ageing report, and says where its bands end. */
export interface AgeingOptions {
  branchId?: string;
  currency?: string;
  bands?: number[];
}
export const DEFAULT_BANDS = [30, 60, 90];

export const bandLabels = ([a, b, c]: number[]) => [
  'Current',
  `1-${a} days`,
  `${a! + 1}-${b}`,
  `${b! + 1}-${c}`,
  `Over ${c}`,
];

export interface AgeingDocument {
  id: string;
  number: string;
  issued: string;
  due: string;
  contactId: string;
  name: string;
  outstanding: bigint;
}

/** Open documents by contact and by how late they are, less the credit each contact has not used. */
export function ageingReport(
  date: string,
  documents: AgeingDocument[],
  credits: Array<{ contactId: string; name: string; credit: bigint }>,
  o: AgeingOptions = {},
) {
  const bands = o.bands ?? DEFAULT_BANDS;
  interface Row {
    contactId: string;
    name: string;
    buckets: Record<string, bigint>;
    total: bigint;
    credit: bigint;
    docs: Array<{
      id: string;
      number: string;
      issued: string;
      due: string;
      bucket: string;
      outstanding: string;
    }>;
  }
  const by = new Map<string, Row>();
  const row = (id: string, name: string) => {
    let r = by.get(id);
    if (!r) {
      r = {
        contactId: id,
        name,
        buckets: Object.fromEntries(BUCKETS.map((b) => [b, 0n])),
        total: 0n,
        credit: 0n,
        docs: [],
      };
      by.set(id, r);
    }
    return r;
  };
  for (const x of documents) {
    if (x.outstanding <= 0n) continue;
    const r = row(x.contactId, x.name);
    const bucket = ageingBucket(x.due, date, bands);
    r.buckets[bucket]! += x.outstanding;
    r.total += x.outstanding;
    r.docs.push({
      id: x.id,
      number: x.number,
      issued: x.issued,
      due: x.due,
      bucket,
      outstanding: x.outstanding.toString(),
    });
  }
  for (const x of credits) row(x.contactId, x.name).credit += x.credit;
  const rows = [...by.values()].sort((p, q) => p.name.localeCompare(q.name));
  const sum = (f: (r: Row) => bigint) => rows.reduce((s, r) => s + f(r), 0n);
  const str = (b: Record<string, bigint>) =>
    Object.fromEntries(Object.entries(b).map(([k, v]) => [k, v.toString()]));
  const total = sum((r) => r.total);
  const unapplied = sum((r) => r.credit);
  return {
    asOf: date,
    buckets: BUCKETS,
    bands,
    bandLabels: bandLabels(bands),
    rows: rows.map((r) => ({
      contactId: r.contactId,
      name: r.name,
      ...str(r.buckets),
      total: r.total.toString(),
      unappliedCredit: r.credit.toString(),
      net: (r.total - r.credit).toString(),
      documents: r.docs.sort((p, q) => p.due.localeCompare(q.due)),
    })),
    totals: {
      ...str(Object.fromEntries(BUCKETS.map((b) => [b, sum((r) => r.buckets[b]!)]))),
      total: total.toString(),
      unappliedCredit: unapplied.toString(),
      net: (total - unapplied).toString(),
    },
  };
}
