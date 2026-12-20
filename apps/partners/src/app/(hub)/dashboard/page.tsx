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
  StatusBadge,
} from '@barakah/ui';
import { useTranslations } from 'next-intl';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { get, type PartnerProfile, peek } from '@/lib/api';
import { num, pct, showDate, showMonth } from '@/lib/format';
import { useLabel } from '@/lib/labels';

interface DashboardData {
  partner: PartnerProfile;
  balances: {
    pendingKobo: string;
    availableKobo: string;
    reservedKobo: string;
    paidKobo: string;
    totalEarnedKobo: string;
  };
  stats: {
    totalReferrals: number;
    activeSubscribers: number;
    renewing30d: number;
    directRecruits: number;
    openProspects: number;
    unreadAlerts: number;
  };
  monthlyEarnings: Array<{ month: string; earned_kobo: string }>;
  upcomingRenewals: Array<{
    tenant_id: string;
    company_name: string;
    plan_name: string | null;
    status: string;
    current_period_end: string | null;
  }>;
  recentAlerts?: Array<{
    id: string;
    kind: string;
    title: string;
    body: string;
    is_broadcast: boolean;
    read_at: string | null;
    created_at: string;
  }>;
  activeRate: {
    version: number;
    l1Year1Bps: number;
    l1LaterBps: number;
    l2Year1Bps: number;
    l2LaterBps: number;
    l2Base: string;
  };
}

/** paying businesses needed to reach each tier, from the one below it */
const TIERS: Array<{ key: PartnerProfile['tier']; from: number }> = [
  { key: 'registered', from: 0 },
  { key: 'bronze', from: 1 },
  { key: 'silver', from: 11 },
  { key: 'gold', from: 26 },
  { key: 'platinum', from: 51 },
  { key: 'elite', from: 101 },
];

/** the onboarding steps, in order, as the account moves through them */
const STEPS: Array<{ stage: 'kyc_review' | 'agreement_pending' | 'training_pending' }> = [
  { stage: 'kyc_review' },
  { stage: 'agreement_pending' },
  { stage: 'training_pending' },
];

export default function PartnerDashboardPage() {
  const t = useTranslations('dashboard');
  const ts = useTranslations('support');
  const tierName = useLabel('tier');
  const [data, setData] = useState<DashboardData | null>(() =>
    peek<DashboardData>('/partner/dashboard'),
  );
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    get<DashboardData>('/partner/dashboard')
      .then(setData)
      .catch((e: Error) => setError(e.message));
  }, []);

  if (error) return <Alert tone="danger">{error}</Alert>;
  if (!data) return <Skeleton lines={8} />;

  const { partner, balances, stats, monthlyEarnings, upcomingRenewals, activeRate } = data;
  const firstName = partner.name.split(' ')[0] ?? partner.name;
  const active = partner.onboardingStage === 'active';

  // tier progress: paying businesses so far, against the next tier's threshold
  const at = Math.max(
    0,
    TIERS.findIndex((x) => x.key === partner.tier),
  );
  const tier = TIERS[at]!;
  const next = TIERS[at + 1];
  const toGo = next ? Math.max(0, next.from - stats.activeSubscribers) : 0;
  const progress = next
    ? Math.min(
        100,
        Math.round(((stats.activeSubscribers - tier.from) / (next.from - tier.from)) * 100),
      )
    : 100;
  const stepsDone = STEPS.filter(
    (s) => STEPS.findIndex((x) => x.stage === partner.onboardingStage) > STEPS.indexOf(s),
  ).length;
  const canWithdraw = BigInt(balances.availableKobo) > 0n;

  return (
    <>
      <PageHead
        title={t('welcome', { name: firstName })}
        sub={t('sub')}
        actions={
          <div className="actions">
            <Link className="btn btn-secondary" href="/referrals">
              <Icon name="handshake" size="sm" /> {t('shareLink')}
            </Link>
            {canWithdraw && (
              <Link className="btn btn-primary" href="/commissions">
                <Icon name="banknote" size="sm" />{' '}
                {t('withdraw', { amount: formatNaira(balances.availableKobo) })}
              </Link>
            )}
          </div>
        }
      />

      {!active && partner.onboardingStage !== 'rejected' && (
        <Card className="ph-onboard">
          <div className="ph-onboard-head">
            <div>
              <h2>{t('setupTitle')}</h2>
              <p className="small muted">
                {t('setupText', { done: stepsDone, total: STEPS.length })}
              </p>
            </div>
            <Link className="btn btn-primary" href="/onboarding">
              {t('continueSetup')} <Icon name="arrow-right" size="sm" />
            </Link>
          </div>
          <ol className="ph-steps">
            {STEPS.map((s, i) => {
              const done = i < stepsDone;
              const now = i === stepsDone;
              return (
                <li key={s.stage} className={done ? 'done' : now ? 'now' : undefined}>
                  <span className="ph-step-mark" aria-hidden="true">
                    {done ? <Icon name="check" size="sm" /> : num(i + 1)}
                  </span>
                  <span>
                    {t(`steps.${s.stage}`)}
                    <span className="visually-hidden">
                      {done ? t('stepDone') : now ? t('stepNext') : t('stepTodo')}
                    </span>
                  </span>
                </li>
              );
            })}
          </ol>
        </Card>
      )}

      <div className="stats">
        <Link className="stat-link" href="/referrals">
          <Stat
            label={t('stats.referred')}
            icon="users"
            value={num(stats.totalReferrals)}
            hint={t('stats.payingNow', { count: stats.activeSubscribers })}
          />
        </Link>
        <Link className="stat-link" href="/commissions">
          <Stat
            label={t('stats.pending')}
            icon="hourglass"
            chip="gold"
            value={formatNaira(balances.pendingKobo)}
            hint={t('stats.pendingHint')}
          />
        </Link>
        <Link className="stat-link" href="/commissions">
          <Stat
            label={t('stats.available')}
            icon="wallet"
            value={formatNaira(balances.availableKobo)}
            hint={
              BigInt(balances.reservedKobo) > 0n
                ? t('stats.onItsWay', { amount: formatNaira(balances.reservedKobo) })
                : t('stats.ready')
            }
          />
        </Link>
        <Link className="stat-link" href="/commissions">
          <Stat
            label={t('stats.paid')}
            icon="banknote"
            chip="blue"
            value={formatNaira(balances.paidKobo)}
            hint={t('stats.paidHint', { amount: formatNaira(balances.totalEarnedKobo) })}
          />
        </Link>
      </div>

      <div className="ph-cols">
        <Card>
          <div className="card-head">
            <h2>{t('tier')}</h2>
            <span className="ph-tier-name">
              <Icon name="star" size="sm" /> {tierName(tier.key)}
            </span>
          </div>
          {next ? (
            <>
              <div
                className="progress"
                role="progressbar"
                aria-label={t('progressTo', { tier: tierName(next.key) })}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={progress}
              >
                <i style={{ inlineSize: `${Math.max(progress, 3)}%` }} />
              </div>
              <p className="small muted" style={{ marginBlockEnd: 0 }}>
                {toGo === 0
                  ? t('reached', { tier: tierName(next.key) })
                  : t('toGo', { count: toGo, tier: tierName(next.key) })}
              </p>
            </>
          ) : (
            <p className="small muted">{t('topTier')}</p>
          )}
        </Card>

        <Card>
          <div className="card-head">
            <h2>{t('glance')}</h2>
          </div>
          <ul className="ph-glance">
            <li>
              <Link href="/pipeline">
                <Icon name="users" size="sm" />
                <span>{t('leads')}</span>
                <strong>{num(stats.openProspects)}</strong>
              </Link>
            </li>
            <li>
              <Link href="/network">
                <Icon name="trending-up" size="sm" />
                <span>{t('recruits')}</span>
                <strong>{num(stats.directRecruits)}</strong>
              </Link>
            </li>
            <li>
              <Link href="/referrals">
                <Icon name="calendar" size="sm" />
                <span>{t('renewals30')}</span>
                <strong>{num(stats.renewing30d)}</strong>
              </Link>
            </li>
            <li>
              <Link href="/support">
                <Icon name="bell" size="sm" />
                <span>{t('unread')}</span>
                <strong className={stats.unreadAlerts > 0 ? 'ph-unread' : undefined}>
                  {num(stats.unreadAlerts)}
                </strong>
              </Link>
            </li>
          </ul>
        </Card>
      </div>

      {data.recentAlerts && data.recentAlerts.length > 0 && (
        <Card>
          <div className="card-head">
            <h2>
              <Icon name="bell" size="sm" /> {t('announcements')}
            </h2>
            <Link className="link small" href="/support">
              {t('viewAll')}
            </Link>
          </div>
          {/* one line each, so news never pushes the money out of sight; the full text is under Messages */}
          <ul className="ph-alerts" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
            {data.recentAlerts.slice(0, 3).map((a) => (
              <li
                key={a.id}
                className={!a.read_at ? 'unread' : undefined}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 10,
                  paddingBlock: 8,
                  borderBottom: '1px solid var(--border)',
                  minInlineSize: 0,
                }}
              >
                <Badge tone={a.is_broadcast ? 'info' : 'neutral'}>
                  {ts.has(`kinds.${a.kind}` as never)
                    ? ts(`kinds.${a.kind}` as 'kinds.payout')
                    : a.kind}
                </Badge>
                <span
                  title={`${a.title}: ${a.body}`}
                  style={{
                    flex: 1,
                    minInlineSize: 0,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  <strong>{a.title}</strong>
                  <span className="small muted"> · {a.body}</span>
                </span>
                <span className="small muted" style={{ whiteSpace: 'nowrap' }}>
                  {showDate(a.created_at)}
                </span>
              </li>
            ))}
          </ul>
        </Card>
      )}

      <div className="ph-cols">
        <Card title={t('earnings')}>
          {monthlyEarnings.length === 0 ? (
            <EmptyState icon="trending-up" title={t('noEarnings')}>
              {t('noEarningsText')}
            </EmptyState>
          ) : (
            <div className="table-wrap stack">
              <table className="table">
                <caption className="visually-hidden">{t('earningsCaption')}</caption>
                <thead>
                  <tr>
                    <th>{t('cols.month')}</th>
                    <th className="num-col">{t('cols.earned')}</th>
                  </tr>
                </thead>
                <tbody>
                  {monthlyEarnings.map((m) => (
                    <tr key={m.month}>
                      <td>{showMonth(m.month)}</td>
                      <td className="num num-col">{formatNaira(m.earned_kobo)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>

        <Card title={t('renewalTitle')}>
          {upcomingRenewals.length === 0 ? (
            <EmptyState
              icon="calendar"
              title={t('nothingRenew')}
              action={
                <Link className="btn btn-secondary btn-sm" href="/referrals">
                  {t('getLink')}
                </Link>
              }
            >
              {t('nothingRenewText')}
            </EmptyState>
          ) : (
            <div className="table-wrap stack">
              <table className="table">
                <caption className="visually-hidden">{t('renewalsCaption')}</caption>
                <thead>
                  <tr>
                    <th>{t('cols.business')}</th>
                    <th>{t('cols.plan')}</th>
                    <th>{t('cols.status')}</th>
                    <th>{t('cols.renewsOn')}</th>
                  </tr>
                </thead>
                <tbody>
                  {upcomingRenewals.map((r) => (
                    <tr key={r.tenant_id}>
                      <td>
                        <strong>{r.company_name}</strong>
                      </td>
                      <td>{r.plan_name ?? '—'}</td>
                      <td>
                        <StatusBadge status={r.status} />
                      </td>
                      <td>{showDate(r.current_period_end)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      </div>

      <Card>
        <div className="card-head">
          <h2>{t('howEarn')}</h2>
          <span className="muted small">{t('ratesVersion', { version: activeRate.version })}</span>
        </div>
        <ul className="ph-rates">
          <li>
            <span className="ph-rate">{pct(activeRate.l1Year1Bps)}</span>
            <span>
              {t.rich('rateL1', {
                first: pct(activeRate.l1Year1Bps),
                later: pct(activeRate.l1LaterBps),
                b: (c) => <strong>{c}</strong>,
              })}
            </span>
          </li>
          <li>
            <span className="ph-rate">{pct(activeRate.l2Year1Bps)}</span>
            <span>
              {t.rich(
                activeRate.l2Base === 'subscription_revenue' ? 'rateL2Revenue' : 'rateL2Commission',
                {
                  first: pct(activeRate.l2Year1Bps),
                  later: pct(activeRate.l2LaterBps),
                  b: (c) => <strong>{c}</strong>,
                },
              )}
            </span>
          </li>
        </ul>
        <p className="small muted" style={{ marginBlockEnd: 0 }}>
          {t('rateNote')}
        </p>
      </Card>
    </>
  );
}
