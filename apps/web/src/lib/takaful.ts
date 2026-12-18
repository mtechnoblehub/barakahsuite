export type CoverageType = 'general' | 'family' | 'motor' | 'marine' | 'fire' | 'cargo' | 'micro';

/** Takaful coverage types, with examples in brackets so a business knows which to pick. */
export const COVERAGE_TYPES: Array<{ value: CoverageType; label: string }> = [
  { value: 'general', label: 'General business (car, warehouse, shop, office equipment)' },
  { value: 'fire', label: 'Fire & perils (buildings, stock, machinery)' },
  { value: 'cargo', label: 'Goods in transit (cargo, deliveries)' },
  { value: 'motor', label: 'Commercial motor (vans, trucks, fleet)' },
  { value: 'marine', label: 'Marine (vessels, imports, exports)' },
  { value: 'family', label: 'Family (life, health, staff group cover)' },
  { value: 'micro', label: 'Micro-Takaful (small traders, artisans)' },
];

/** The short name, without the examples. */
export const coverageLabel = (t: string) =>
  COVERAGE_TYPES.find((c) => c.value === t)?.label.split(' (')[0] ?? t;
