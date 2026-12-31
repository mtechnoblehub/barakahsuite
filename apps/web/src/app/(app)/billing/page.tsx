'use client';
import {
  Alert,
  Badge,
  Button,
  buttonClass,
  Card,
  formatNaira,
  Modal,
  PageHead,
  Skeleton,
  StatusBadge,
  useToast,
} from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useState } from 'react';
import { FreeTierQuotaCard } from '@/components/free-tier-quota-card';
import { api } from '@/lib/api';
import { showDate } from '@/lib/invoice-form';
import { type Direction, directionFor, directionLabel, planPoints } from '@/lib/plans';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';
import type { Plan, Subscription } from '@/lib/types';
import { useSubmit } from '@/lib/use-submit';

export default function BillingPage() {
  const { can, state } = useSession();
  const toast = useToast();
  const qc = useQueryClient();
  const plans = useApi<{ plans: Plan[] }>('/billing/plans');
  const sub = useApi<Subscription>('/billing/subscription');
  const [period, setPeriod] = useState<'monthly' | 'yearly'>('monthly');
  const [downgradePlan, setDowngradePlan] = useState<Plan | null>(null);
  const [downgradeImpact, setDowngradeImpact] = useState<{
    lostModules: string[];
    currentUsers: number;
    newUserLimit: number | null;
    usersOverLimit: number;
    usageWarnings: string[];
  } | null>(null);
  const [loadingImpact, setLoadingImpact] = useState(false);
  const act = useSubmit();

  async function openDowngradePreview(p: Plan) {
    setDowngradePlan(p);
    setDowngradeImpact(null);
    setLoadingImpact(true);
    try {
      const res = await api<{
        lostModules: string[];
        currentUsers: number;
        newUserLimit: number | null;
        usersOverLimit: number;
        usageWarnings: string[];
      }>(`/billing/plan-change-impact?planKey=${encodeURIComponent(p.key)}`);
      setDowngradeImpact(res);
    } catch (e) {
      toast((e as Error).message || 'Could not check downgrade impact', 'danger');
    } finally {
      setLoadingImpact(false);
    }
  }
  if (state.status !== 'ready') return null;
  if (!can('billing:subscription:read'))
    return (
      <Alert tone="warning">
        You do not have permission to see plan and billing. Ask the owner.
      </Alert>
    );
  if (sub.isPending || plans.isPending) return <Skeleton lines={6} />;
  if (sub.isError) return <Alert tone="danger">{sub.error.message}</Alert>;
  if (plans.isError) return <Alert tone="danger">{plans.error.message}</Alert>;
  const s = sub.data;
  const paying = s.status === 'active' && s.currentPeriodEnd !== null;
  const current = plans.data.plans.find((p) => p.key === s.plan.key);
  const canBuy = can('billing:subscription:create');
  const canEdit = can('billing:subscription:edit');
  const usagePct = s.usage.userLimit
    ? Math.min(100, Math.round((s.usage.users / s.usage.userLimit) * 100))
    : 0;

  const after = async (msg: string) => {
    await qc.invalidateQueries();
    toast(msg);
  };

  return (
    <>
      <PageHead
        title="Plan and billing"
        sub="Your subscription, limits and invoices."
        actions={
          <Link className={buttonClass('ghost')} href="/billing/history">
            Billing history
          </Link>
        }
      />
      <Card>
        <div className="card-head">
          <h2>Current subscription</h2>
          <StatusBadge status={s.status} />
        </div>
        <div className="cols-2">
          <dl className="kv">
            <>
              <dt>Plan</dt>
              <dd>{s.plan.name}</dd>
            </>
            {s.status === 'trialing' && (
              <>
                <dt>Trial ends</dt>
                <dd>
                  {showDate(s.trialEndsAt)} ({s.daysLeft} day{s.daysLeft === 1 ? '' : 's'})
                </dd>
              </>
            )}
            {paying && (
              <>
                <dt>Billing</dt>
                <dd>
                  {s.billingPeriod === 'yearly' ? 'Yearly' : 'Monthly'}, renews{' '}
                  {showDate(s.currentPeriodEnd)}
                </dd>
              </>
            )}
            {s.status === 'past_due' && (
              <>
                <dt>Payment overdue</dt>
                <dd>Read-only until {showDate(s.graceEndsAt)}, then access is paused</dd>
              </>
            )}
            {s.status === 'expired' && (
              <>
                <dt>Status</dt>
                <dd>
                  {s.paused
                    ? 'Access is paused. Renew this plan, or choose another below (Free Bookkeeping costs nothing); nothing has been deleted.'
                    : 'Read-only. Choose a plan to carry on; nothing has been deleted.'}
                </dd>
              </>
            )}
            {s.status === 'trialing' && (
              <>
                <dt>After the trial</dt>
                <dd>Read-only for 7 days, then access is paused</dd>
              </>
            )}
          </dl>
          <div>
            <div className="small" style={{ display: 'flex', justifyContent: 'space-between' }}>
              <span>Users</span>
              <span>
                {s.usage.users} of {s.usage.userLimit ?? 'unlimited'}
              </span>
            </div>
            {s.usage.userLimit !== null && (
              <div className="progress">
                <i style={{ inlineSize: `${usagePct}%` }} />
              </div>
            )}
          </div>
        </div>
        {s.pendingChange && (
          <Alert tone="info">
            Your plan changes to <strong>{s.pendingChange.planName}</strong> (
            {s.pendingChange.billingPeriod}) on {showDate(s.pendingChange.effectiveAt)}.
          </Alert>
        )}
        {s.cancelAtPeriodEnd && (
          <Alert tone="warning">
            This subscription will end on {showDate(s.currentPeriodEnd)}.{' '}
            {canEdit && (
              <Button
                small
                variant="secondary"
                loading={act.pending}
                onClick={() =>
                  void act.run(async () => {
                    await api('/billing/resume', { method: 'POST', body: {} });
                    await after('Cancellation withdrawn');
                  })
                }
              >
                Keep my subscription
              </Button>
            )}
          </Alert>
        )}
        {paying && !s.cancelAtPeriodEnd && canEdit && (
          <p className="small">
            <Button
              small
              variant="ghost"
              loading={act.pending}
              onClick={() =>
                void act.run(async () => {
                  await api('/billing/cancel', { method: 'POST', body: {} });
                  await after('Your subscription will end at the end of the paid period');
                })
              }
            >
              Cancel at the end of the period
            </Button>
          </p>
        )}
      </Card>

      {s.usage.freeTierQuota && (
        <FreeTierQuotaCard
          quota={s.usage.freeTierQuota}
          canEdit={canEdit}
          onChanged={async () => {
            await qc.invalidateQueries();
          }}
        />
      )}

      <div className="card-head" style={{ marginBlockEnd: 0 }}>
        <h2>Choose your plan</h2>
        <div className="segmented" role="group" aria-label="Billing period">
          {(['monthly', 'yearly'] as const).map((p) => (
            <button key={p} type="button" aria-pressed={period === p} onClick={() => setPeriod(p)}>
              {p === 'monthly' ? 'Monthly' : 'Yearly'}
            </button>
          ))}
        </div>
      </div>
      <div className="plans">
        {plans.data.plans.map((p) => {
          const dir: Direction = directionFor(
            {
              key: s.plan.key,
              period: s.billingPeriod,
              paying,
              monthlyPrice: BigInt(current?.monthlyPrice ?? '0'),
            },
            p,
            period,
          );
          const price = period === 'monthly' ? p.monthlyPrice : p.yearlyPrice;
          return (
            <div
              key={p.key}
              className={`card plan${p.key === 'growth-standard' ? ' featured' : ''}${dir === 'current' ? ' current' : ''}`}
            >
              <h3>{p.name}</h3>
              {p.key === 'growth-standard' && <Badge tone="success">Most popular</Badge>}
              {dir === 'current' && <Badge tone="warning">Your plan</Badge>}
              <div className="price">
                {BigInt(price) === 0n ? (
                  <>
                    Free <small> / bookkeeping</small>
                  </>
                ) : (
                  <>
                    {formatNaira(price, { symbol: true }).replace(/\.00$/, '')}
                    <small> / {period === 'monthly' ? 'month' : 'year'}</small>
                  </>
                )}
              </div>
              {period === 'yearly' && BigInt(p.yearlySavings) > 0n && (
                <p className="muted small" style={{ margin: 0 }}>
                  Saves {formatNaira(p.yearlySavings).replace(/\.00$/, '')} a year
                </p>
              )}
              <ul>
                {planPoints(p).map((x) => (
                  <li key={x}>{x}</li>
                ))}
              </ul>
              {dir === 'current' ? (
                <button className="btn btn-secondary" disabled>
                  Current plan
                </button>
              ) : canBuy ? (
                dir === 'downgrade' ? (
                  <Button variant="secondary" onClick={() => void openDowngradePreview(p)}>
                    {directionLabel[dir]}
                  </Button>
                ) : (
                  <Link
                    className={buttonClass('primary')}
                    href={`/billing/checkout?plan=${p.key}&period=${period}`}
                  >
                    {directionLabel[dir]}
                  </Link>
                )
              ) : null}
            </div>
          );
        })}
      </div>
      <p className="muted small">
        Yearly billing charges the plan’s yearly price exactly. Upgrades charge the difference for
        all the time you have already paid for; downgrades apply at renewal. Prices are shown in
        naira.
      </p>

      <Modal
        open={Boolean(downgradePlan)}
        onClose={() => setDowngradePlan(null)}
        title={downgradePlan ? `Review downgrade to ${downgradePlan.name}` : 'Review downgrade'}
      >
        <div className="stack-md">
          {loadingImpact ? (
            <Skeleton lines={4} />
          ) : (
            <>
              <Alert tone="info">
                Your existing records are <strong>always kept safe</strong> and will become
                accessible again if you upgrade later.
              </Alert>

              {downgradeImpact && downgradeImpact.lostModules.length > 0 && (
                <div>
                  <div style={{ fontWeight: 600, fontSize: 13, marginBottom: 6 }}>
                    Modules that will become unavailable on {downgradePlan?.name}:
                  </div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                    {downgradeImpact.lostModules.map((m) => (
                      <Badge key={m} tone="warning">
                        {m}
                      </Badge>
                    ))}
                  </div>
                </div>
              )}

              {downgradeImpact && downgradeImpact.usersOverLimit > 0 && (
                <Alert tone="danger">
                  <strong>Too many users for this plan:</strong> you currently have{' '}
                  <strong>{downgradeImpact.currentUsers}</strong> active/invited users, but{' '}
                  <strong>{downgradePlan?.name}</strong> allows{' '}
                  <strong>{downgradeImpact.newUserLimit}</strong>. Choose which users retain access
                  (keeping your owner account) before downgrading.{' '}
                  <Link href="/settings/users" style={{ fontWeight: 700 }}>
                    Manage users →
                  </Link>
                </Alert>
              )}

              {downgradeImpact && downgradeImpact.usageWarnings.length > 0 && (
                <Alert tone="warning">
                  <strong>Current usage exceeds Free Bookkeeping limits:</strong>
                  <ul style={{ margin: '6px 0 0', paddingInlineStart: 18 }}>
                    {downgradeImpact.usageWarnings.map((w, idx) => (
                      <li key={idx}>{w}</li>
                    ))}
                  </ul>
                </Alert>
              )}

              <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
                <Button variant="ghost" onClick={() => setDowngradePlan(null)}>
                  Keep current plan
                </Button>
                {downgradeImpact && downgradeImpact.usersOverLimit > 0 ? (
                  <Link className={buttonClass('primary')} href="/settings/users">
                    Choose users to keep →
                  </Link>
                ) : (
                  <Link
                    className={buttonClass('secondary')}
                    href={`/billing/checkout?plan=${downgradePlan?.key ?? ''}&period=${period}`}
                  >
                    Continue to downgrade →
                  </Link>
                )}
              </div>
            </>
          )}
        </div>
      </Modal>
    </>
  );
}
