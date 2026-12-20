'use client';
import { type PinnedAnnouncementItem, PinnedAnnouncements } from '@barakah/ui';
import { useTranslations } from 'next-intl';
import { useApi } from '@/lib/queries';

/** Staff announcements pinned to the top of every page (promotions, maintenance, upgrades) until staff end them. */
export function PinnedBanner() {
  const t = useTranslations('shell');
  // checked every two minutes, so a maintenance or upgrade notice reaches pages that are already open
  const q = useApi<{ announcements: PinnedAnnouncementItem[] }>(
    '/announcements/pinned',
    undefined,
    {
      refetchMs: 120_000,
    },
  );
  return (
    <PinnedAnnouncements
      items={q.data?.announcements ?? []}
      label={t('pinnedLabel')}
      refreshLabel={t('pinnedRefresh')}
    />
  );
}
