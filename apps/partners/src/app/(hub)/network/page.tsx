'use client';

import {
  Alert,
  Badge,
  Card,
  EmptyState,
  formatNaira,
  Icon,
  PageHead,
  Skeleton,
  Stat,
} from '@barakah/ui';
import { useTranslations } from 'next-intl';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { get, peek } from '@/lib/api';
import { num, showDate } from '@/lib/format';
import { useLabel } from '@/lib/labels';

interface RecruitRow {
  id: string;
  name: string;
  category: string;
  tier: string;
  onboarding_stage: string;
  joined_at: string;
  active_customers: number;
  l2_override_earned_kobo: string;
}

export default function PartnerNetworkPage() {
  const t = useTranslations('network');
  const category = useLabel('category');
  const tier = useLabel('tier');
  const [recruits, setRecruits] = useState<RecruitRow[] | null>(
    () => peek<{ recruits: RecruitRow[] }>('/partner/network')?.recruits ?? null,
  );
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    get<{ recruits: RecruitRow[] }>('/partner/network')
      .then((r) => setRecruits(r.recruits))
      .catch((e: Error) => setError(e.message));
  }, []);

  const earned = (recruits ?? []).reduce((a, r) => a + BigInt(r.l2_override_earned_kobo), 0n);
  const businesses = (recruits ?? []).reduce((a, r) => a + r.active_customers, 0);
  const activeCount = (recruits ?? []).filter((r) => r.onboarding_stage === 'active').length;

  return (
    <>
      <PageHead
        title={t('title')}
        sub={t('sub')}
        actions={
          <Link className="btn btn-secondary" href="/referrals">
            <Icon name="send" size="sm" /> {t('invite')}
          </Link>
        }
      />

      {error && <Alert tone="danger">{error}</Alert>}

      {recruits && recruits.length > 0 && (
        <div className="stats">
          <Stat
            label={t('recruited')}
            icon="users"
            value={num(recruits.length)}
            hint={t('activeCount', { count: activeCount })}
          />
          <Stat label={t('businesses')} icon="handshake" chip="blue" value={num(businesses)} />
          <Stat
            label={t('earned')}
            icon="coins"
            chip="gold"
            value={formatNaira(earned.toString())}
          />
        </div>
      )}

      <Card>
        {!recruits ? (
          <Skeleton lines={5} />
        ) : recruits.length === 0 ? (
          <EmptyState
            icon="users"
            title={t('emptyTitle')}
            action={
              <Link className="btn btn-primary" href="/referrals">
                {t('getLink')}
              </Link>
            }
          >
            {t('emptyText')}
          </EmptyState>
        ) : (
          <div className="table-wrap stack">
            <table className="table">
              <caption className="visually-hidden">{t('caption')}</caption>
              <thead>
                <tr>
                  <th>{t('partner')}</th>
                  <th>{t('status')}</th>
                  <th className="num-col">{t('payingBusinesses')}</th>
                  <th className="num-col">{t('youEarned')}</th>
                </tr>
              </thead>
              <tbody>
                {recruits.map((r) => (
                  <tr key={r.id}>
                    <td data-label={t('partner')}>
                      <strong>{r.name}</strong>
                      <div className="small muted">
                        {t('recruitLine', {
                          category: category(r.category),
                          tier: tier(r.tier),
                          date: showDate(r.joined_at),
                        })}
                      </div>
                    </td>
                    <td data-label={t('status')}>
                      {r.onboarding_stage === 'active' ? (
                        <Badge tone="success">{t('active')}</Badge>
                      ) : (
                        <Badge tone="warning">{t('settingUp')}</Badge>
                      )}
                    </td>
                    <td data-label={t('payingBusinesses')} className="num num-col">
                      {num(r.active_customers)}
                    </td>
                    <td data-label={t('youEarned')} className="num num-col">
                      {formatNaira(r.l2_override_earned_kobo)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </>
  );
}
