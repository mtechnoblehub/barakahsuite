'use client';

import {
  Alert,
  Badge,
  Button,
  Card,
  EmptyState,
  formatNaira,
  Modal,
  MoneyField,
  PageHead,
  parseNairaToKobo,
  RowActions,
  SelectField,
  Skeleton,
  StatusBadge,
  TextField,
  useToast,
} from '@barakah/ui';
import Link from 'next/link';
import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { CompanySelect } from '@/components/company-select';
import { SectionTabs } from '@/components/console';
import {
  FinancialAnalysisTab,
  type CustomKpiRow as FinCustomKpiRow,
} from '@/components/staff-performance/financial-analysis-tab';
import { act, ApiError, download, get } from '@/lib/api';

type Dept =
  | 'sales'
  | 'implementation'
  | 'customer_service'
  | 'finance'
  | 'compliance'
  | 'operations'
  | 'executive';

/** an average time in hours as people say it: under an hour in minutes ("12 min"), otherwise "3.5h" */
function showHours(h: number | string | null | undefined): string {
  if (h === null || h === undefined || h === '') return '—';
  const n = Number(h);
  if (!Number.isFinite(n)) return '—';
  return n < 1 ? `${Math.max(1, Math.round(n * 60))} min` : `${Number(n.toFixed(1))}h`;
}

/** A department for display. Older staff records can come back without one, so never assume a string. */
function deptLabel(d: Dept | null | undefined): string {
  return d ? d.replace(/_/g, ' ') : 'no department';
}

interface StaffOption {
  id: string;
  name: string;
  email: string;
  role: string;
  department: Dept;
  sales_code: string | null;
  commission_bps: number;
}

type PerformanceStatus = 'exceeding' | 'on_track' | 'underperforming' | 'no_target';
type BonusReviewPeriod = 'monthly' | 'quarterly' | 'biannual' | 'annual';
type CustomKpiMetricSource =
  | 'manual'
  | 'auto_investments'
  | 'auto_approved_funding'
  | 'auto_sales_revenue'
  | 'auto_implementations'
  | 'auto_demos'
  | 'auto_tickets_resolved';
type CustomKpiUnit = 'currency_kobo' | 'count' | 'percent' | 'hours';

const METRIC_SOURCE_LABELS: Record<CustomKpiMetricSource, string> = {
  manual: 'Manual entry',
  auto_investments: 'Auto: Barakah Suite User Investments (₦)',
  auto_approved_funding: 'Auto: Approved MSME Funding (₦)',
  auto_sales_revenue: 'Auto: Sales Revenue (₦)',
  auto_implementations: 'Auto: Implementations Completed',
  auto_demos: 'Auto: Demos Completed',
  auto_tickets_resolved: 'Auto: Support Tickets Resolved',
};

function formatKpiValue(raw: string, unit: CustomKpiUnit): string {
  if (unit === 'currency_kobo') return formatNaira(raw);
  const n = Number(raw || 0);
  if (unit === 'percent') return `${n}%`;
  if (unit === 'hours') return `${n}h`;
  return n.toLocaleString('en-NG');
}

const REVIEW_PERIOD_LABELS: Record<BonusReviewPeriod, string> = {
  monthly: 'Monthly',
  quarterly: 'Quarterly (3 months)',
  biannual: 'Every 6 months (Biannual)',
  annual: 'Annual (12 months)',
};

function PerformanceBadge({ status }: { status: PerformanceStatus }) {
  if (status === 'exceeding') return <Badge tone="success">Exceeding</Badge>;
  if (status === 'on_track') return <Badge tone="info">On track</Badge>;
  if (status === 'underperforming') return <Badge tone="danger">Underperforming</Badge>;
  return <Badge tone="neutral">No target</Badge>;
}

const APP_BASE = (process.env.NEXT_PUBLIC_APP_URL ?? 'https://app.barakahsuite.com').replace(
  /\/$/,
  '',
);

function generateSalesCode(name: string): string {
  const slug =
    name
      .toUpperCase()
      .replace(/[^A-Z0-9]+/g, '')
      .slice(0, 6) || 'STAFF';
  const rand = Math.random().toString(36).slice(2, 6).toUpperCase();
  return `SLS-${slug}-${rand}`;
}

interface SalesBonusPolicy {
  enabled: boolean;
  defaultRateBps: number;
  reviewPeriod: BonusReviewPeriod;
  minRevenueKobo: string;
  autoAccrueOnPayment: boolean;
  notes: string | null;
}

interface SalesRow {
  rank: number;
  staffId: string;
  name: string;
  email: string;
  salesCode: string | null;
  commissionBps: number;
  totalCustomers: number;
  freeTrialCustomers: number;
  payingCustomers: number;
  conversionRatePct: number;
  totalRevenueKobo: string;
  salesTargetKobo: string;
  targetAchievedPct: number;
  performanceStatus: PerformanceStatus;
  projectedBonusKobo: string;
  commissionEarnedKobo: string;
  commissionPaidKobo: string;
  commissionOutstandingKobo: string;
  crmLeadsTotal?: number;
  crmLeadsConverted?: number;
  crmPendingFollowUps?: number;
}

interface SalesHistoryRow {
  id: string;
  staff_id: string;
  staff_name: string;
  tenant_id: string;
  company_name: string;
  gross_amount_kobo: string;
  commission_bps: number;
  commission_amount_kobo: string;
  status: string;
  paid_reference: string | null;
  created_at: string;
}

interface ImplRow {
  staffId: string;
  name: string;
  email: string;
  customersAssigned: number;
  customersOnboarded: number;
  pendingImplementations: number;
  sessionsConducted: number;
  demosCompleted: number;
  demosTarget: number;
  avgCompletionDays: number | null;
  onboardingTarget: number;
  targetAchievedPct: number;
  performanceStatus: PerformanceStatus;
}

interface CsRow {
  staffId: string;
  name: string;
  email: string;
  customersAssigned: number;
  ticketsHandled: number;
  ticketsResolved: number;
  ticketsOutstanding: number;
  avgResponseHours: number | null;
  avgResolutionHours: number | null;
  avgSatisfaction: number | null;
  retentionRatePct: number;
  ticketsTarget: number;
  slaHoursTarget: number;
  targetAchievedPct: number;
  performanceStatus: PerformanceStatus;
}

interface CustomKpiRow {
  id: string;
  staffId: string | null;
  staffName: string | null;
  department: Dept;
  positionLabel: string;
  kpiName: string;
  metricSource: CustomKpiMetricSource;
  unit: CustomKpiUnit;
  periodType: BonusReviewPeriod;
  targetValue: string;
  actualValue: string;
  targetAchievedPct: number;
  performanceStatus: PerformanceStatus;
  notes: string | null;
  updatedAt: string;
}

interface FinancialAnalysisData {
  year: number;
  periodInvestmentsKobo: string;
  periodInvestmentsCount: number;
  ytdInvestmentsKobo: string;
  ytdInvestmentsCount: number;
  investmentsTargetKobo: string;
  investmentsAchievedPct: number;
  investmentsStatus: PerformanceStatus;
  periodApprovedFundingKobo: string;
  periodApprovedFundingCount: number;
  ytdApprovedFundingKobo: string;
  ytdApprovedFundingCount: number;
  fundingTargetKobo: string;
  fundingAchievedPct: number;
  fundingStatus: PerformanceStatus;
  team: Array<{
    staffId: string;
    name: string;
    email: string;
    investmentsApprovedCount: number;
    investmentsApprovedKobo: string;
    fundingApprovedCount: number;
    fundingApprovedKobo: string;
  }>;
}

interface AnalyticsResponse {
  period: { from: string; to: string; year: number; month: number };
  bonusPolicy: SalesBonusPolicy;
  staffList: StaffOption[];
  summary: {
    salesRevenueKobo: string;
    salesCustomersAcquired: number;
    salesCommissionEarnedKobo: string;
    implementationsCompleted: number;
    implementationsPending: number;
    demosCompleted: number;
    ticketsResolved: number;
    ticketsOutstanding: number;
    ytdInvestmentsKobo: string;
    ytdApprovedFundingKobo: string;
  };
  financialAnalysis: FinancialAnalysisData;
  customKpis: CustomKpiRow[];
  salesTeam: SalesRow[];
  salesHistory: SalesHistoryRow[];
  implementationTeam: ImplRow[];
  customerServiceTeam: CsRow[];
}

export default function StaffPerformancePage() {
  const toast = useToast();
  const [tab, setTab] = useState<'sales' | 'implementation' | 'support' | 'financial' | 'config'>(
    'sales',
  );
  const [data, setData] = useState<AnalyticsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Filters
  const now = new Date(Date.now() + 3_600_000); // the calendar in Lagos, read through the UTC fields
  const [fDept, setFDept] = useState('');
  const [fStaff, setFStaff] = useState('');
  const [fStatus, setFStatus] = useState<'' | PerformanceStatus>('');
  const [fFrom, setFFrom] = useState(
    `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}-01`,
  );
  const [fTo, setFTo] = useState(now.toISOString().slice(0, 10));

  // Bonus policy state
  const [polEnabled, setPolEnabled] = useState(true);
  const [polRatePct, setPolRatePct] = useState('5');
  const [polPeriod, setPolPeriod] = useState<BonusReviewPeriod>('biannual');
  const [polMinRevNaira, setPolMinRevNaira] = useState('0');
  const [polAutoAccrue, setPolAutoAccrue] = useState(true);
  const [polNotes, setPolNotes] = useState('');

  // Staff config modal
  const [cfgTarget, setCfgTarget] = useState<StaffOption | null>(null);
  const [cfgDept, setCfgDept] = useState<Dept>('sales');
  const [cfgCode, setCfgCode] = useState('');
  const [cfgBps, setCfgBps] = useState('500');

  // KPI target modal
  const [kpiTarget, setKpiTarget] = useState<StaffOption | null>(null);
  const [kSalesNaira, setKSalesNaira] = useState('1000000');
  const [kCustomers, setKCustomers] = useState('10');
  const [kOnboard, setKOnboard] = useState('10');
  const [kDemos, setKDemos] = useState('10');
  const [kTickets, setKTickets] = useState('50');
  const [kSla, setKSla] = useState('24');
  // the team the target is for; saving a target for this month moves the person into it
  const [kDept, setKDept] = useState<Dept>('operations');

  // Implementation log modal
  const [implOpen, setImplOpen] = useState(false);
  const [iTenantId, setITenantId] = useState('');
  const [iStaffId, setIStaffId] = useState('');
  const [iStatus, setIStatus] = useState<'pending' | 'in_progress' | 'completed' | 'on_hold'>(
    'in_progress',
  );
  const [iSessions, setISessions] = useState('1');
  const [iNotes, setINotes] = useState('');

  // Mark commission paid modal
  const [payTarget, setPayTarget] = useState<SalesHistoryRow | null>(null);
  const [payRef, setPayRef] = useState('');

  // Salesperson customer drill-down modal
  const [custModal, setCustModal] = useState<{
    staffId: string;
    staffName: string;
    salesCode: string | null;
    loading: boolean;
    error: string | null;
    customers: Array<{
      id: string;
      name: string;
      ownerEmail: string | null;
      ownerPhone: string | null;
      createdAt: string;
      planName: string | null;
      subscriptionStatus: string;
      totalPaidKobo: string;
      paymentCount: number;
      lastPaymentAt: string | null;
      isPaying: boolean;
    }>;
  } | null>(null);

  const openSalesCustomers = useCallback(
    async (staffId: string, staffName: string, salesCode: string | null) => {
      setCustModal({ staffId, staffName, salesCode, loading: true, error: null, customers: [] });
      try {
        const res = await get<{
          customers: Array<{
            id: string;
            name: string;
            ownerEmail: string | null;
            ownerPhone: string | null;
            createdAt: string;
            planName: string | null;
            subscriptionStatus: string;
            totalPaidKobo: string;
            paymentCount: number;
            lastPaymentAt: string | null;
            isPaying: boolean;
          }>;
        }>(`/admin/staff-performance/sales/${staffId}/customers`);
        setCustModal({
          staffId,
          staffName,
          salesCode,
          loading: false,
          error: null,
          customers: res.customers,
        });
      } catch (err) {
        setCustModal({
          staffId,
          staffName,
          salesCode,
          loading: false,
          error: (err as ApiError).message,
          customers: [],
        });
      }
    },
    [],
  );

  // Custom / Position KPI modal (create or edit)
  const [ckOpen, setCkOpen] = useState(false);
  const [ckEditId, setCkEditId] = useState<string | null>(null);
  const [ckStaffId, setCkStaffId] = useState('');
  const [ckDept, setCkDept] = useState<Dept>('finance');
  const [ckPosition, setCkPosition] = useState('Financial Analysis');
  const [ckName, setCkName] = useState('');
  const [ckSource, setCkSource] = useState<CustomKpiMetricSource>('manual');
  const [ckUnit, setCkUnit] = useState<CustomKpiUnit>('currency_kobo');
  const [ckPeriod, setCkPeriod] = useState<BonusReviewPeriod>('annual');
  const [ckTarget, setCkTarget] = useState('');
  const [ckActual, setCkActual] = useState('0');
  const [ckNotes, setCkNotes] = useState('');
  const [deleteKpiTarget, setDeleteKpiTarget] = useState<FinCustomKpiRow | null>(null);

  const buildQs = useCallback(() => {
    const qs = new URLSearchParams();
    if (fDept) qs.set('department', fDept);
    if (fStaff) qs.set('staffId', fStaff);
    if (fFrom) qs.set('from', fFrom);
    if (fTo) qs.set('to', fTo);
    return qs.toString() ? `?${qs.toString()}` : '';
  }, [fDept, fStaff, fFrom, fTo]);

  const load = useCallback(async () => {
    try {
      const res = await get<AnalyticsResponse>(`/admin/staff-performance${buildQs()}`);
      setData(res);
      if (res.bonusPolicy) {
        setPolEnabled(res.bonusPolicy.enabled);
        setPolRatePct(String(res.bonusPolicy.defaultRateBps / 100));
        setPolPeriod(res.bonusPolicy.reviewPeriod);
        setPolMinRevNaira(String(Number(BigInt(res.bonusPolicy.minRevenueKobo || '0')) / 100));
        setPolAutoAccrue(res.bonusPolicy.autoAccrueOnPayment);
        setPolNotes(res.bonusPolicy.notes ?? '');
      }
      if (!iStaffId && res.staffList[0]) setIStaffId(res.staffList[0].id);
      setError(null);
    } catch (e) {
      setError(
        e instanceof ApiError && e.status === 403
          ? 'Only Super Admins can view Staff Performance Analytics.'
          : (e as Error).message,
      );
    }
  }, [buildQs, iStaffId]);

  useEffect(() => {
    void load();
  }, [load]);

  async function onExport(kind: 'xlsx' | 'pdf') {
    try {
      await download(
        `/admin/staff-performance/export.${kind}${buildQs()}`,
        `staff-performance.${kind}`,
      );
      toast(`Exported ${kind.toUpperCase()} report`, 'success');
    } catch (err) {
      toast((err as Error).message, 'danger');
    }
  }

  async function onSaveConfig(e: FormEvent) {
    e.preventDefault();
    if (!cfgTarget) return;
    setBusy(true);
    try {
      await act('PATCH', `/admin/staff-performance/staff/${cfgTarget.id}`, {
        department: cfgDept,
        salesCode: cfgCode.trim() || null,
        commissionBps: Number(cfgBps || 0),
      });
      toast('Staff department & commission config saved', 'success');
      setCfgTarget(null);
      await load();
    } catch (err) {
      toast((err as Error).message, 'danger');
    } finally {
      setBusy(false);
    }
  }

  async function onSaveTarget(e: FormEvent) {
    e.preventDefault();
    if (!kpiTarget || !data) return;
    setBusy(true);
    try {
      const kobo = parseNairaToKobo(kSalesNaira || '0') ?? 0n;
      await act('POST', '/admin/staff-performance/targets', {
        staffId: kpiTarget.id,
        periodYear: data.period.year,
        periodMonth: data.period.month,
        department: kDept,
        salesTargetKobo: kobo.toString(),
        customersTarget: Number(kCustomers || 0),
        onboardingTarget: Number(kOnboard || 0),
        demosTarget: Number(kDemos || 0),
        ticketsTarget: Number(kTickets || 0),
        slaHoursTarget: Number(kSla || 24),
      });
      const moved = kpiTarget.department !== kDept;
      toast(
        moved
          ? `Target saved. ${kpiTarget.name} is now in the ${deptLabel(kDept)} team.`
          : 'Monthly KPI target saved',
        'success',
      );
      setKpiTarget(null);
      await load();
    } catch (err) {
      toast((err as Error).message, 'danger');
    } finally {
      setBusy(false);
    }
  }

  async function onSaveImpl(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      await act('POST', '/admin/staff-performance/implementations', {
        tenantId: iTenantId.trim(),
        staffId: iStaffId,
        status: iStatus,
        sessionsConducted: Number(iSessions || 0),
        notes: iNotes.trim() || undefined,
      });
      toast('Implementation progress recorded', 'success');
      setImplOpen(false);
      setITenantId('');
      setINotes('');
      await load();
    } catch (err) {
      toast((err as Error).message, 'danger');
    } finally {
      setBusy(false);
    }
  }

  async function onSavePolicy(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      const rateBps = Math.max(0, Math.min(5000, Math.round(Number(polRatePct || 0) * 100)));
      const minKobo = parseNairaToKobo(polMinRevNaira || '0') ?? 0n;
      await act('PUT', '/admin/staff-performance/policy', {
        enabled: polEnabled,
        defaultRateBps: rateBps,
        reviewPeriod: polPeriod,
        minRevenueKobo: minKobo.toString(),
        autoAccrueOnPayment: polAutoAccrue,
        notes: polNotes.trim() || null,
      });
      toast('Sales bonus & commission policy saved', 'success');
      await load();
    } catch (err) {
      toast((err as Error).message, 'danger');
    } finally {
      setBusy(false);
    }
  }

  function openNewCustomKpi() {
    setCkEditId(null);
    setCkStaffId('');
    setCkDept('finance');
    setCkPosition('Financial Analysis');
    setCkName('');
    setCkSource('manual');
    setCkUnit('currency_kobo');
    setCkPeriod('annual');
    setCkTarget('');
    setCkActual('0');
    setCkNotes('');
    setCkOpen(true);
  }

  function openEditCustomKpi(row: CustomKpiRow) {
    setCkEditId(row.id);
    setCkStaffId(row.staffId ?? '');
    setCkDept(row.department);
    setCkPosition(row.positionLabel);
    setCkName(row.kpiName);
    setCkSource(row.metricSource);
    setCkUnit(row.unit);
    setCkPeriod(row.periodType);
    setCkTarget(
      row.unit === 'currency_kobo'
        ? String(Number(BigInt(row.targetValue || '0')) / 100)
        : row.targetValue,
    );
    setCkActual(
      row.unit === 'currency_kobo'
        ? String(Number(BigInt(row.actualValue || '0')) / 100)
        : row.actualValue,
    );
    setCkNotes(row.notes ?? '');
    setCkOpen(true);
  }

  async function onSaveCustomKpi(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      const targetValue =
        ckUnit === 'currency_kobo'
          ? (parseNairaToKobo(ckTarget || '0') ?? 0n).toString()
          : String(Math.max(0, Math.round(Number(ckTarget || 0))));
      const actualValue =
        ckUnit === 'currency_kobo'
          ? (parseNairaToKobo(ckActual || '0') ?? 0n).toString()
          : String(Math.max(0, Math.round(Number(ckActual || 0))));
      const payload = {
        staffId: ckStaffId || null,
        department: ckDept,
        positionLabel: ckPosition.trim(),
        kpiName: ckName.trim(),
        metricSource: ckSource,
        unit: ckUnit,
        periodType: ckPeriod,
        targetValue,
        actualValue: ckSource === 'manual' ? actualValue : undefined,
        notes: ckNotes.trim() || null,
      };
      if (ckEditId) {
        await act('PATCH', `/admin/staff-performance/custom-kpis/${ckEditId}`, payload);
        toast('KPI updated', 'success');
      } else {
        await act('POST', '/admin/staff-performance/custom-kpis', payload);
        toast('New KPI created', 'success');
      }
      setCkOpen(false);
      await load();
    } catch (err) {
      toast((err as Error).message, 'danger');
    } finally {
      setBusy(false);
    }
  }

  async function onDeleteCustomKpi(row: FinCustomKpiRow) {
    setBusy(true);
    try {
      await act('DELETE', `/admin/staff-performance/custom-kpis/${row.id}`);
      toast(`Removed KPI "${row.kpiName}"`, 'success');
      setDeleteKpiTarget(null);
      await load();
    } catch (err) {
      toast((err as Error).message, 'danger');
    } finally {
      setBusy(false);
    }
  }

  async function onPayComm(e: FormEvent) {
    e.preventDefault();
    if (!payTarget) return;
    setBusy(true);
    try {
      await act('POST', `/admin/staff-performance/commissions/${payTarget.id}/pay`, {
        paidReference: payRef.trim(),
      });
      toast('Sales commission marked paid', 'success');
      setPayTarget(null);
      setPayRef('');
      await load();
    } catch (err) {
      toast((err as Error).message, 'danger');
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <PageHead
        title="Staff Performance Analytics"
        sub="Monitor Sales, Implementation, and Customer Service staff against KPI targets, track commissions from eligible subscription payments, and export reports."
        actions={
          <div className="actions">
            <Button variant="secondary" onClick={() => setImplOpen(true)}>
              Log implementation
            </Button>
            <Button variant="secondary" onClick={() => void onExport('xlsx')}>
              Export Excel
            </Button>
            <Button onClick={() => void onExport('pdf')}>Export PDF</Button>
          </div>
        }
      />

      {error && <Alert tone="danger">{error}</Alert>}

      <details className="card kpi-guide">
        <summary>
          <strong>How staff performance works</strong>
        </summary>
        <ol>
          <li>
            <strong>Role and team are two different things.</strong> The role (Settings, Staff &amp;
            roles) decides what someone may do in the console. The team (Sales, Implementation,
            Customer Service and so on) decides which table below they are measured in. New staff
            start in Operations.
          </li>
          <li>
            <strong>Put someone in a team</strong> in the Staff Config &amp; KPI Targets tab: choose{' '}
            <em>Set team and KPI target</em> on their row. Saving a target for this month moves them
            into that team.
          </li>
          <li>
            <strong>Sales</strong> counts businesses that signed up with the person&rsquo;s sales
            code, and pays commission on their subscription payments at the person&rsquo;s rate.
          </li>
          <li>
            <strong>Implementation</strong> counts the onboarding work logged with{' '}
            <em>Log implementation</em>.
          </li>
          <li>
            <strong>Customer Service</strong> counts support tickets. A ticket is theirs when it is
            assigned to them, or when they answer or resolve it (an unassigned ticket becomes
            theirs). Resolved tickets count in the period they were resolved; outstanding means the
            open tickets they hold now. Response time runs from when the ticket was opened to their
            first reply the customer sees. Customers and Retention count the companies they look
            after (set on the Companies page); CSAT is the average rating businesses give their
            resolved tickets.
          </li>
          <li>The dates at the top choose the period. Targets are set month by month.</li>
        </ol>
      </details>

      <Card>
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))',
            gap: 10,
          }}
        >
          <SelectField label="Department" value={fDept} onChange={(e) => setFDept(e.target.value)}>
            <option value="">All departments</option>
            <option value="sales">Sales</option>
            <option value="implementation">Implementation</option>
            <option value="customer_service">Customer Service</option>
            <option value="finance">Finance</option>
            <option value="compliance">Compliance</option>
            <option value="operations">Operations</option>
          </SelectField>
          <SelectField
            label="Staff Member"
            value={fStaff}
            onChange={(e) => setFStaff(e.target.value)}
          >
            <option value="">All staff</option>
            {(data?.staffList ?? []).map((s) => (
              <option key={s.id} value={s.id}>
                {s.name} ({deptLabel(s.department)})
              </option>
            ))}
          </SelectField>
          <SelectField
            label="Performance Status"
            value={fStatus}
            onChange={(e) => setFStatus(e.target.value as '' | PerformanceStatus)}
          >
            <option value="">All statuses</option>
            <option value="exceeding">Exceeding (≥ 100%)</option>
            <option value="on_track">On track (75%–99%)</option>
            <option value="underperforming">Underperforming (&lt; 75%)</option>
            <option value="no_target">No target set</option>
          </SelectField>
          <TextField
            label="From date"
            type="date"
            value={fFrom}
            onChange={(e) => setFFrom(e.target.value)}
          />
          <TextField
            label="To date"
            type="date"
            value={fTo}
            onChange={(e) => setFTo(e.target.value)}
          />
        </div>
      </Card>

      {data && (
        <div className="kpi-grid">
          <Card>
            <div className="small muted">Sales Revenue</div>
            <div className="kpi-value">{formatNaira(data.summary.salesRevenueKobo)}</div>
            <div className="small muted">{data.summary.salesCustomersAcquired} customers</div>
          </Card>
          <Card>
            <div className="small muted">Sales Commissions</div>
            <div className="kpi-value">{formatNaira(data.summary.salesCommissionEarnedKobo)}</div>
          </Card>
          <Card>
            <div className="small muted">Implementations &amp; Demos</div>
            <div className="kpi-value">
              {data.summary.implementationsCompleted} impl · {data.summary.demosCompleted} demos
            </div>
            <div className="small muted">{data.summary.implementationsPending} pending</div>
          </Card>
          <Card>
            <div className="small muted">Support Tickets</div>
            <div className="kpi-value">{data.summary.ticketsResolved} resolved</div>
            <div className="small muted">{data.summary.ticketsOutstanding} outstanding</div>
          </Card>
          <Card>
            <div className="small muted">User Investments ({data.financialAnalysis.year})</div>
            <div className="kpi-value">
              {formatNaira(data.financialAnalysis.ytdInvestmentsKobo)}
            </div>
            <div className="small muted">
              Target: {formatNaira(data.financialAnalysis.investmentsTargetKobo)} (
              {data.financialAnalysis.investmentsAchievedPct}%)
            </div>
          </Card>
          <Card>
            <div className="small muted">MSME Funding ({data.financialAnalysis.year})</div>
            <div className="kpi-value">
              {formatNaira(data.financialAnalysis.ytdApprovedFundingKobo)}
            </div>
            <div className="small muted">
              Target: {formatNaira(data.financialAnalysis.fundingTargetKobo)} (
              {data.financialAnalysis.fundingAchievedPct}%)
            </div>
          </Card>
        </div>
      )}

      <SectionTabs
        label="Staff performance departments"
        value={tab}
        onChange={setTab}
        items={[
          { key: 'sales', label: 'Sales Team & Leaderboard', icon: 'trending-up' },
          { key: 'implementation', label: 'Implementation Team', icon: 'check-check' },
          { key: 'support', label: 'Customer Service Team', icon: 'life-buoy' },
          { key: 'financial', label: 'Financial Analysis & Position KPIs', icon: 'landmark' },
          { key: 'config', label: 'Staff Config & KPI Targets', icon: 'settings' },
        ]}
      />

      {!data ? (
        <Skeleton lines={6} />
      ) : (
        <>
          {tab === 'sales' && (
            <div style={{ display: 'grid', gap: 16 }}>
              <Card title="Sales Performance Leaderboard">
                {data.salesTeam.length === 0 ? (
                  <EmptyState icon="trending-up" title="No sales team members configured yet">
                    Assign staff to the Sales department in the Staff Config &amp; KPI Targets tab.
                  </EmptyState>
                ) : (
                  <div className="table-wrap stack">
                    <table className="table">
                      <thead>
                        <tr>
                          <th>Rank</th>
                          <th>Salesperson</th>
                          <th className="num-col">Customers (Trial / Paying)</th>
                          <th className="num-col">Conv. %</th>
                          <th className="num-col">Revenue / Target</th>
                          <th>Status</th>
                          <th className="num-col">Policy Bonus</th>
                          <th className="num-col">Comm. Earned</th>
                          <th className="num-col">Paid / Outstanding</th>
                          <th>Customers</th>
                        </tr>
                      </thead>
                      <tbody>
                        {data.salesTeam
                          .filter((r) => !fStatus || r.performanceStatus === fStatus)
                          .map((r) => (
                            <tr key={r.staffId}>
                              <td className="num">
                                <strong>#{r.rank}</strong>
                              </td>
                              <td>
                                <strong>{r.name}</strong>
                                <div className="small muted">
                                  {r.salesCode ? <code>{r.salesCode}</code> : 'No code'} ·{' '}
                                  {(r.commissionBps / 100).toFixed(1)}%
                                </div>
                              </td>
                              <td className="num num-col">
                                <strong>{r.totalCustomers}</strong> ({r.freeTrialCustomers} /{' '}
                                {r.payingCustomers})
                                {(r.crmLeadsTotal ?? 0) > 0 && (
                                  <div className="small muted">
                                    CRM: {r.crmLeadsConverted ?? 0}/{r.crmLeadsTotal} won
                                  </div>
                                )}
                              </td>
                              <td className="num num-col">{r.conversionRatePct}%</td>
                              <td className="num num-col">
                                <strong>{formatNaira(r.totalRevenueKobo)}</strong>
                                <div className="small muted">
                                  Target: {formatNaira(r.salesTargetKobo)} ({r.targetAchievedPct}%)
                                </div>
                                {BigInt(r.salesTargetKobo) > 0n && (
                                  <div
                                    className="inline-progress"
                                    data-tone={r.performanceStatus}
                                    aria-hidden="true"
                                  >
                                    <i
                                      style={{
                                        inlineSize: `${Math.min(100, r.targetAchievedPct)}%`,
                                      }}
                                    />
                                  </div>
                                )}
                              </td>
                              <td>
                                <PerformanceBadge status={r.performanceStatus} />
                              </td>
                              <td className="num num-col">
                                {formatNaira(r.projectedBonusKobo)}
                                <div className="small muted">
                                  {REVIEW_PERIOD_LABELS[data.bonusPolicy.reviewPeriod]}
                                </div>
                              </td>
                              <td className="num num-col">{formatNaira(r.commissionEarnedKobo)}</td>
                              <td className="num num-col">
                                <div>Paid: {formatNaira(r.commissionPaidKobo)}</div>
                                <div className="small muted">
                                  Due: {formatNaira(r.commissionOutstandingKobo)}
                                </div>
                              </td>
                              <td>
                                <Button
                                  small
                                  variant="secondary"
                                  onClick={() =>
                                    void openSalesCustomers(r.staffId, r.name, r.salesCode)
                                  }
                                >
                                  View customers
                                </Button>
                              </td>
                            </tr>
                          ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </Card>

              <Card title="Customer Acquisition & Commission History">
                {data.salesHistory.length === 0 ? (
                  <EmptyState icon="coins" title="No sales commissions accrued in this period" />
                ) : (
                  <div className="table-wrap stack">
                    <table className="table">
                      <thead>
                        <tr>
                          <th>Date</th>
                          <th>Salesperson</th>
                          <th>Company</th>
                          <th className="num-col">Payment</th>
                          <th className="num-col">Commission</th>
                          <th>Status</th>
                          <th className="num-col">Action</th>
                        </tr>
                      </thead>
                      <tbody>
                        {data.salesHistory.map((h) => (
                          <tr key={h.id}>
                            <td className="small">{h.created_at.slice(0, 10)}</td>
                            <td>{h.staff_name}</td>
                            <td>
                              <Link className="link" href={`/companies/${h.tenant_id}`}>
                                <strong>{h.company_name}</strong>
                              </Link>
                            </td>
                            <td className="num num-col">{formatNaira(h.gross_amount_kobo)}</td>
                            <td className="num num-col">
                              {formatNaira(h.commission_amount_kobo)} (
                              {(h.commission_bps / 100).toFixed(1)}%)
                            </td>
                            <td>
                              <StatusBadge status={h.status} />
                            </td>
                            <td className="num-col">
                              <RowActions
                                title={h.company_name}
                                sub={h.staff_name}
                                actions={[
                                  {
                                    label: 'Mark paid',
                                    hidden: h.status !== 'earned',
                                    onSelect: () => {
                                      setPayTarget(h);
                                      setPayRef('');
                                    },
                                  },
                                ]}
                              />
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </Card>
            </div>
          )}

          {tab === 'implementation' && (
            <Card title="Implementation Team Analytics">
              {data.implementationTeam.length === 0 ? (
                <EmptyState icon="check-check" title="No implementation records in this period" />
              ) : (
                <div className="table-wrap stack">
                  <table className="table">
                    <thead>
                      <tr>
                        <th>Staff</th>
                        <th className="num-col">Assigned</th>
                        <th className="num-col">Onboarded</th>
                        <th className="num-col">Demos</th>
                        <th className="num-col">Pending</th>
                        <th className="num-col">Sessions</th>
                        <th className="num-col">Avg Days</th>
                        <th className="num-col">Target %</th>
                        <th>Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.implementationTeam
                        .filter((r) => !fStatus || r.performanceStatus === fStatus)
                        .map((r) => (
                          <tr key={r.staffId}>
                            <td>
                              <strong>{r.name}</strong>
                              <div className="small muted">{r.email}</div>
                            </td>
                            <td className="num num-col">{r.customersAssigned}</td>
                            <td className="num num-col">{r.customersOnboarded}</td>
                            <td className="num num-col">
                              <strong>{r.demosCompleted}</strong>
                              {r.demosTarget > 0 ? (
                                <span className="small muted"> / {r.demosTarget}</span>
                              ) : null}
                            </td>
                            <td className="num num-col">{r.pendingImplementations}</td>
                            <td className="num num-col">{r.sessionsConducted}</td>
                            <td className="num num-col">
                              {r.avgCompletionDays !== null ? `${r.avgCompletionDays}d` : '—'}
                            </td>
                            <td className="num num-col">
                              {r.onboardingTarget + r.demosTarget > 0 ? (
                                <div>
                                  {r.targetAchievedPct}% ({r.onboardingTarget + r.demosTarget})
                                  <div
                                    className="inline-progress"
                                    data-tone={r.performanceStatus}
                                    aria-hidden="true"
                                  >
                                    <i
                                      style={{
                                        inlineSize: `${Math.min(100, r.targetAchievedPct)}%`,
                                      }}
                                    />
                                  </div>
                                </div>
                              ) : (
                                '—'
                              )}
                            </td>
                            <td>
                              <PerformanceBadge status={r.performanceStatus} />
                            </td>
                          </tr>
                        ))}
                    </tbody>
                  </table>
                </div>
              )}
            </Card>
          )}

          {tab === 'support' && (
            <Card title="Customer Service Team Analytics">
              <p className="small muted" style={{ marginBlockStart: 0 }}>
                <strong>Customers</strong> and <strong>Retention</strong> count the companies each
                person looks after. Give someone companies on the{' '}
                <Link className="link" href="/companies">
                  Companies
                </Link>{' '}
                page: open a company and choose them under <em>Who looks after this business</em>,
                or tick several companies and use <em>Give to someone</em>. <strong>CSAT</strong> is
                the average of the 1 to 5 ratings businesses give their resolved tickets.
              </p>
              {data.customerServiceTeam.length === 0 ? (
                <EmptyState icon="life-buoy" title="No customer service records in this period" />
              ) : (
                <div className="table-wrap stack">
                  <table className="table">
                    <thead>
                      <tr>
                        <th>Staff</th>
                        <th className="num-col">Customers</th>
                        <th className="num-col">Tickets</th>
                        <th className="num-col">Avg Response</th>
                        <th className="num-col">Avg Resolution</th>
                        <th className="num-col">CSAT</th>
                        <th className="num-col">Retention</th>
                        <th>Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.customerServiceTeam
                        .filter((r) => !fStatus || r.performanceStatus === fStatus)
                        .map((r) => (
                          <tr key={r.staffId}>
                            <td>
                              <strong>{r.name}</strong>
                              <div className="small muted">{r.email}</div>
                            </td>
                            <td className="num num-col">
                              {/* the companies they look after: open that list to see or change them */}
                              <Link className="link" href={`/companies?assignee=${r.staffId}`}>
                                {r.customersAssigned}
                              </Link>
                            </td>
                            <td className="num num-col">
                              <strong>{r.ticketsResolved} resolved</strong> · {r.ticketsOutstanding}{' '}
                              open
                              <div className="small muted">
                                {r.ticketsHandled} handled
                                {r.ticketsTarget > 0
                                  ? ` · target ${r.ticketsTarget} (${r.targetAchievedPct}%)`
                                  : ''}
                              </div>
                              {r.ticketsTarget > 0 && (
                                <div
                                  className="inline-progress"
                                  data-tone={r.performanceStatus}
                                  aria-hidden="true"
                                >
                                  <i
                                    style={{
                                      inlineSize: `${Math.min(100, r.targetAchievedPct)}%`,
                                    }}
                                  />
                                </div>
                              )}
                            </td>
                            <td className="num num-col">{showHours(r.avgResponseHours)}</td>
                            <td className="num num-col">{showHours(r.avgResolutionHours)}</td>
                            <td className="num num-col">
                              {r.avgSatisfaction !== null ? `${r.avgSatisfaction}/5` : '—'}
                            </td>
                            <td className="num num-col">{r.retentionRatePct}%</td>
                            <td>
                              <PerformanceBadge status={r.performanceStatus} />
                            </td>
                          </tr>
                        ))}
                    </tbody>
                  </table>
                </div>
              )}
            </Card>
          )}

          {tab === 'financial' && (
            <FinancialAnalysisTab
              financialAnalysis={data.financialAnalysis}
              customKpis={data.customKpis}
              statusFilter={fStatus}
              onNewKpi={openNewCustomKpi}
              onEditKpi={(row) => openEditCustomKpi(row as CustomKpiRow)}
              onRequestDeleteKpi={(row) => setDeleteKpiTarget(row)}
            />
          )}

          {tab === 'config' && (
            <div style={{ display: 'grid', gap: 16 }}>
              <Card title="Sales Bonus &amp; Commission Policy">
                <p className="small muted" style={{ marginBlockStart: 0 }}>
                  Configure how salaried sales staff earn performance bonuses (for example, reviewed
                  every 6 months or annually). Individual staff overrides can still be set below.
                </p>
                <form onSubmit={onSavePolicy} className="stack-form">
                  <div
                    style={{
                      display: 'grid',
                      gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))',
                      gap: 12,
                    }}
                  >
                    <SelectField
                      label="Review / payout cycle"
                      value={polPeriod}
                      onChange={(e) => setPolPeriod(e.target.value as BonusReviewPeriod)}
                    >
                      <option value="monthly">Monthly</option>
                      <option value="quarterly">Quarterly (3 months)</option>
                      <option value="biannual">Every 6 months (Biannual)</option>
                      <option value="annual">Annual (12 months)</option>
                    </SelectField>
                    <TextField
                      label="Default bonus rate (%)"
                      type="number"
                      step="0.1"
                      min="0"
                      max="50"
                      value={polRatePct}
                      onChange={(e) => setPolRatePct(e.target.value)}
                    />
                    <MoneyField
                      label="Min. revenue threshold (₦)"
                      value={polMinRevNaira}
                      onChange={(e) => setPolMinRevNaira(e.target.value)}
                      hint="Revenue required before bonus applies."
                    />
                  </div>
                  <div style={{ display: 'flex', gap: 20, flexWrap: 'wrap' }}>
                    <label className="check">
                      <input
                        type="checkbox"
                        checked={polEnabled}
                        onChange={(e) => setPolEnabled(e.target.checked)}
                      />
                      <span>Enable performance bonus calculation</span>
                    </label>
                    <label className="check">
                      <input
                        type="checkbox"
                        checked={polAutoAccrue}
                        onChange={(e) => setPolAutoAccrue(e.target.checked)}
                      />
                      <span>Auto-accrue on verified customer payments</span>
                    </label>
                  </div>
                  <TextField
                    label="Policy notes / formula description"
                    value={polNotes}
                    onChange={(e) => setPolNotes(e.target.value)}
                    placeholder="e.g. Paid after 6 months of active customer subscriptions"
                  />
                  <div className="actions">
                    <Button type="submit" loading={busy}>
                      Save bonus policy
                    </Button>
                  </div>
                </form>
              </Card>

              <Card title="Staff Departments, Sales Codes &amp; Monthly KPI Targets">
                <div className="table-wrap stack">
                  <table className="table">
                    <thead>
                      <tr>
                        <th>Staff Member</th>
                        <th>Department</th>
                        <th>Sales Code</th>
                        <th className="num-col">Bonus / Comm. Rate</th>
                        <th className="num-col">Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.staffList.map((s) => (
                        <tr key={s.id}>
                          <td>
                            <strong>{s.name}</strong>
                            <div className="small muted">{s.email}</div>
                          </td>
                          <td>
                            <Badge tone="neutral">{deptLabel(s.department)}</Badge>
                          </td>
                          <td>
                            {s.sales_code ? (
                              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                                <code>{s.sales_code}</code>
                                <Button
                                  small
                                  variant="ghost"
                                  onClick={() => {
                                    const url = `${APP_BASE}/signup?ref=${encodeURIComponent(s.sales_code!)}`;
                                    void navigator.clipboard?.writeText(url);
                                    toast('Sign-up link copied', 'success');
                                  }}
                                >
                                  Copy link
                                </Button>
                              </div>
                            ) : (
                              '—'
                            )}
                          </td>
                          <td className="num num-col">{(s.commission_bps / 100).toFixed(2)}%</td>
                          <td className="num-col">
                            <RowActions
                              title={s.name}
                              sub={s.email}
                              actions={[
                                {
                                  label: 'Team, sales code and commission',
                                  onSelect: () => {
                                    setCfgTarget(s);
                                    setCfgDept(s.department ?? 'operations');
                                    setCfgCode(s.sales_code ?? '');
                                    setCfgBps(String(s.commission_bps));
                                  },
                                },
                                {
                                  label: 'Set team and KPI target',
                                  onSelect: () => {
                                    setKpiTarget(s);
                                    setKDept(s.department ?? 'operations');
                                  },
                                },
                              ]}
                            />
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </Card>
            </div>
          )}
        </>
      )}

      {/* Staff Config Modal */}
      <Modal
        open={Boolean(cfgTarget)}
        title={`Configure ${cfgTarget?.name ?? ''}`}
        onClose={() => setCfgTarget(null)}
      >
        <form onSubmit={onSaveConfig} className="stack-form">
          <SelectField
            label="Department"
            value={cfgDept}
            onChange={(e) => setCfgDept(e.target.value as Dept)}
          >
            <option value="sales">Sales</option>
            <option value="implementation">Implementation</option>
            <option value="customer_service">Customer Service</option>
            <option value="finance">Finance</option>
            <option value="compliance">Compliance</option>
            <option value="operations">Operations</option>
            <option value="executive">Executive</option>
          </SelectField>
          <div style={{ display: 'flex', gap: 8, alignItems: 'flex-end' }}>
            <div style={{ flex: 1 }}>
              <TextField
                label="Salesperson attribution code (optional)"
                value={cfgCode}
                onChange={(e) => setCfgCode(e.target.value)}
                placeholder="SLS-AMINA-4K9P"
              />
            </div>
            <Button
              type="button"
              variant="secondary"
              onClick={() => setCfgCode(generateSalesCode(cfgTarget?.name ?? 'STAFF'))}
            >
              Generate code
            </Button>
          </div>
          <TextField
            label="Sales commission rate (bps, 500 = 5%)"
            value={cfgBps}
            onChange={(e) => setCfgBps(e.target.value)}
            required
          />
          <div className="actions" style={{ justifyContent: 'flex-end' }}>
            <Button type="button" variant="secondary" onClick={() => setCfgTarget(null)}>
              Cancel
            </Button>
            <Button type="submit" loading={busy}>
              Save config
            </Button>
          </div>
        </form>
      </Modal>

      {/* KPI Target Modal */}
      <Modal
        open={Boolean(kpiTarget)}
        title={`Team and target for ${data ? `${data.period.year}-${String(data.period.month).padStart(2, '0')}` : 'this month'} · ${kpiTarget?.name ?? ''}`}
        onClose={() => setKpiTarget(null)}
      >
        <form onSubmit={onSaveTarget} className="stack-form">
          <SelectField
            label="Team"
            value={kDept}
            onChange={(e) => setKDept(e.target.value as Dept)}
            hint="The team they are measured in. Their role on the Settings page is separate: it decides what they may do."
          >
            <option value="sales">Sales</option>
            <option value="implementation">Implementation</option>
            <option value="customer_service">Customer Service</option>
            <option value="finance">Finance</option>
            <option value="compliance">Compliance</option>
            <option value="operations">Operations</option>
            <option value="executive">Executive</option>
          </SelectField>
          {kpiTarget && kpiTarget.department !== kDept && (
            <Alert tone="info">
              Saving moves {kpiTarget.name} from {deptLabel(kpiTarget.department)} to{' '}
              {deptLabel(kDept)}.
            </Alert>
          )}
          {kDept === 'sales' && (
            <>
              <MoneyField
                label="Sales revenue target (₦)"
                value={kSalesNaira}
                onChange={(e) => setKSalesNaira(e.target.value)}
              />
              <TextField
                label="New customers target"
                value={kCustomers}
                onChange={(e) => setKCustomers(e.target.value)}
              />
            </>
          )}
          {kDept === 'implementation' && (
            <>
              <TextField
                label="Customers onboarded target"
                value={kOnboard}
                onChange={(e) => setKOnboard(e.target.value)}
              />
              <TextField
                label="Demos completed target"
                value={kDemos}
                onChange={(e) => setKDemos(e.target.value)}
              />
            </>
          )}
          {kDept === 'customer_service' && (
            <>
              <TextField
                label="Tickets resolved target"
                value={kTickets}
                onChange={(e) => setKTickets(e.target.value)}
              />
              <TextField
                label="Resolve within (hours)"
                value={kSla}
                onChange={(e) => setKSla(e.target.value)}
              />
            </>
          )}
          {!['sales', 'implementation', 'customer_service'].includes(kDept) && (
            <p className="small muted" style={{ margin: 0 }}>
              Only Sales, Implementation and Customer Service have KPI figures on this page. Saving
              records the team only.
            </p>
          )}
          <div className="actions" style={{ justifyContent: 'flex-end' }}>
            <Button type="button" variant="secondary" onClick={() => setKpiTarget(null)}>
              Cancel
            </Button>
            <Button type="submit" loading={busy}>
              Save KPI target
            </Button>
          </div>
        </form>
      </Modal>

      {/* Log Implementation Modal */}
      <Modal
        open={implOpen}
        title="Log Implementation Assignment / Session"
        onClose={() => setImplOpen(false)}
      >
        <form onSubmit={onSaveImpl} className="stack-form">
          <CompanySelect label="Company" value={iTenantId} onChange={setITenantId} required />
          <SelectField
            label="Implementation staff"
            value={iStaffId}
            onChange={(e) => setIStaffId(e.target.value)}
          >
            {(data?.staffList ?? []).map((s) => (
              <option key={s.id} value={s.id}>
                {s.name} ({deptLabel(s.department)})
              </option>
            ))}
          </SelectField>
          <SelectField
            label="Implementation status"
            value={iStatus}
            onChange={(e) =>
              setIStatus(e.target.value as 'pending' | 'in_progress' | 'completed' | 'on_hold')
            }
          >
            <option value="pending">Pending</option>
            <option value="in_progress">In Progress</option>
            <option value="completed">Completed</option>
            <option value="on_hold">On Hold</option>
          </SelectField>
          <TextField
            label="Training & implementation sessions conducted"
            type="number"
            min={0}
            value={iSessions}
            onChange={(e) => setISessions(e.target.value)}
          />
          <TextField label="Notes" value={iNotes} onChange={(e) => setINotes(e.target.value)} />
          <div className="actions" style={{ justifyContent: 'flex-end' }}>
            <Button type="button" variant="secondary" onClick={() => setImplOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" loading={busy}>
              Save implementation
            </Button>
          </div>
        </form>
      </Modal>

      {/* Custom / Position KPI Modal */}
      <Modal
        open={ckOpen}
        title={ckEditId ? 'Edit Position / Staff KPI' : 'Set New KPI for Any Position'}
        onClose={() => setCkOpen(false)}
      >
        <form onSubmit={onSaveCustomKpi} className="stack-form">
          <div className="form-row">
            <SelectField
              label="Department"
              value={ckDept}
              onChange={(e) => setCkDept(e.target.value as Dept)}
            >
              <option value="finance">Financial Analysis / Finance</option>
              <option value="sales">Sales</option>
              <option value="implementation">Implementation</option>
              <option value="customer_service">Customer Service</option>
              <option value="compliance">Compliance</option>
              <option value="operations">Operations</option>
              <option value="executive">Executive</option>
            </SelectField>
            <TextField
              label="Position / Role title"
              value={ckPosition}
              onChange={(e) => setCkPosition(e.target.value)}
              placeholder="e.g. Financial Analyst, Compliance Lead"
              required
            />
          </div>
          <SelectField
            label="Assign to staff member (optional)"
            value={ckStaffId}
            onChange={(e) => setCkStaffId(e.target.value)}
            hint="Leave blank to apply this KPI across the whole position/department."
          >
            <option value="">Whole position / department</option>
            {(data?.staffList ?? []).map((s) => (
              <option key={s.id} value={s.id}>
                {s.name} ({deptLabel(s.department)})
              </option>
            ))}
          </SelectField>
          <TextField
            label="KPI name"
            value={ckName}
            onChange={(e) => setCkName(e.target.value)}
            placeholder="e.g. Annual User Investments, Quarterly KYC Reviews"
            required
          />
          <div className="form-row">
            <SelectField
              label="Metric source"
              value={ckSource}
              onChange={(e) => {
                const next = e.target.value as CustomKpiMetricSource;
                setCkSource(next);
                if (
                  next === 'auto_investments' ||
                  next === 'auto_approved_funding' ||
                  next === 'auto_sales_revenue'
                ) {
                  setCkUnit('currency_kobo');
                } else if (next !== 'manual') {
                  setCkUnit('count');
                }
              }}
            >
              {Object.entries(METRIC_SOURCE_LABELS).map(([k, label]) => (
                <option key={k} value={k}>
                  {label}
                </option>
              ))}
            </SelectField>
            <SelectField
              label="Unit"
              value={ckUnit}
              onChange={(e) => setCkUnit(e.target.value as CustomKpiUnit)}
            >
              <option value="currency_kobo">Currency (₦)</option>
              <option value="count">Count / Number</option>
              <option value="percent">Percentage (%)</option>
              <option value="hours">Hours (h)</option>
            </SelectField>
          </div>
          <div className="form-row">
            <SelectField
              label="KPI period"
              value={ckPeriod}
              onChange={(e) => setCkPeriod(e.target.value as BonusReviewPeriod)}
            >
              <option value="monthly">Monthly</option>
              <option value="quarterly">Quarterly (3 months)</option>
              <option value="biannual">Every 6 months</option>
              <option value="annual">Annual (1 year)</option>
            </SelectField>
            {ckUnit === 'currency_kobo' ? (
              <MoneyField
                label="Target amount (₦)"
                value={ckTarget}
                onChange={(e) => setCkTarget(e.target.value)}
                required
              />
            ) : (
              <TextField
                label="Target value"
                type="number"
                min="0"
                value={ckTarget}
                onChange={(e) => setCkTarget(e.target.value)}
                required
              />
            )}
          </div>
          {ckSource === 'manual' &&
            (ckUnit === 'currency_kobo' ? (
              <MoneyField
                label="Current actual achieved (₦)"
                value={ckActual}
                onChange={(e) => setCkActual(e.target.value)}
              />
            ) : (
              <TextField
                label="Current actual achieved"
                type="number"
                min="0"
                value={ckActual}
                onChange={(e) => setCkActual(e.target.value)}
              />
            ))}
          <TextField
            label="Notes (optional)"
            value={ckNotes}
            onChange={(e) => setCkNotes(e.target.value)}
            placeholder="Formula or review criteria"
          />
          <div className="actions" style={{ justifyContent: 'flex-end' }}>
            <Button type="button" variant="secondary" onClick={() => setCkOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" loading={busy}>
              {ckEditId ? 'Save KPI changes' : 'Create KPI'}
            </Button>
          </div>
        </form>
      </Modal>

      {/* Confirm Delete KPI Modal */}
      <Modal
        open={Boolean(deleteKpiTarget)}
        title="Remove Position KPI"
        onClose={() => setDeleteKpiTarget(null)}
      >
        <div className="stack-form">
          <p style={{ margin: 0 }}>
            Are you sure you want to remove <strong>{deleteKpiTarget?.kpiName}</strong> (
            {deleteKpiTarget?.positionLabel})? Historical audit logs will be kept, but this KPI will
            no longer appear on the dashboard.
          </p>
          <div className="actions" style={{ justifyContent: 'flex-end' }}>
            <Button type="button" variant="secondary" onClick={() => setDeleteKpiTarget(null)}>
              Cancel
            </Button>
            <Button
              type="button"
              variant="danger"
              loading={busy}
              onClick={() => deleteKpiTarget && void onDeleteCustomKpi(deleteKpiTarget)}
            >
              Remove KPI
            </Button>
          </div>
        </div>
      </Modal>

      {/* Salesperson Customers Drill-Down Modal */}
      <Modal
        open={Boolean(custModal)}
        title={`Customers · ${custModal?.staffName ?? ''}`}
        onClose={() => setCustModal(null)}
      >
        {custModal && (
          <div className="stack">
            <div
              style={{
                display: 'flex',
                flexWrap: 'wrap',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: 8,
              }}
            >
              <span className="small muted">
                {custModal.salesCode ? (
                  <>
                    Code: <code>{custModal.salesCode}</code>
                  </>
                ) : (
                  'Direct attribution'
                )}{' '}
                · {custModal.customers.length} total (
                {custModal.customers.filter((c) => c.isPaying).length} paying)
              </span>
              <Link
                className="link small"
                href={`/companies?salesStaffId=${encodeURIComponent(custModal.staffId)}`}
                onClick={() => setCustModal(null)}
              >
                Open in Companies →
              </Link>
            </div>
            {custModal.loading ? (
              <Skeleton lines={4} />
            ) : custModal.error ? (
              <Alert tone="danger">{custModal.error}</Alert>
            ) : custModal.customers.length === 0 ? (
              <EmptyState icon="building-2" title="No customers attributed yet">
                Businesses that sign up with this salesperson&apos;s link or code appear here.
              </EmptyState>
            ) : (
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Company</th>
                      <th>Plan &amp; Status</th>
                      <th>Payment</th>
                      <th className="num-col">Total Paid</th>
                    </tr>
                  </thead>
                  <tbody>
                    {custModal.customers.map((c) => (
                      <tr key={c.id}>
                        <td>
                          <Link
                            className="link"
                            href={`/companies/${c.id}`}
                            onClick={() => setCustModal(null)}
                          >
                            <strong>{c.name}</strong>
                          </Link>
                          <div className="small muted">
                            {c.ownerEmail ?? c.ownerPhone ?? '—'} ·{' '}
                            {new Date(c.createdAt).toLocaleDateString('en-NG', {
                              dateStyle: 'medium',
                            })}
                          </div>
                        </td>
                        <td>
                          <div>{c.planName ?? 'No plan'}</div>
                          <StatusBadge status={c.subscriptionStatus} />
                        </td>
                        <td>
                          <Badge tone={c.isPaying ? 'success' : 'warning'}>
                            {c.isPaying ? `Paid (${c.paymentCount})` : 'Not paid yet'}
                          </Badge>
                        </td>
                        <td className="num num-col">
                          <strong>{formatNaira(c.totalPaidKobo)}</strong>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </Modal>

      {/* Mark Commission Paid Modal */}
      <Modal
        open={Boolean(payTarget)}
        title={`Mark Commission Paid · ${payTarget?.staff_name ?? ''}`}
        onClose={() => setPayTarget(null)}
      >
        <form onSubmit={onPayComm} className="stack-form">
          <TextField
            label="Payment / bank reference"
            value={payRef}
            onChange={(e) => setPayRef(e.target.value)}
            required
          />
          <div className="actions" style={{ justifyContent: 'flex-end' }}>
            <Button type="button" variant="secondary" onClick={() => setPayTarget(null)}>
              Cancel
            </Button>
            <Button type="submit" loading={busy}>
              Confirm paid
            </Button>
          </div>
        </form>
      </Modal>
    </>
  );
}
