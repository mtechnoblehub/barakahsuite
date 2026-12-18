export type Kobo = string | bigint;

/**
 * The digits amounts and numbers are written in. The Arabic interface uses Arabic-Indic digits (٠١٢٣) with the Arabic
 * thousands and decimal marks (٬ ٫); every other language, and the admin console, Western digits. Set by the app as
 * the page's language changes (see setDisplayLocale in apps/web).
 */
export type Digits = 'latn' | 'arab';
let digits: Digits = 'latn';
export const setDisplayDigits = (d: Digits) => {
  digits = d;
};
export const displayDigits = (): Digits => digits;

const ARABIC_INDIC = '٠١٢٣٤٥٦٧٨٩';
/** a number already written with Western digits, written in the page's digits */
export function localizeDigits(s: string): string {
  if (digits === 'latn') return s;
  return s.replace(/[0-9.,%]/g, (c) =>
    c === ',' ? '٬' : c === '.' ? '٫' : c === '%' ? '٪' : ARABIC_INDIC[Number(c)]!,
  );
}
/** digits a person typed in either script (٠-٩, ۰-۹, 0-9), as Western digits, so amounts parse either way */
export const westernDigits = (s: string): string =>
  s
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/٫/g, '.')
    .replace(/٬/g, ',');

export function formatNaira(
  kobo: Kobo | null | undefined,
  opts: { symbol?: boolean } = {},
): string {
  if (kobo === null || kobo === undefined || kobo === '') return '';
  const v = BigInt(kobo);
  const neg = v < 0n;
  const abs = neg ? -v : v;
  const whole = (abs / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const body = `${whole}.${(abs % 100n).toString().padStart(2, '0')}`;
  return `${neg ? '-' : ''}${opts.symbol === false ? '' : '₦'}${localizeDigits(body)}`;
}

export function parseNairaToKobo(
  input: string,
  opts: { allowNegative?: boolean } = {},
): bigint | null {
  let s = westernDigits(input)
    .trim()
    .replace(/^(NGN|N|₦)\s*/i, '')
    .replace(/\s+/g, '');
  let neg = false;
  if (s.startsWith('-')) {
    if (!opts.allowNegative) return null;
    neg = true;
    s = s.slice(1);
  }
  if (!/^(\d{1,3}(,\d{3})+|\d+)(\.\d{1,2})?$/.test(s)) return null;
  const [w, f = ''] = s.replace(/,/g, '').split('.');
  const kobo = BigInt(w!) * 100n + BigInt(f.padEnd(2, '0'));
  return neg ? -kobo : kobo;
}

export const isQuantity = (raw: string): boolean => {
  const s = westernDigits(raw).trim();
  return /^\d{1,9}(\.\d{1,3})?$/.test(s) && Number(s) > 0;
};
