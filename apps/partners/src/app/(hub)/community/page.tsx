'use client';

import { Alert, Badge, Card, EmptyState, PageHead, Skeleton, Stat } from '@barakah/ui';
import { useTranslations } from 'next-intl';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { get, peek } from '@/lib/api';
import { num } from '@/lib/format';
import { useLabel } from '@/lib/labels';

interface Standing {
  id: string;
  state: string;
  lga: string;
  name: string;
  description: string | null;
  lead: { id: string; name: string } | null;
  partners: number;
  referredBusinesses: number;
  payingBusinesses: number;
  rank: number;
}

interface MyCommunity {
  community: Standing | null;
  members: Array<{
    id: string;
    name: string;
    organizationName: string | null;
    tier: string;
    referredBusinesses: number;
    payingBusinesses: number;
    isYou: boolean;
    isLead: boolean;
  }>;
  leaderboard: Standing[];
  communityCount: number;
}

/** A community staff gave its own name, so its place is worth showing beside it. */
const renamed = (c: Standing) => c.name !== `${c.lga}, ${c.state}`;

/** The partners of the partner's LGA, how the community ranks, and the leading communities. */
export default function CommunityPage() {
  const t = useTranslations('community');
  const tier = useLabel('tier');
  const [d, setD] = useState<MyCommunity | null>(() => peek<MyCommunity>('/partner/community'));
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    get<MyCommunity>('/partner/community')
      .then(setD)
      .catch((e: Error) => setError(e.message));
  }, []);

  const c = d?.community ?? null;
  return (
    <>
      <PageHead title={c ? c.name : t('title')} sub={t('sub')} />
      {error && <Alert tone="danger">{error}</Alert>}
      {!d ? (
        <Skeleton lines={6} />
      ) : !c ? (
        <Card>
          <EmptyState
            icon="map-pin"
            title={t('title')}
            action={
              <Link className="btn btn-primary" href="/profile">
                {t('title')}
              </Link>
            }
          >
            {t('noPlace')}
          </EmptyState>
        </Card>
      ) : (
        <>
          {(renamed(c) || c.lead) && (
            <p className="muted">
              {[
                renamed(c) && t('place', { lga: c.lga, state: c.state }),
                c.lead && t('lead', { name: c.lead.name }),
              ]
                .filter(Boolean)
                .join(' · ')}
            </p>
          )}
          {c.description && <p>{c.description}</p>}
          <div className="stats">
            <Stat
              label={t('rank')}
              icon="trending-up"
              chip="gold"
              value={t('rankValue', {
                rank: c.rank,
                count: Math.max(d.communityCount, c.rank),
              })}
            />
            <Stat label={t('partners')} icon="users" value={num(c.partners)} />
            <Stat
              label={t('paying')}
              icon="handshake"
              chip="blue"
              value={num(c.payingBusinesses)}
            />
            <Stat label={t('referred')} icon="building-2" value={num(c.referredBusinesses)} />
          </div>

          <Card title={t('members', { name: c.name })}>
            <div className="table-wrap stack">
              <table className="table">
                <caption className="visually-hidden">{t('caption')}</caption>
                <thead>
                  <tr>
                    <th>{t('member')}</th>
                    <th>{t('tier')}</th>
                    <th className="num-col">{t('paying')}</th>
                    <th className="num-col">{t('referred')}</th>
                  </tr>
                </thead>
                <tbody>
                  {d.members.map((m) => (
                    <tr key={m.id}>
                      <td data-label={t('member')}>
                        <strong>{m.name}</strong> {m.isYou && <Badge tone="info">{t('you')}</Badge>}{' '}
                        {m.isLead && <Badge tone="success">{t('leadBadge')}</Badge>}
                        {m.organizationName && (
                          <div className="small muted">{m.organizationName}</div>
                        )}
                      </td>
                      <td data-label={t('tier')}>{tier(m.tier)}</td>
                      <td data-label={t('paying')} className="num num-col">
                        {num(m.payingBusinesses)}
                      </td>
                      <td data-label={t('referred')} className="num num-col">
                        {num(m.referredBusinesses)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>

          <Card title={t('board')}>
            <p className="muted small">{t('boardSub')}</p>
            <div className="table-wrap stack">
              <table className="table">
                <caption className="visually-hidden">{t('boardCaption')}</caption>
                <thead>
                  <tr>
                    <th className="num-col">#</th>
                    <th>{t('community')}</th>
                    <th className="num-col">{t('partners')}</th>
                    <th className="num-col">{t('paying')}</th>
                    <th className="num-col">{t('referred')}</th>
                  </tr>
                </thead>
                <tbody>
                  {d.leaderboard.map((b) => (
                    <tr key={b.id} aria-current={b.id === c.id ? 'true' : undefined}>
                      <td data-label="#" className="num num-col">
                        {num(b.rank)}
                      </td>
                      <td data-label={t('community')}>
                        <strong>{b.name}</strong>{' '}
                        {b.id === c.id && <Badge tone="info">{t('yours')}</Badge>}
                        {renamed(b) && (
                          <div className="small muted">
                            {t('place', { lga: b.lga, state: b.state })}
                          </div>
                        )}
                      </td>
                      <td data-label={t('partners')} className="num num-col">
                        {num(b.partners)}
                      </td>
                      <td data-label={t('paying')} className="num num-col">
                        {num(b.payingBusinesses)}
                      </td>
                      <td data-label={t('referred')} className="num num-col">
                        {num(b.referredBusinesses)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
        </>
      )}
    </>
  );
}
