'use client';
import { type PinnedAnnouncementItem, PinnedAnnouncements } from '@barakah/ui';
import { useTranslations } from 'next-intl';
import { useEffect, useState } from 'react';
import { get } from '@/lib/api';

/** Staff announcements pinned to the top of every Partner Hub page (promotions, targets, maintenance) until ended. */
export function PinnedBanner() {
  const t = useTranslations('hub');
  const [items, setItems] = useState<PinnedAnnouncementItem[]>([]);
  useEffect(() => {
    let live = true;
    const load = () =>
      get<{ announcements: PinnedAnnouncementItem[] }>('/partner/announcements/pinned')
        .then((r) => live && setItems(r.announcements))
        .catch(() => undefined); // a banner that cannot load must never break the page
    void load();
    // checked every two minutes, so a new notice reaches pages that are already open
    const timer = setInterval(() => void load(), 120_000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, []);
  return (
    <PinnedAnnouncements items={items} label={t('pinnedLabel')} refreshLabel={t('pinnedRefresh')} />
  );
}
