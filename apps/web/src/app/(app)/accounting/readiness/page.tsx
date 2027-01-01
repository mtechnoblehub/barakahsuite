'use client';
import {
  Alert,
  Badge,
  Button,
  Card,
  Money,
  PageHead,
  Skeleton,
  Stat,
  TextField,
  plainLabel,
} from '@barakah/ui';
import { useState } from 'react';
import { apiFile, saveFile } from '@/lib/api';
import { lagosToday } from '@/lib/invoice-form';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';

interface ReadinessData {
  generatedAt: string;
  entity: { name: string; profile: string; framework: string };
  period: { from: string; to: string };
  profitability: {
    netRevenueKobo: string;
    grossProfitKobo: string;
    grossMarginPct: number | null;
    operatingProfitKobo: string;
    operatingMarginPct: number | null;
    netProfitKobo: string;
    netMarginPct: number | null;
  };
  liquidity: {
    totalCashKobo: string;
    restrictedCashExcludedKobo: string;
    availableUnrestrictedCashKobo: string;
    workingCapitalKobo: string;
    currentRatio: number | null;
    quickRatio: number | null;
  };
  workingCapitalActivity: {
    receivablesKobo: string;
    payablesKobo: string;
    inventoryKobo: string;
    arTurnover: number | null;
    inventoryTurnover: number | null;
    topCustomerConcentrationPct: number | null;
  };
  financingExposure: {
    outstandingPrincipalKobo: string;
    financingCostKobo: string;
    note: string;
  };
  accountingQuality: {
    openPostingExceptions: number;
    pendingApprovals: number;
    overdueBankReconciliations: number;
  };
}

interface TieOutData {
  allPassed: boolean;
  checks: Array<{ key: string; label: string; passed: boolean; detail: string }>;
}

export default function FinancialReadinessPage() {
  const { can } = useSession();
  const today = lagosToday();
  const [from, setFrom] = useState(`${today.slice(0, 4)}-01-01`);
  const [to, setTo] = useState(today);
  const [downloading, setDownloading] = useState(false);

  const allowed = can('reports:report:read');
  const q = useApi<ReadinessData>(
    `/accounting/reports/financial-readiness?from=${from}&to=${to}`,
    undefined,
    { enabled: allowed },
  );
  const tieQ = useApi<TieOutData>(`/accounting/reports/tie-out?from=${from}&to=${to}`, undefined, {
    enabled: allowed,
  });

  if (!allowed) {
    return (
      <Alert tone="warning">
        You do not have permission to view Financial Readiness & Evidence Packages.
      </Alert>
    );
  }

  async function downloadEvidencePackage() {
    setDownloading(true);
    try {
      const f = await apiFile(`/accounting/reports/evidence-package`, { query: { from, to } });
      saveFile(f.blob, f.fileName);
    } finally {
      setDownloading(false);
    }
  }

  return (
    <>
      <PageHead
        title="Financial Readiness & Evidence Package"
        sub="Verified posted profitability, unrestricted liquidity, financing exposure, cross-statement tie-out, and downloadable evidence package (PRD §23)."
        actions={
          can('reports:report:export') ? (
            <Button small loading={downloading} onClick={() => void downloadEvidencePackage()}>
              Download Evidence Package (PDF)
            </Button>
          ) : undefined
        }
      />

      <Card title="Assessment period">
        <div className="row" style={{ gap: 12, flexWrap: 'wrap', alignItems: 'flex-end' }}>
          <TextField
            label="From"
            type="date"
            value={from}
            onChange={(e) => setFrom(e.target.value)}
          />
          <TextField label="To" type="date" value={to} onChange={(e) => setTo(e.target.value)} />
          {q.data && (
            <span className="muted small" style={{ paddingBottom: 8 }}>
              {plainLabel(q.data.entity.profile)} · {plainLabel(q.data.entity.framework)}
            </span>
          )}
        </div>
      </Card>

      {tieQ.data && (
        <Card title="Unified Cross-Statement Tie-Out">
          <Alert tone={tieQ.data.allPassed ? 'success' : 'danger'}>
            {tieQ.data.allPassed
              ? 'All 4 core financial statements reconcile cleanly.'
              : 'One or more cross-statement checks failed — review before sharing.'}
          </Alert>
          <ul className="list" style={{ marginTop: 12 }}>
            {tieQ.data.checks.map((c) => (
              <li key={c.key}>
                <span>
                  <strong>{c.label}</strong>
                  <span className="muted small" style={{ display: 'block' }}>
                    {c.detail}
                  </span>
                </span>
                <Badge tone={c.passed ? 'success' : 'danger'}>{c.passed ? 'Pass' : 'Fail'}</Badge>
              </li>
            ))}
          </ul>
        </Card>
      )}

      {q.isPending ? (
        <Skeleton lines={6} />
      ) : q.isError ? (
        <Alert tone="danger">{q.error.message}</Alert>
      ) : (
        <>
          <div className="stats stack">
            <Stat
              icon="trending-up"
              label="Net revenue"
              value={<Money kobo={q.data.profitability.netRevenueKobo} />}
              hint={`Gross margin: ${q.data.profitability.grossMarginPct ?? 'N/A'}%`}
            />
            <Stat
              icon="scale"
              label="Net profit"
              value={<Money kobo={q.data.profitability.netProfitKobo} />}
              hint={`Net margin: ${q.data.profitability.netMarginPct ?? 'N/A'}%`}
            />
            <Stat
              icon="banknote"
              label="Unrestricted cash"
              value={<Money kobo={q.data.liquidity.availableUnrestrictedCashKobo} />}
              hint={
                BigInt(q.data.liquidity.restrictedCashExcludedKobo) > 0n
                  ? 'Restricted / charity cash excluded'
                  : '100% commercial cash'
              }
            />
            <Stat
              icon="landmark"
              label="Financing exposure"
              value={<Money kobo={q.data.financingExposure.outstandingPrincipalKobo} />}
              hint="Separate from commercial sales"
            />
          </div>

          <div className="grid-2 stack">
            <Card title="Liquidity & working capital">
              <ul className="list">
                <li>
                  <span>Restricted / 3rd-party cash excluded</span>
                  <Money kobo={q.data.liquidity.restrictedCashExcludedKobo} />
                </li>
                <li>
                  <span>Working capital (unrestricted)</span>
                  <Money kobo={q.data.liquidity.workingCapitalKobo} />
                </li>
                <li>
                  <span>Current ratio / Quick ratio</span>
                  <strong>
                    {q.data.liquidity.currentRatio ?? 'N/A'}x /{' '}
                    {q.data.liquidity.quickRatio ?? 'N/A'}x
                  </strong>
                </li>
                <li>
                  <span>AR turnover / Inventory turnover</span>
                  <strong>
                    {q.data.workingCapitalActivity.arTurnover ?? 'N/A'}x /{' '}
                    {q.data.workingCapitalActivity.inventoryTurnover ?? 'N/A'}x
                  </strong>
                </li>
                <li>
                  <span>Top customer concentration</span>
                  <strong>
                    {q.data.workingCapitalActivity.topCustomerConcentrationPct ?? 'N/A'}%
                  </strong>
                </li>
              </ul>
            </Card>

            <Card title="Accounting quality">
              <ul className="list">
                <li>
                  <span>Open posting exceptions</span>
                  <Badge
                    tone={q.data.accountingQuality.openPostingExceptions > 0 ? 'danger' : 'success'}
                  >
                    {q.data.accountingQuality.openPostingExceptions}
                  </Badge>
                </li>
                <li>
                  <span>Pending maker-checker approvals</span>
                  <Badge
                    tone={q.data.accountingQuality.pendingApprovals > 0 ? 'warning' : 'success'}
                  >
                    {q.data.accountingQuality.pendingApprovals}
                  </Badge>
                </li>
                <li>
                  <span>Overdue bank reconciliations</span>
                  <Badge
                    tone={
                      q.data.accountingQuality.overdueBankReconciliations > 0
                        ? 'warning'
                        : 'success'
                    }
                  >
                    {q.data.accountingQuality.overdueBankReconciliations}
                  </Badge>
                </li>
              </ul>
              <p className="muted small" style={{ marginTop: 12 }}>
                Strong readiness indicators do not guarantee grant or financing approval; decisions
                remain with the relevant provider.
              </p>
            </Card>
          </div>
        </>
      )}
    </>
  );
}
