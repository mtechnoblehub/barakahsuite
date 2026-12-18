'use client';

import { Skeleton } from '@barakah/ui';
import { useTranslations } from 'next-intl';

/** Shown the moment a menu item is clicked, while the next page loads. */
export default function HubLoading() {
  const t = useTranslations('common');
  return (
    <div aria-busy="true">
      <span className="visually-hidden">{t('loading')}</span>
      <Skeleton lines={8} />
    </div>
  );
}
