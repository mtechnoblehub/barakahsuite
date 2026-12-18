'use client';

import { Badge } from '@barakah/ui';
import { useTranslations } from 'next-intl';
import Link from 'next/link';
import { useEffect } from 'react';
import { trackUpgradeEvent } from '@/components/upgrade-prompt';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';
import type { Subscription } from '@/lib/types';

/**
 * Live annual document quota indicator shown on Accounting screens for Free Bookkeeping:
 *  - < 50%: Compact green indicator showing remaining documents
 *  - 50%–79%: Usage indicator with progress bar
 *  - 80%–99%: Friendly Barakah green & gold upgrade notification
 *  - 100%: Entry restriction banner with prominent "Upgrade Now" button
 */
export function FreeTierQuotaStrip() {
  const { can, hasModule } = useSession();
  const tu = useTranslations('upgrade');
  const isFreeCandidate =
    !hasModule('foundation') && !hasModule('hr') && can('billing:subscription:read');
  const sub = useApi<Subscription>('/billing/subscription', { enabled: isFreeCandidate });

  const q = sub.data?.usage?.freeTierQuota;

  useEffect(() => {
    if (q && (q.percentUsed >= 50 || q.limitReached || q.cycleEnded)) {
      trackUpgradeEvent('bills_payouts', 'impression');
    }
  }, [q]);

  if (!q) return null;

  const isLocked = q.limitReached || q.cycleEnded;
  const isWarn = !isLocked && q.percentUsed >= 80;
  const isMid = !isLocked && !isWarn && q.percentUsed >= 50;

  const tone = isLocked ? 'danger' : isWarn ? 'warning' : isMid ? 'info' : 'success';

  const bg = isLocked
    ? 'linear-gradient(135deg, #5c1616 0%, #8a2020 100%)'
    : isWarn
      ? 'linear-gradient(135deg, #123828 0%, #1f6b45 100%)'
      : '#f4f8f6';
  const textColor = isLocked || isWarn ? '#ffffff' : '#163e2d';
  const border = isLocked ? '#ef4444' : isWarn ? '#d8a82e' : '#d5e4dc';

  return (
    <div
      role="status"
      style={{
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 10,
        padding: '10px 14px',
        marginBlock: '0 14px',
        borderRadius: 10,
        background: bg,
        color: textColor,
        border: `1px solid ${border}`,
        fontSize: 13,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <Badge tone={tone}>
          {tu('freeBookkeeping')} · {q.percentUsed}%
        </Badge>
        <span>
          {isLocked
            ? tu('docsReached', { limit: q.limit })
            : isWarn
              ? tu('docsWarn', {
                  remaining: q.remaining,
                  limit: q.limit,
                })
              : tu('docsLeft', {
                  remaining: q.remaining,
                  limit: q.limit,
                  used: q.used,
                })}
        </span>
      </div>
      <Link
        href="/billing"
        onClick={() => trackUpgradeEvent('bills_payouts', 'click')}
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          padding: isLocked || isWarn ? '6px 12px' : '4px 10px',
          borderRadius: 8,
          background: isLocked || isWarn ? '#d8a82e' : 'transparent',
          color: isLocked || isWarn ? '#123828' : 'var(--brand, #1f6b45)',
          fontWeight: 700,
          fontSize: 12,
          textDecoration: 'none',
          whiteSpace: 'nowrap',
        }}
      >
        {isLocked || isWarn ? tu('upgradeNow') : tu('viewQuota')}
      </Link>
    </div>
  );
}
