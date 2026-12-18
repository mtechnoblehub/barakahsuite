'use client';
import { Alert, Button } from '@barakah/ui';
import { useTranslations } from 'next-intl';
import Link from 'next/link';
import { useOffline } from '@/lib/offline';

export function OfflineBanner() {
  const t = useTranslations('offline');
  const { online, allowed, waiting, sending, send } = useOffline();
  const ready = waiting.filter((s) => !s.refused).length;
  const refused = waiting.length - ready;
  // only quick sales waiting: say "sales", as people know them; anything else: "records"
  const onlySales = waiting.every((s) => (s.kind ?? 'quick_sale') === 'quick_sale');
  if (online && waiting.length === 0) return null;
  return (
    <div className="offline-banner" role="status" aria-live="polite">
      {!online && (
        <Alert tone="warning">
          {t.rich(allowed ? 'offlineMode' : 'offline', { strong: (c) => <strong>{c}</strong> })}
        </Alert>
      )}
      {ready > 0 && (
        <Alert tone="info">
          {t(onlySales ? 'waitingSales' : 'waiting', { count: ready })}{' '}
          {online && (
            <Button small variant="secondary" loading={sending} onClick={() => void send()}>
              {t('sendNow')}
            </Button>
          )}
        </Alert>
      )}
      {refused > 0 && (
        <Alert tone="danger">
          {t(onlySales ? 'refusedSales' : 'refused', { count: refused })}{' '}
          <Link className="link" href={onlySales ? '/accounting/quick-sale' : '/offline'}>
            {t('seeWhy')}
          </Link>
        </Alert>
      )}
    </div>
  );
}
