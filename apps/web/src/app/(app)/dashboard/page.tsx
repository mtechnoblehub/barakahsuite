'use client';
import {
  Alert,
  buttonClass,
  Card,
  EmptyState,
  Icon,
  Money,
  Skeleton,
  StatusBadge,
  formatNaira,
  localizeDigits,
} from '@barakah/ui';
import { useTranslations } from 'next-intl';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { type AttentionItem, AttentionList } from '@/components/dashboard/attention';
import { BroadcastBanners } from '@/components/dashboard/broadcast-banners';
import { CashFlowChart, type CashFlowPoint } from '@/components/dashboard/cash-flow-chart';
import { DashboardHero } from '@/components/dashboard/dashboard-hero';
import { KpiCard } from '@/components/dashboard/kpi-card';
import { isPeriodKey, type PeriodKey, PERIODS, periodRange } from '@/components/dashboard/periods';
import { ExpiryAlert } from '@/components/expiry-alert';
import { SetupChecklist } from '@/components/setup-checklist';
import { PushPrompt } from '@/components/push-card';
import { useApi } from '@/lib/queries';
import { lagosToday, showDate } from '@/lib/invoice-form';
import { useSession } from '@/lib/session';
import type { Ageing, InvoiceRow } from '@/lib/types';
import { FoundationDashboard } from '@/components/foundation/dashboard';

const greeting = (): 'morning' | 'afternoon' | 'evening' => {
  const h = Number(
    new Intl.DateTimeFormat('en-GB', {
      hour: 'numeric',
      hour12: false,
      timeZone: 'Africa/Lagos',
    }).format(new Date()),
  );
  return h < 12 ? 'morning' : h < 17 ? 'afternoon' : 'evening';
};

const BUCKETS = [
  { key: 'current', cls: 'b0' },
  { key: 'd1_30', cls: 'b1' },
  { key: 'd31_60', cls: 'b2' },
  { key: 'd61_90', cls: 'b3' },
  { key: 'over_90', cls: 'b4' },
] as const;

/** Who owes the business and how late, with what it owes its suppliers underneath. */
function MoneyOwedCard({
  totals,
  payables,
}: {
  totals: Ageing['totals'] | null;
  payables: string | null;
}) {
  const t = useTranslations('dashboard.ageing');
  const parts = totals ? BUCKETS.map((b) => ({ ...b, kobo: BigInt(totals[b.key]) })) : [];
  const sum = parts.reduce((a, b) => a + (b.kobo > 0n ? b.kobo : 0n), 0n);
  const late = parts.slice(1).reduce((a, b) => a + b.kobo, 0n);
  if (sum === 0n && !payables) return null;
  return (
    <Card className="ageing">
      <div className="card-head">
        <h2>{t('title')}</h2>
        <Link className="link small" href="/accounting/reports?r=receivables-ageing">
          {t('fullReport')}
        </Link>
      </div>
      {sum > 0n ? (
        <>
          <div className="ageing-total">
            <Money kobo={sum.toString()} />
            {late > 0n && (
              <span className="ageing-late">
                {t('lateShort', { amount: formatNaira(late.toString()) })}
              </span>
            )}
          </div>
          <div className="ageing-bar" role="img" aria-label={t('byAge')}>
            {parts
              .filter((b) => b.kobo > 0n)
              .map((b) => (
                <span
                  key={b.key}
                  className={b.cls}
                  style={{ flexGrow: Number((b.kobo * 1000n) / sum) || 1 }}
                />
              ))}
          </div>
          <ul className="ageing-legend">
            {parts
              .filter((b) => b.kobo > 0n)
              .map((b) => (
                <li key={b.key}>
                  <span className={`dot ${b.cls}`} aria-hidden="true" />
                  <span className="muted">{t(b.key)}</span>
                  <strong className="money">{formatNaira(b.kobo.toString())}</strong>
                </li>
              ))}
          </ul>
        </>
      ) : (
        <p className="muted small">{t('nothingOwed')}</p>
      )}
      {payables && BigInt(payables) !== 0n && (
        <Link className="ageing-payables" href="/accounting/reports?r=payables-ageing">
          <span>{t('youOwe')}</span>
          <strong>
            <Money kobo={payables} />
          </strong>
          <Icon name="chevron-right" size="sm" />
        </Link>
      )}
    </Card>
  );
}

const TRIAL_DAYS = 14;

function TrialBanner({ daysLeft, canChoose }: { daysLeft: number; canChoose: boolean }) {
  const t = useTranslations('dashboard.trial');
  const used = Math.min(100, Math.max(0, ((TRIAL_DAYS - daysLeft) / TRIAL_DAYS) * 100));
  const ending = daysLeft <= 3;
  return (
    <section className={`trial${ending ? ' ending' : ''}`} aria-label={t('label')}>
      <span className="trial-icon" aria-hidden="true">
        <Icon name={ending ? 'clock' : 'sparkles'} />
      </span>
      <div className="trial-body">
        <p className="trial-title">{t('title', { count: daysLeft })}</p>
        <p className="trial-sub">{t('sub')}</p>
        <div
          className="trial-meter"
          role="progressbar"
          aria-label={t('used')}
          aria-valuemin={0}
          aria-valuemax={TRIAL_DAYS}
          aria-valuenow={TRIAL_DAYS - daysLeft}
        >
          <span style={{ inlineSize: `${used}%` }} />
        </div>
      </div>
      {canChoose && (
        <Link className={buttonClass(ending ? 'primary' : 'secondary')} href="/billing">
          {t('choose')}
        </Link>
      )}
    </section>
  );
}

interface DashboardSummary {
  period: { from: string; to: string; previousFrom: string; previousTo: string };
  previous: {
    receivables: string | null;
    payables: string | null;
    netProfit: string | null;
    sales: string | null;
    cash: string | null;
  };
  cashFlow: { granularity: 'day' | 'week' | 'month'; points: CashFlowPoint[] } | null;
  receivables: { totals: Ageing['totals'] } | null;
  payables: { totals: Ageing['totals'] } | null;
  profit: { netProfit: string; sales: string } | null;
  cash: { total: string } | null;
  overdueCount: number | null;
  recentInvoices: InvoiceRow[] | null;
  crmSummary: { overdueActivities: number; openLeads: number } | null;
  lowStockCount: number | null;
  pendingLeaveCount: number | null;
  maintenanceDueCount: number | null;
  overBudgetProjectsCount: number | null;
  topSellers: {
    from: string;
    to: string;
    people: Array<{
      rank: number;
      salesPersonId: string;
      name: string;
      invoices: number;
      sales: string;
      collected: string;
      share: number;
    }>;
    unassignedSales: string;
  } | null;
}

export default function DashboardPage() {
  const { state, hasModule } = useSession();
  const router = useRouter();
  const isVendorOnly = state.status === 'ready' && Boolean(state.access?.vendorOnly);
  useEffect(() => {
    if (isVendorOnly) router.replace('/vendor');
  }, [isVendorOnly, router]);
  if (isVendorOnly) return null;
  // NGOs, foundations and Islamic charities on the Zakah & Waqf plan get their own dashboard
  return hasModule('foundation') ? <CharityDashboard /> : <BusinessDashboard />;
}

function CharityDashboard() {
  const { state, can } = useSession();
  const t = useTranslations('dashboard');
  if (state.status !== 'ready') return null;
  const sub = state.access?.subscription;
  return (
    <FoundationDashboard
      name={state.me.name.split(' ')[0] ?? ''}
      org={state.access?.company.name ?? t('yourOrganisation')}
      banner={
        <>
          <BroadcastBanners />
          {can('billing:subscription:read') &&
            sub?.status === 'trialing' &&
            sub.daysLeft !== null && (
              <TrialBanner daysLeft={sub.daysLeft} canChoose={can('billing:subscription:create')} />
            )}
        </>
      }
    />
  );
}

const PERIOD_KEY = 'dashboard-period';

function PeriodPicker({ value, onChange }: { value: PeriodKey; onChange: (p: PeriodKey) => void }) {
  const t = useTranslations('dashboard.period');
  return (
    <label className="period-picker">
      <Icon name="calendar" size="sm" />
      <span className="visually-hidden">{t('label')}</span>
      <select value={value} onChange={(e) => onChange(e.target.value as PeriodKey)}>
        {PERIODS.map((p) => (
          <option key={p} value={p}>
            {t(p)}
          </option>
        ))}
      </select>
      <Icon name="chevron-down" size="sm" />
    </label>
  );
}

function BusinessDashboard() {
  const { state, can, hasModule } = useSession();
  const t = useTranslations('dashboard');
  const today = lagosToday();
  const [period, setPeriod] = useState<PeriodKey>('month');
  useEffect(() => {
    try {
      const saved = window.localStorage.getItem(PERIOD_KEY);
      if (isPeriodKey(saved)) setPeriod(saved);
    } catch {
      // storage can be blocked; the dashboard opens on this month
    }
  }, []);
  const choosePeriod = (p: PeriodKey) => {
    setPeriod(p);
    try {
      window.localStorage.setItem(PERIOD_KEY, p);
    } catch {
      // see above
    }
  };
  const range = periodRange(period, today);

  const reports = can('reports:report:read') && can('accounting:invoice:read');
  const banks = can('accounting:bank_reconciliation:read');
  const invoices = can('accounting:invoice:read');
  const crm = hasModule('crm') && can('crm:lead:read');
  const invMod = hasModule('inventory') && can('inventory:item:read');
  const hrMod = hasModule('hr') && can('hr:leave:read');
  const faMod = hasModule('assets') && can('assets:asset:read');
  const prjMod = hasModule('projects') && can('projects:project:read');
  const summary = useApi<DashboardSummary>('/dashboard/summary', range, { keepPrevious: true });
  const d = summary.data;
  const loading = summary.isPending;
  if (state.status !== 'ready') return null;
  const name = state.me.name.split(' ')[0];
  const sub = state.access?.subscription;
  // undefined while loading (a placeholder shows), null when this person may not see it
  const v = <T,>(x: T | null | undefined): T | null | undefined => (d ? (x ?? null) : undefined);
  const periodText = t('period.range', { from: showDate(range.from), to: showDate(range.to) });
  const vs = t(`period.vs.${period}`);

  const lateKobo = d?.receivables
    ? BigInt(d.receivables.totals.net) - BigInt(d.receivables.totals.current)
    : 0n;
  const attention: AttentionItem[] = [];
  if (invoices && d?.overdueCount)
    attention.push({
      key: 'overdue',
      icon: 'triangle-alert',
      level: 'critical',
      title: t('attention.overdue', { count: d.overdueCount }),
      detail:
        lateKobo > 0n
          ? t('attention.overdueDetail', { amount: formatNaira(lateKobo.toString()) })
          : undefined,
      href: '/accounting/invoices?status=overdue',
      action: t('attention.chase'),
    });
  if (crm && d?.crmSummary?.overdueActivities)
    attention.push({
      key: 'crm',
      icon: 'clock',
      level: 'warning',
      title: t('attention.crm', { count: d.crmSummary.overdueActivities }),
      href: '/crm/activities',
      action: t('attention.open'),
    });
  if (invMod && d?.lowStockCount)
    attention.push({
      key: 'stock',
      icon: 'package',
      level: 'warning',
      title: t('attention.lowStock', { count: d.lowStockCount }),
      detail: t('stats.lowStockHint'),
      href: '/inventory',
      action: t('attention.reorder'),
    });
  if (hrMod && d?.pendingLeaveCount)
    attention.push({
      key: 'leave',
      icon: 'calendar',
      level: 'warning',
      title: t('attention.leave', { count: d.pendingLeaveCount }),
      href: '/hr/leave',
      action: t('attention.review'),
    });
  if (faMod && d?.maintenanceDueCount)
    attention.push({
      key: 'maintenance',
      icon: 'wrench',
      level: 'warning',
      title: t('attention.maintenance', { count: d.maintenanceDueCount }),
      detail: t('stats.maintenanceHint'),
      href: '/assets',
      action: t('attention.schedule'),
    });
  if (prjMod && d?.overBudgetProjectsCount)
    attention.push({
      key: 'projects',
      icon: 'folder-kanban',
      level: 'critical',
      title: t('attention.overBudget', { count: d.overBudgetProjectsCount }),
      href: '/projects',
      action: t('attention.review'),
    });
  const showAttention = invoices || crm || invMod || hrMod || faMod || prjMod;
  const profitValue = v(d?.profit?.netProfit);

  return (
    <>
      <DashboardHero
        title={t('welcome', { name: name ?? '' })}
        sub={t('standing', {
          greeting: t(greeting()),
          company: state.access?.company.name ?? t('yourBusiness'),
          date: showDate(today),
        })}
        cash={banks ? v(d?.cash?.total) : null}
        previousCash={d?.previous.cash}
        compareLabel={vs}
        cashHref="/banking/accounts"
        loading={loading}
        controls={
          <>
            <PeriodPicker value={period} onChange={choosePeriod} />
            {can('accounting:invoice:create') && (
              <Link className={buttonClass('primary')} href="/accounting/invoices/new">
                <Icon name="plus" size="sm" />
                {t('newInvoice')}
              </Link>
            )}
          </>
        }
      >
        <QuickActions can={can} hasModule={hasModule} />
      </DashboardHero>
      <BroadcastBanners />
      {can('billing:subscription:read') && sub?.status === 'trialing' && sub.daysLeft !== null && (
        <TrialBanner daysLeft={sub.daysLeft} canChoose={can('billing:subscription:create')} />
      )}
      <ExpiryAlert from="/dashboard" />
      <PushPrompt />
      <SetupChecklist />
      {summary.isError && (
        <Alert tone="danger">
          <span className="dash-error">
            {t('loadError')}
            <button type="button" className="dash-link-btn" onClick={() => void summary.refetch()}>
              {t('retry')}
            </button>
          </span>
        </Alert>
      )}

      {reports && (
        <section
          className={`kpis${summary.isFetching && !loading ? ' is-refreshing' : ''}`}
          aria-label={t('kpi.label')}
        >
          {reports && (
            <KpiCard
              href="/accounting/reports"
              label={t('kpi.sales')}
              icon="trending-up"
              tone="blue"
              value={v(d?.profit?.sales)}
              previous={d?.previous.sales}
              goodWhen="up"
              compareLabel={vs}
              hint={periodText}
              loading={loading}
            />
          )}
          {reports && (
            <KpiCard
              href="/accounting/reports"
              label={profitValue && BigInt(profitValue) < 0n ? t('kpi.loss') : t('kpi.profit')}
              icon="pie-chart"
              tone="gold"
              value={profitValue}
              previous={d?.previous.netProfit}
              goodWhen="up"
              compareLabel={vs}
              hint={periodText}
              loading={loading}
            />
          )}
          {reports && (
            <KpiCard
              href="/accounting/reports?r=receivables-ageing"
              label={t('stats.receivables')}
              icon="hand-coins"
              tone="slate"
              value={v(d?.receivables?.totals.net)}
              previous={d?.previous.receivables}
              goodWhen="neither"
              compareLabel={vs}
              hint={t('stats.receivablesHint')}
              loading={loading}
            />
          )}
        </section>
      )}

      <div className="dash-grid">
        <div className="dash-main">
          {banks && (
            <Card className="dash-chart">
              <div className="card-head">
                <div>
                  <h2>{t('cashFlow.title')}</h2>
                  <p className="muted small">{periodText}</p>
                </div>
                <Link className="link small" href="/banking/accounts">
                  {t('cashFlow.accounts')}
                </Link>
              </div>
              {d?.cashFlow ? (
                <CashFlowChart points={d.cashFlow.points} granularity={d.cashFlow.granularity} />
              ) : (
                <div className="chart-skeleton" aria-busy="true" />
              )}
            </Card>
          )}
          {invoices && (
            <RecentInvoices summary={summary} canCreate={can('accounting:invoice:create')} />
          )}
        </div>
        <aside className="dash-side" aria-label={t('side')}>
          {showAttention && <AttentionList items={attention} loading={loading} />}
          {reports && d && (
            <MoneyOwedCard
              totals={d.receivables?.totals ?? null}
              payables={d.payables?.totals.net ?? null}
            />
          )}
          {reports && d?.topSellers && d.topSellers.people.length > 0 && (
            <TopSellers t={d.topSellers} periodText={periodText} />
          )}
        </aside>
      </div>
    </>
  );
}

function RecentInvoices({
  summary,
  canCreate,
}: {
  summary: ReturnType<typeof useApi<DashboardSummary>>;
  canCreate: boolean;
}) {
  const t = useTranslations('dashboard');
  const rows = summary.data?.recentInvoices ?? [];
  return (
    <Card>
      <div className="card-head">
        <h2>{t('recent.title')}</h2>
        <Link className="link small" href="/accounting/invoices">
          {t('recent.viewAll')}
        </Link>
      </div>
      {summary.isPending ? (
        <Skeleton />
      ) : summary.isError ? (
        <p className="muted small">{t('loadError')}</p>
      ) : rows.length === 0 ? (
        <EmptyState
          title={t('recent.none')}
          action={
            canCreate ? (
              <Link className={buttonClass('primary')} href="/accounting/invoices/new">
                {t('recent.first')}
              </Link>
            ) : undefined
          }
        >
          {t('recent.noneText')}
        </EmptyState>
      ) : (
        <>
          <div
            className="table-wrap recent-table"
            tabIndex={0}
            role="region"
            aria-label={t('recent.title')}
          >
            <table className="table">
              <caption className="visually-hidden">{t('recent.title')}</caption>
              <thead>
                <tr>
                  <th>{t('recent.number')}</th>
                  <th>{t('recent.customer')}</th>
                  <th>{t('recent.due')}</th>
                  <th>{t('recent.status')}</th>
                  <th className="num-col">{t('recent.amount')}</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((i) => (
                  <tr key={i.id}>
                    <td>
                      <Link className="link" href={`/accounting/invoices/${i.id}`}>
                        {i.number ?? t('recent.draft')}
                      </Link>
                    </td>
                    <td>
                      <Link className="link" href={`/accounting/customers/${i.contact.id}`}>
                        {i.contact.name}
                      </Link>
                    </td>
                    <td className={i.status === 'overdue' ? 'due-late' : undefined}>
                      {showDate(i.dueDate)}
                    </td>
                    <td>
                      <StatusBadge status={i.status === 'submitted' ? 'approved' : i.status} />
                    </td>
                    <td className="num-col">
                      <Money kobo={i.total} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {/* on a phone: one compact row per invoice instead of a card per field */}
          <ul className="recent-list">
            {rows.map((i) => (
              <li key={i.id}>
                <Link href={`/accounting/invoices/${i.id}`}>
                  <span className="recent-line">
                    <strong>{i.contact.name}</strong>
                    <span className="money">
                      <Money kobo={i.total} />
                    </span>
                  </span>
                  <span className="recent-line recent-sub">
                    <span>
                      {i.number ?? t('recent.draft')} ·{' '}
                      <span className={i.status === 'overdue' ? 'due-late' : undefined}>
                        {t('recent.dueOn', { date: showDate(i.dueDate) })}
                      </span>
                    </span>
                    <StatusBadge status={i.status === 'submitted' ? 'approved' : i.status} />
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        </>
      )}
    </Card>
  );
}

function QuickActions({
  can,
  hasModule,
}: {
  can: (p: string) => boolean;
  hasModule: (m: string) => boolean;
}) {
  const t = useTranslations('dashboard.quick');
  const items = [
    hasModule('accounting') &&
      can('accounting:quick_sale:create') && {
        href: '/accounting/quick-sale',
        label: t('quickSale'),
        icon: 'shopping-cart',
      },
    hasModule('accounting') &&
      can('accounting:payment:create') && {
        href: '/accounting/receipts/new',
        label: t('receipt'),
        icon: 'hand-coins',
      },
    hasModule('accounting') &&
      can('accounting:expense:create') && {
        href: '/accounting/expenses/new',
        label: t('expense'),
        icon: 'receipt',
      },
    hasModule('accounting') &&
      can('accounting:bill:create') && {
        href: '/accounting/bills/new',
        label: t('bill'),
        icon: 'file-text',
      },
    hasModule('inventory') &&
      can('inventory:stock_entry:create') && {
        href: '/inventory/entries/new',
        label: t('stock'),
        icon: 'package',
      },
    hasModule('payroll') &&
      can('payroll:run:read') && {
        href: '/payroll',
        label: t('payroll'),
        icon: 'wallet',
      },
  ].filter(Boolean) as Array<{ href: string; label: string; icon: string }>;

  if (items.length === 0) return null;
  return (
    <nav className="quick-actions" aria-label={t('label')}>
      {items.map((it) => (
        <Link key={it.href} href={it.href} className="quick-action">
          <Icon name={it.icon} size="sm" />
          <span>{it.label}</span>
        </Link>
      ))}
    </nav>
  );
}

function TopSellers({
  t: top,
  periodText,
}: {
  t: NonNullable<DashboardSummary['topSellers']>;
  periodText: string;
}) {
  const t = useTranslations('dashboard.sellers');
  const tf = useTranslations('dashboard.ageing');
  const lead = top.people[0];
  return (
    <Card>
      <div className="card-head">
        <div>
          <h2>{t('title')}</h2>
          <p className="muted small">{periodText}</p>
        </div>
        <Link className="link small" href="/accounting/reports?r=sales-by-person">
          {tf('fullReport')}
        </Link>
      </div>
      {top.people.length === 0 ? (
        <p className="muted">{t('none')}</p>
      ) : (
        <ol className="leaderboard">
          {top.people.map((p) => (
            <li key={p.salesPersonId} className={p.rank === 1 ? 'leader' : undefined}>
              <span className="leader-rank" aria-label={t('rank', { rank: p.rank })}>
                {p.rank === 1 ? <Icon name="trending-up" size="sm" /> : p.rank}
              </span>
              <span className="leader-name">
                <strong>{p.name}</strong>
                <span className="muted small">
                  {t('invoices', { count: p.invoices, amount: formatNaira(p.collected) })}
                </span>
              </span>
              <span className="bar" aria-hidden="true">
                <span
                  style={{
                    inlineSize: `${lead && BigInt(lead.sales) > 0n ? Number((BigInt(p.sales) * 100n) / BigInt(lead.sales)) : 0}%`,
                  }}
                />
              </span>
              <span className="leader-amount">
                <Money kobo={p.sales} />
                <span className="muted small"> {localizeDigits(`${p.share}%`)}</span>
              </span>
            </li>
          ))}
        </ol>
      )}
      {BigInt(top.unassignedSales) > 0n && (
        <p className="muted small">
          {t('unassigned', { amount: formatNaira(top.unassignedSales) })}
        </p>
      )}
    </Card>
  );
}
