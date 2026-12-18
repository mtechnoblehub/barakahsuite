'use client';
import { LanguageToggle } from '@barakah/ui';
import { useTranslations } from 'next-intl';
import { LANGUAGE_OPTIONS, useChangeLocale } from '@/i18n/use-change-locale';

/** English, Hausa or Arabic: kept in the language cookie the site and the app share */
export function LanguageSwitch() {
  const t = useTranslations('common');
  const language = useChangeLocale();
  return (
    <LanguageToggle
      value={language.current}
      options={LANGUAGE_OPTIONS}
      onChange={language.change}
      label={t('language')}
      disabled={language.pending}
    />
  );
}
