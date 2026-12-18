'use client';
import { useLocale, useTranslations } from 'next-intl';
import { setErrorTranslator } from '@/lib/api';
import { setFormatLocale } from '@/lib/format';

/**
 * Hands the page's language to the plain helpers outside React (showDate, pct, amounts): month names and digits
 * follow it. Rendered before the rest of the hub, so they speak the page's language from the first render on.
 */
export function I18nBridge() {
  const locale = useLocale();
  const t = useTranslations('errors');
  setFormatLocale(locale);
  // English pages keep the API's own wording, which can say more than a code's general message
  setErrorTranslator(
    locale.startsWith('en') ? null : (code) => (t.has(code as never) ? t(code as 'SERVER') : null),
  );
  return null;
}
