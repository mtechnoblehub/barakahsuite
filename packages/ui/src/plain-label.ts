const SHORT_FORMS = new Set([
  'vat',
  'wht',
  'paye',
  'kyc',
  'nin',
  'bvn',
  'cac',
  'sms',
  'nrs',
  'pdf',
  'ifrs',
  'ias',
  'sme',
  'aaoifi',
  'grni',
  'gl',
  'ar',
  'ap',
  'fx',
  'oci',
  'nav',
  'ebitda',
]);

/** A stored code as people read it: `in_progress` becomes "In progress". Text that people typed keeps its own words. */
export function plainLabel(code: string | null | undefined): string {
  if (!code) return '';
  const words = code
    .replace(/_/g, ' ')
    .split(' ')
    .map((w) => (SHORT_FORMS.has(w.toLowerCase()) ? w.toUpperCase() : w))
    .join(' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}
