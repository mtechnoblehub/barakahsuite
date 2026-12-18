'use client';

import { Badge, Button, Card, EmptyState, formatNaira, RowActions } from '@barakah/ui';

export type PerformanceStatus = 'exceeding' | 'on_track' | 'underperforming' | 'no_target';
export type BonusReviewPeriod = 'monthly' | 'quarterly' | 'biannual' | 'annual';
export type CustomKpiMetricSource =
  | 'manual'
  | 'auto_investments'
  | 'auto_approved_funding'
  | 'auto_sales_revenue'
  | 'auto_implementations'
  | 'auto_demos'
  | 'auto_tickets_resolved';
export type CustomKpiUnit = 'currency_kobo' | 'count' | 'percent' | 'hours';

export interface CustomKpiRow {
  id: string;
  staffId: string | null;
  staffName: string | null;
  department: string;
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

export interface FinancialAnalysisData {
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

const REVIEW_PERIOD_LABELS: Record<BonusReviewPeriod, string> = {
  monthly: 'Monthly',
  quarterly: 'Quarterly (3 months)',
  biannual: 'Every 6 months (Biannual)',
  annual: 'Annual (12 months)',
};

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

function StatusPill({ status }: { status: PerformanceStatus }) {
  if (status === 'exceeding') return <Badge tone="success">Exceeding</Badge>;
  if (status === 'on_track') return <Badge tone="info">On track</Badge>;
  if (status === 'underperforming') return <Badge tone="danger">Underperforming</Badge>;
  return <Badge tone="neutral">No target</Badge>;
}

export function FinancialAnalysisTab({
  financialAnalysis,
  customKpis,
  statusFilter,
  onNewKpi,
  onEditKpi,
  onRequestDeleteKpi,
}: {
  financialAnalysis: FinancialAnalysisData;
  customKpis: CustomKpiRow[];
  statusFilter: '' | PerformanceStatus;
  onNewKpi: () => void;
  onEditKpi: (row: CustomKpiRow) => void;
  onRequestDeleteKpi: (row: CustomKpiRow) => void;
}) {
  const filteredKpis = customKpis.filter(
    (k) => !statusFilter || k.performanceStatus === statusFilter,
  );

  return (
    <div className="stack-md">
      <div className="grid-2">
        <Card>
          <div className="card-head">
            <div>
              <h3 style={{ margin: 0 }}>
                User Investments ({financialAnalysis.year} Annual Target)
              </h3>
              <p className="small muted" style={{ margin: 0 }}>
                Linked automatically to approved investments from Barakah Suite users
              </p>
            </div>
            <StatusPill status={financialAnalysis.investmentsStatus} />
          </div>
          <div className="kpi-value">{formatNaira(financialAnalysis.ytdInvestmentsKobo)}</div>
          <div className="small muted" style={{ marginBottom: 8 }}>
            Target: <strong>{formatNaira(financialAnalysis.investmentsTargetKobo)}</strong> (
            {financialAnalysis.investmentsAchievedPct}%) · {financialAnalysis.ytdInvestmentsCount}{' '}
            approved in {financialAnalysis.year} ({financialAnalysis.periodInvestmentsCount} in
            selected dates)
          </div>
          <div
            className="inline-progress"
            data-tone={financialAnalysis.investmentsStatus}
            aria-hidden="true"
          >
            <i
              style={{ inlineSize: `${Math.min(100, financialAnalysis.investmentsAchievedPct)}%` }}
            />
          </div>
        </Card>

        <Card>
          <div className="card-head">
            <div>
              <h3 style={{ margin: 0 }}>
                Approved MSME Funding ({financialAnalysis.year} Annual Target)
              </h3>
              <p className="small muted" style={{ margin: 0 }}>
                Linked automatically to approved MSME funding &amp; financing applications
              </p>
            </div>
            <StatusPill status={financialAnalysis.fundingStatus} />
          </div>
          <div className="kpi-value">{formatNaira(financialAnalysis.ytdApprovedFundingKobo)}</div>
          <div className="small muted" style={{ marginBottom: 8 }}>
            Target: <strong>{formatNaira(financialAnalysis.fundingTargetKobo)}</strong> (
            {financialAnalysis.fundingAchievedPct}%) · {financialAnalysis.ytdApprovedFundingCount}{' '}
            approved in {financialAnalysis.year} ({financialAnalysis.periodApprovedFundingCount} in
            selected dates)
          </div>
          <div
            className="inline-progress"
            data-tone={financialAnalysis.fundingStatus}
            aria-hidden="true"
          >
            <i style={{ inlineSize: `${Math.min(100, financialAnalysis.fundingAchievedPct)}%` }} />
          </div>
        </Card>
      </div>

      <Card>
        <div className="card-head">
          <div>
            <h2 style={{ margin: 0 }}>Position &amp; Custom KPIs (Any Role or Staff)</h2>
            <p className="small muted" style={{ margin: 0 }}>
              Create, edit, or remove KPIs for any position, department, or individual staff member
              — linked to live platform data or manual tracking.
            </p>
          </div>
          <Button onClick={onNewKpi}>+ New KPI</Button>
        </div>
        {filteredKpis.length === 0 ? (
          <EmptyState icon="trending-up" title="No KPIs match the current filters">
            Click <strong>+ New KPI</strong> to set a KPI for any position or staff member.
          </EmptyState>
        ) : (
          <div className="table-wrap stack">
            <table className="table table-cards">
              <thead>
                <tr>
                  <th>Position / Staff</th>
                  <th>KPI</th>
                  <th>Data Source</th>
                  <th>Cycle</th>
                  <th className="num-col">Actual / Target</th>
                  <th>Status</th>
                  <th className="num-col">Actions</th>
                </tr>
              </thead>
              <tbody>
                {filteredKpis.map((k) => (
                  <tr key={k.id}>
                    <td data-label="Position / Staff">
                      <div>
                        <strong>{k.positionLabel}</strong>
                        <div className="small muted">
                          {k.staffName ? k.staffName : `All ${k.department.replace(/_/g, ' ')}`}
                        </div>
                      </div>
                    </td>
                    <td data-label="KPI">
                      <div>
                        <strong>{k.kpiName}</strong>
                        {k.notes && <div className="small muted">{k.notes}</div>}
                      </div>
                    </td>
                    <td data-label="Data Source" className="small">
                      <Badge tone={k.metricSource === 'manual' ? 'neutral' : 'info'}>
                        {METRIC_SOURCE_LABELS[k.metricSource]}
                      </Badge>
                    </td>
                    <td data-label="Cycle" className="small">
                      {REVIEW_PERIOD_LABELS[k.periodType]}
                    </td>
                    <td data-label="Actual / Target" className="num num-col">
                      <div>
                        <strong>{formatKpiValue(k.actualValue, k.unit)}</strong>
                        <div className="small muted">
                          Target: {formatKpiValue(k.targetValue, k.unit)} ({k.targetAchievedPct}%)
                        </div>
                        <div
                          className="inline-progress"
                          data-tone={k.performanceStatus}
                          aria-hidden="true"
                        >
                          <i style={{ inlineSize: `${Math.min(100, k.targetAchievedPct)}%` }} />
                        </div>
                      </div>
                    </td>
                    <td data-label="Status">
                      <StatusPill status={k.performanceStatus} />
                    </td>
                    <td data-label="Actions" className="num-col">
                      <RowActions
                        title={k.kpiName}
                        sub={k.positionLabel}
                        actions={[
                          {
                            label: 'Edit KPI',
                            onSelect: () => onEditKpi(k),
                          },
                          {
                            label: 'Delete KPI',
                            danger: true,
                            onSelect: () => onRequestDeleteKpi(k),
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

      <Card title="Financial Analysis Team Activity (Selected Period)">
        {financialAnalysis.team.length === 0 ? (
          <EmptyState icon="landmark" title="No financial analysis staff records yet">
            Assign staff to the Finance / Financial Analysis department in Staff Config.
          </EmptyState>
        ) : (
          <div className="table-wrap stack">
            <table className="table table-cards">
              <thead>
                <tr>
                  <th>Analyst / Staff</th>
                  <th className="num-col">Investments Approved</th>
                  <th className="num-col">MSME Funding Approved</th>
                </tr>
              </thead>
              <tbody>
                {financialAnalysis.team.map((m) => (
                  <tr key={m.staffId}>
                    <td data-label="Analyst / Staff">
                      <div>
                        <strong>{m.name}</strong>
                        <div className="small muted">{m.email}</div>
                      </div>
                    </td>
                    <td data-label="Investments Approved" className="num num-col">
                      <div>
                        <strong>{formatNaira(m.investmentsApprovedKobo)}</strong>
                        <div className="small muted">
                          {m.investmentsApprovedCount} application
                          {m.investmentsApprovedCount === 1 ? '' : 's'}
                        </div>
                      </div>
                    </td>
                    <td data-label="MSME Funding Approved" className="num num-col">
                      <div>
                        <strong>{formatNaira(m.fundingApprovedKobo)}</strong>
                        <div className="small muted">
                          {m.fundingApprovedCount} application
                          {m.fundingApprovedCount === 1 ? '' : 's'}
                        </div>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}
