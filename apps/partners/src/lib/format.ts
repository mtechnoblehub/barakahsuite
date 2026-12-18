// How the partner hub writes dates, months, percentages and counts: one way everywhere, read in Lagos.
// "10 Dec 2026", never 12/10/2026, which a Nigerian reader takes for 12 October. Month names and digits follow
// the page's language (setFormatLocale, from the i18n bridge): Arabic uses Arabic-Indic digits.
import { localizeDigits, setDisplayDigits } from '@barakah/ui';

type Lang = 'en' | 'ha' | 'ar';
// Kept here, not asked of the browser: Chrome has no Hausa date data and quietly answers in US English.
const MONTHS: Record<Lang, string[]> = {
  en: ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'],
  ha: ['Jan', 'Fab', 'Mar', 'Afi', 'May', 'Yun', 'Yul', 'Agu', 'Sat', 'Okt', 'Nuw', 'Dis'],
  ar: [
    'يناير',
    'فبراير',
    'مارس',
    'أبريل',
    'مايو',
    'يونيو',
    'يوليو',
    'أغسطس',
    'سبتمبر',
    'أكتوبر',
    'نوفمبر',
    'ديسمبر',
  ],
};

let lang: Lang = 'en';
/** the page's language, as next-intl names it (en-NG, ha-NG, ar-NG-u-nu-arab) */
export function setFormatLocale(intl: string) {
  lang = intl.startsWith('ha') ? 'ha' : intl.startsWith('ar') ? 'ar' : 'en';
  setDisplayDigits(lang === 'ar' ? 'arab' : 'latn');
}

/** a calendar day: an ISO date (2026-12-15) as it is, or an instant as the day it falls on in Lagos */
export function showDate(value: string | null | undefined): string {
  if (!value) return '—';
  const day = /^\d{4}-\d{2}-\d{2}$/.test(value)
    ? value
    : new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos' }).format(new Date(value));
  const [y, m, d] = day.split('-');
  return localizeDigits(`${Number(d)} ${MONTHS[lang][Number(m) - 1] ?? m} ${y}`);
}

/** an instant as the day and time it was in Lagos: "10 Dec 2026, 14:05" */
export function showDateTime(value: string | null | undefined): string {
  if (!value) return '—';
  const time = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Lagos',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(value));
  return `${showDate(value)}${lang === 'ar' ? '، ' : ', '}${localizeDigits(time)}`;
}

/** a month key (2026-11, or a date in it) as "Nov 2026" */
export function showMonth(value: string): string {
  const m = /^(\d{4})-(\d{2})/.exec(value);
  return m ? localizeDigits(`${MONTHS[lang][Number(m[2]) - 1]} ${m[1]}`) : value;
}

/** basis points as a percentage, without a needless ".0": 1000 → "10%", 150 → "1.5%" */
export const pct = (bps: number): string => localizeDigits(`${Number((bps / 100).toFixed(2))}%`);

/** a whole number in the page's digits: 1200 → "1,200" (or "١٬٢٠٠") */
export const num = (n: number): string => localizeDigits(n.toLocaleString('en-NG'));

/** days from today (Lagos) to a calendar day: negative when it has passed */
export function daysUntil(day: string | null | undefined): number | null {
  if (!day) return null;
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos' }).format(new Date());
  return Math.round(
    (Date.parse(`${day.slice(0, 10)}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000,
  );
}

/** a stored key as words, for a key the messages do not name: kyc_review → "KYC review" */
export const words = (key: string): string => {
  const s = key.replace(/_/g, ' ').replace(/\bkyc\b/i, 'KYC');
  return s.charAt(0).toUpperCase() + s.slice(1);
};
