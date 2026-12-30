'use client';
import {
  Alert,
  Badge,
  Button,
  Card,
  Modal,
  Money,
  PageHead,
  Skeleton,
  useToast,
} from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api } from '@/lib/api';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';
import { useSubmit } from '@/lib/use-submit';

interface ManagementOverview {
  analytics: {
    label: string;
    cashKobo: string;
    receivablesKobo: string;
    inventoryKobo: string;
    payablesKobo: string;
    netWorkingCapitalKobo: string;
    projectedCashKobo: string;
    netRevenueKobo: string;
    variableCostsKobo: string;
    fixedCostsKobo: string;
    breakEven: {
      valid: boolean;
      contributionMarginRatioBp: number | null;
      breakEvenRevenueKobo: string | null;
      reason?: string;
    };
  };
  allocationRuns: Array<{
    id: string;
    number: string;
    profileName: string;
    date: string;
    amountKobo: string;
  }>;
  leases: Array<{
    id: string;
    number: string;
    title: string;
    lessorName: string;
    commencementDate: string;
    termMonths: number;
    rouCarryingKobo: string;
    carryingLiabilityKobo: string;
    status: string;
  }>;
  cwipProjects: Array<{
    id: string;
    number: string;
    title: string;
    targetAccountCode: string;
    targetAccountName: string;
    accumulatedKobo: string;
    status: string;
    commissionedDate: string | null;
  }>;
  revaluations: Array<{
    id: string;
    number: string;
    kind: 'revaluation_up' | 'impairment';
    assetAccountCode: string;
    assetAccountName: string;
    date: string;
    amountKobo: string;
    valuer: string;
  }>;
}

const today = () => new Date().toISOString().slice(0, 10);

export default function ManagementAccountingPage() {
  const { can } = useSession();
  const toast = useToast();
  const qc = useQueryClient();
  const submit = useSubmit();

  const allowed = can('reports:report:read');
  const canApprove = can('accounting:journal:approve');

  const q = useApi<ManagementOverview>('/accounting/management', undefined, { enabled: allowed });

  const [showLease, setShowLease] = useState(false);
  const [lTitle, setLTitle] = useState('');
  const [lessor, setLessor] = useState('');
  const [lDate, setLDate] = useState(today());
  const [lMonths, setLMonths] = useState('24');
  const [lValue, setLValue] = useState('');
  const [lMonthly, setLMonthly] = useState('');

  if (!allowed) {
    return <Alert tone="warning">You do not have permission to view management accounting.</Alert>;
  }

  return (
    <>
      <PageHead
        title="Cost, leases & management accounting"
        sub="Working capital, break-even and cash forecast analytics alongside IFRS 16 leases, Capital Work in Progress, PPE revaluations and zero-net cost allocations."
        actions={
          canApprove ? (
            <Button variant="primary" onClick={() => setShowLease(true)}>
              New lease contract
            </Button>
          ) : undefined
        }
      />

      {q.isPending ? (
        <Skeleton lines={5} />
      ) : q.isError ? (
        <Alert tone="danger">{q.error.message}</Alert>
      ) : (
        <div className="stack">
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))',
              gap: '0.75rem',
            }}
          >
            <Card title="Net working capital">
              <strong>
                <Money kobo={q.data.analytics.netWorkingCapitalKobo} />
              </strong>
              <p className="muted small">Cash + AR + Stock − AP</p>
            </Card>
            <Card title="Projected cash (forecast)">
              <strong>
                <Money kobo={q.data.analytics.projectedCashKobo} />
              </strong>
              <p className="muted small">Non-GL estimate (Cash + Open AR − Open AP)</p>
            </Card>
            <Card title="Break-even revenue">
              {q.data.analytics.breakEven.valid &&
              q.data.analytics.breakEven.breakEvenRevenueKobo ? (
                <>
                  <strong>
                    <Money kobo={q.data.analytics.breakEven.breakEvenRevenueKobo} />
                  </strong>
                  <p className="muted small">
                    CM ratio:{' '}
                    {((q.data.analytics.breakEven.contributionMarginRatioBp ?? 0) / 100).toFixed(1)}
                    %
                  </p>
                </>
              ) : (
                <p className="muted small">
                  {q.data.analytics.breakEven.reason ?? 'Insufficient data'}
                </p>
              )}
            </Card>
          </div>

          <Card title="IFRS 16 leases (ROU asset & liability)">
            {q.data.leases.length === 0 ? (
              <p className="muted small">No recognised lease contracts yet.</p>
            ) : (
              <div className="table-wrap" tabIndex={0} role="region" aria-label="Leases">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Lease</th>
                      <th>Lessor</th>
                      <th>Term</th>
                      <th className="num-col">ROU carrying</th>
                      <th className="num-col">Liability</th>
                      <th>Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {q.data.leases.map((l) => (
                      <tr key={l.id}>
                        <td>
                          <strong>{l.number}</strong>
                          <div className="small">{l.title}</div>
                        </td>
                        <td>{l.lessorName}</td>
                        <td className="small">
                          {l.termMonths} mos from {l.commencementDate}
                        </td>
                        <td className="num-col">
                          <Money kobo={l.rouCarryingKobo} />
                        </td>
                        <td className="num-col">
                          <Money kobo={l.carryingLiabilityKobo} />
                        </td>
                        <td>
                          <Badge tone={l.status === 'active' ? 'info' : 'success'}>
                            {l.status}
                          </Badge>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>

          <Card title="Capital Work in Progress (1511 CWIP)">
            {q.data.cwipProjects.length === 0 ? (
              <p className="muted small">No capital work-in-progress projects recorded yet.</p>
            ) : (
              <div className="table-wrap" tabIndex={0} role="region" aria-label="CWIP projects">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Project</th>
                      <th>Target asset</th>
                      <th className="num-col">Accumulated</th>
                      <th>Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {q.data.cwipProjects.map((c) => (
                      <tr key={c.id}>
                        <td>
                          <strong>{c.number}</strong> · {c.title}
                        </td>
                        <td className="small">
                          {c.targetAccountCode} {c.targetAccountName}
                        </td>
                        <td className="num-col">
                          <Money kobo={c.accumulatedKobo} />
                        </td>
                        <td>
                          <Badge tone={c.status === 'commissioned' ? 'success' : 'warning'}>
                            {c.status}
                          </Badge>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>

          <Card title="PPE revaluations & impairments (AT98)">
            {q.data.revaluations.length === 0 ? (
              <p className="muted small">No PPE revaluations or impairments posted yet.</p>
            ) : (
              <div className="table-wrap" tabIndex={0} role="region" aria-label="Revaluations">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Number</th>
                      <th>Date</th>
                      <th>Asset</th>
                      <th>Type</th>
                      <th>Valuer</th>
                      <th className="num-col">Amount</th>
                    </tr>
                  </thead>
                  <tbody>
                    {q.data.revaluations.map((r) => (
                      <tr key={r.id}>
                        <td>
                          <strong>{r.number}</strong>
                        </td>
                        <td>{r.date}</td>
                        <td className="small">
                          {r.assetAccountCode} {r.assetAccountName}
                        </td>
                        <td>
                          <Badge tone={r.kind === 'revaluation_up' ? 'success' : 'danger'}>
                            {r.kind === 'revaluation_up' ? 'Upward (OCI)' : 'Impairment'}
                          </Badge>
                        </td>
                        <td className="small">{r.valuer}</td>
                        <td className="num-col">
                          <Money kobo={r.amountKobo} />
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

      {showLease && (
        <Modal open title="Recognise IFRS 16 lease" onClose={() => setShowLease(false)}>
          <form
            className="stack"
            onSubmit={(e) => {
              e.preventDefault();
              void submit.run(async () => {
                await api('/accounting/management/leases', {
                  method: 'POST',
                  body: {
                    title: lTitle.trim(),
                    lessorName: lessor.trim(),
                    commencementDate: lDate,
                    termMonths: Number(lMonths) || 12,
                    initialValueKobo: String(Math.round((Number(lValue) || 0) * 100)),
                    monthlyPaymentKobo: String(Math.round((Number(lMonthly) || 0) * 100)),
                  },
                });
                await qc.invalidateQueries();
                setShowLease(false);
                setLTitle('');
                setLessor('');
                toast('Lease recognised on balance sheet', 'success');
              });
            }}
          >
            {submit.message && <Alert tone="danger">{submit.message}</Alert>}
            <label className="field" htmlFor="ls-title">
              <span>Leased asset description</span>
              <input
                id="ls-title"
                className="input"
                required
                value={lTitle}
                onChange={(e) => setLTitle(e.target.value)}
                placeholder="e.g. Lagos warehouse 3-year lease"
              />
            </label>
            <label className="field" htmlFor="ls-lessor">
              <span>Lessor</span>
              <input
                id="ls-lessor"
                className="input"
                required
                value={lessor}
                onChange={(e) => setLessor(e.target.value)}
              />
            </label>
            <div className="row" style={{ gap: '0.75rem' }}>
              <label className="field" htmlFor="ls-date">
                <span>Commencement date</span>
                <input
                  id="ls-date"
                  className="input"
                  type="date"
                  required
                  value={lDate}
                  onChange={(e) => setLDate(e.target.value)}
                />
              </label>
              <label className="field" htmlFor="ls-term">
                <span>Term (months)</span>
                <input
                  id="ls-term"
                  className="input"
                  type="number"
                  required
                  min="1"
                  max="360"
                  value={lMonths}
                  onChange={(e) => setLMonths(e.target.value)}
                />
              </label>
            </div>
            <div className="row" style={{ gap: '0.75rem' }}>
              <label className="field" htmlFor="ls-val">
                <span>Initial ROU / liability value (₦)</span>
                <input
                  id="ls-val"
                  className="input"
                  type="number"
                  required
                  min="0.01"
                  step="0.01"
                  value={lValue}
                  onChange={(e) => setLValue(e.target.value)}
                />
              </label>
              <label className="field" htmlFor="ls-mo">
                <span>Monthly payment (₦)</span>
                <input
                  id="ls-mo"
                  className="input"
                  type="number"
                  required
                  min="0.01"
                  step="0.01"
                  value={lMonthly}
                  onChange={(e) => setLMonthly(e.target.value)}
                />
              </label>
            </div>
            <div className="actions">
              <Button type="button" variant="secondary" onClick={() => setShowLease(false)}>
                Cancel
              </Button>
              <Button type="submit" variant="primary" loading={submit.pending}>
                Recognise lease
              </Button>
            </div>
          </form>
        </Modal>
      )}
    </>
  );
}
