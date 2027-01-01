'use client';

import {
  Alert,
  Badge,
  Button,
  Card,
  Modal,
  Money,
  MoneyField,
  SelectField,
  Skeleton,
  Stat,
  TextField,
  parseNairaToKobo,
  useToast,
} from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useState } from 'react';
import { api } from '@/lib/api';
import { lagosToday } from '@/lib/invoice-form';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';

interface QardAnalytics {
  asOf: string;
  ageing: {
    currentKobo: string;
    days1To30Kobo: string;
    days31To60Kobo: string;
    days61To90Kobo: string;
    days90PlusKobo: string;
    overdueTotalKobo: string;
  };
  liquidity: {
    fundBalanceKobo: string;
    totalDisbursedKobo: string;
    totalRepaidKobo: string;
    activeOutstandingKobo: string;
    hardshipLoansCount: number;
    approvedPendingApplicationsCount: number;
    pendingApprovedCommitmentsKobo: string;
    availableCapacityKobo: string;
  };
}

interface QardApp {
  id: string;
  applicationNo: string;
  beneficiaryId: string;
  beneficiaryName: string;
  requestedKobo: string;
  tenureMonths: number;
  purpose: string;
  eligibilityScore: number | null;
  guarantorName: string | null;
  status: string;
  loanId: string | null;
}

export function QardLiquidityAndIntakePanel() {
  const { can } = useSession();
  const toast = useToast();
  const qc = useQueryClient();
  const analytics = useApi<QardAnalytics>('/islamic/qard-hasan/analytics');
  const apps = useApi<{ applications: QardApp[] }>('/islamic/qard-hasan/applications');
  const [open, setOpen] = useState(false);
  const bens = useApi<{ beneficiaries: Array<{ id: string; name: string }> }>(
    '/islamic/beneficiaries',
    undefined,
    { enabled: open },
  );
  const beneficiaries = bens.data?.beneficiaries ?? [];
  const [busy, setBusy] = useState(false);
  const [beneficiaryId, setBeneficiaryId] = useState('');
  const [amount, setAmount] = useState('');
  const [tenureMonths, setTenureMonths] = useState('12');
  const [purpose, setPurpose] = useState('');
  const [guarantorName, setGuarantorName] = useState('');

  async function submitApp(e: FormEvent) {
    e.preventDefault();
    const kobo = parseNairaToKobo(amount);
    if (!beneficiaryId || !kobo || kobo <= 0n) {
      toast('Select a beneficiary and enter a valid amount', 'danger');
      return;
    }
    setBusy(true);
    try {
      await api('/islamic/qard-hasan/applications', {
        method: 'POST',
        body: {
          beneficiaryId,
          requestedKobo: kobo.toString(),
          tenureMonths: Number(tenureMonths) || 12,
          purpose: purpose.trim(),
          guarantorName: guarantorName.trim() || undefined,
        },
      });
      toast('Qard Hasan application submitted', 'success');
      setOpen(false);
      setAmount('');
      setPurpose('');
      setGuarantorName('');
      await qc.invalidateQueries();
    } catch (err) {
      toast((err as Error).message, 'danger');
    } finally {
      setBusy(false);
    }
  }

  async function decide(id: string, decision: 'approved' | 'rejected') {
    setBusy(true);
    try {
      await api(`/islamic/qard-hasan/applications/${id}/decide`, {
        method: 'POST',
        body: { decision },
      });
      toast(`Application ${decision}`, 'success');
      await qc.invalidateQueries();
    } catch (err) {
      toast((err as Error).message, 'danger');
    } finally {
      setBusy(false);
    }
  }

  async function disburse(id: string) {
    setBusy(true);
    try {
      const today = lagosToday();
      await api(`/islamic/qard-hasan/applications/${id}/disburse`, {
        method: 'POST',
        body: { disbursedDate: today, firstDueDate: today, method: 'bank_transfer' },
      });
      toast('Approved application disbursed as Qard Hasan loan', 'success');
      await qc.invalidateQueries();
    } catch (err) {
      toast((err as Error).message, 'danger');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="stack" style={{ marginTop: 16 }}>
      {analytics.data && (
        <>
          <Card title="Revolving-Fund Liquidity Dashboard">
            <div className="stats">
              <Stat
                icon="wallet"
                label="Available lending capacity"
                value={<Money kobo={analytics.data.liquidity.availableCapacityKobo} />}
                hint="Fund balance less approved commitments"
              />
              <Stat
                icon="landmark"
                label="Total repaid (revolving)"
                value={<Money kobo={analytics.data.liquidity.totalRepaidKobo} />}
                hint="Recycled principal returned"
              />
              <Stat
                icon="alert-triangle"
                label="Overdue principal"
                value={<Money kobo={analytics.data.ageing.overdueTotalKobo} />}
                hint={`${analytics.data.liquidity.hardshipLoansCount} loan(s) in hardship/deferral`}
              />
            </div>
            <div className="table-wrap" style={{ marginTop: 12 }}>
              <table className="table">
                <thead>
                  <tr>
                    <th>Current</th>
                    <th className="num-col">1–30 days</th>
                    <th className="num-col">31–60 days</th>
                    <th className="num-col">61–90 days</th>
                    <th className="num-col">90+ days</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td>
                      <Money kobo={analytics.data.ageing.currentKobo} />
                    </td>
                    <td className="num-col">
                      <Money kobo={analytics.data.ageing.days1To30Kobo} />
                    </td>
                    <td className="num-col">
                      <Money kobo={analytics.data.ageing.days31To60Kobo} />
                    </td>
                    <td className="num-col">
                      <Money kobo={analytics.data.ageing.days61To90Kobo} />
                    </td>
                    <td className="num-col">
                      <Money kobo={analytics.data.ageing.days90PlusKobo} />
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </Card>
        </>
      )}

      <Card title="Applicant Intake & Eligibility Queue">
        <div className="actions" style={{ marginBottom: 12 }}>
          {can('islamic:qard_hasan:create') && (
            <Button small onClick={() => setOpen(true)}>
              New application
            </Button>
          )}
        </div>
        {apps.isPending ? (
          <Skeleton lines={3} />
        ) : (apps.data?.applications ?? []).length === 0 ? (
          <p className="muted small">No Qard Hasan applications in the intake queue yet.</p>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Application</th>
                  <th>Applicant</th>
                  <th className="num-col">Requested</th>
                  <th>Tenure</th>
                  <th>Status</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {(apps.data?.applications ?? []).map((a) => (
                  <tr key={a.id}>
                    <td>
                      <strong>{a.applicationNo}</strong>
                    </td>
                    <td>{a.beneficiaryName}</td>
                    <td className="num-col">
                      <Money kobo={a.requestedKobo} />
                    </td>
                    <td>{a.tenureMonths} mo</td>
                    <td>
                      <Badge
                        tone={
                          a.status === 'disbursed' || a.status === 'approved'
                            ? 'success'
                            : a.status === 'rejected'
                              ? 'danger'
                              : 'info'
                        }
                      >
                        {a.status}
                      </Badge>
                    </td>
                    <td>
                      <div className="actions">
                        {a.status === 'submitted' && can('islamic:qard_hasan:create') && (
                          <>
                            <Button
                              small
                              disabled={busy}
                              onClick={() => void decide(a.id, 'approved')}
                            >
                              Approve
                            </Button>
                            <Button
                              small
                              variant="ghost"
                              disabled={busy}
                              onClick={() => void decide(a.id, 'rejected')}
                            >
                              Reject
                            </Button>
                          </>
                        )}
                        {a.status === 'approved' && can('islamic:qard_hasan:create') && (
                          <Button small disabled={busy} onClick={() => void disburse(a.id)}>
                            Disburse loan
                          </Button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Modal open={open} onClose={() => setOpen(false)} title="New Qard Hasan application">
        <form className="stack" onSubmit={(e) => void submitApp(e)}>
          <SelectField
            label="Applicant (beneficiary)"
            value={beneficiaryId}
            onChange={(e) => setBeneficiaryId(e.target.value)}
            required
          >
            <option value="">Select beneficiary…</option>
            {beneficiaries.map((b) => (
              <option key={b.id} value={b.id}>
                {b.name}
              </option>
            ))}
          </SelectField>
          <div className="form-grid">
            <MoneyField
              label="Requested amount (₦)"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              required
            />
            <TextField
              label="Tenure (months)"
              type="number"
              value={tenureMonths}
              onChange={(e) => setTenureMonths(e.target.value)}
              required
            />
          </div>
          <TextField
            label="Purpose"
            value={purpose}
            onChange={(e) => setPurpose(e.target.value)}
            required
          />
          <TextField
            label="Guarantor name (optional)"
            value={guarantorName}
            onChange={(e) => setGuarantorName(e.target.value)}
          />
          <div className="modal-actions">
            <Button type="button" variant="ghost" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" loading={busy}>
              Submit application
            </Button>
          </div>
        </form>
      </Modal>
    </div>
  );
}

interface ZakahStatementData {
  period: { from: string; to: string };
  standard: string;
  totalAssessedKobo: string;
  totalPaymentsKobo: string;
  totalFundDisbursedKobo: string;
  closingZakahFundBalanceKobo: string;
  asnafBreakdown: Record<string, string>;
  amilShareBp: number;
  amilWithinCap: boolean;
}

export function ZakahHawlAndStatementPanel({
  hawlTracker,
}: {
  hawlTracker?: {
    hawlStartDate: string | null;
    daysElapsed: number;
    lunarYearDays: number;
    daysRemaining: number;
    hawlComplete: boolean;
    estimatedDueDate: string | null;
    effectiveNisabKobo: string;
    nisabSource: 'tenant_override' | 'platform_rate';
    nisabOverrideReason: string | null;
  };
}) {
  const { can } = useSession();
  const toast = useToast();
  const qc = useQueryClient();
  const stmt = useApi<ZakahStatementData>('/islamic/zakah/statement');

  const [overrideOpen, setOverrideOpen] = useState(false);
  const [nisabAmt, setNisabAmt] = useState('');
  const [nisabReason, setNisabReason] = useState('');
  const [hawlStart, setHawlStart] = useState(hawlTracker?.hawlStartDate ?? '');
  const [busy, setBusy] = useState(false);

  async function saveOverrides(e: FormEvent) {
    e.preventDefault();
    const kobo = nisabAmt.trim() ? parseNairaToKobo(nisabAmt) : null;
    setBusy(true);
    try {
      await api('/islamic/zakah/settings', {
        method: 'PATCH',
        body: {
          nisabOverrideKobo: kobo ? kobo.toString() : null,
          nisabOverrideReason: nisabReason.trim() || null,
          hawlStartDate: hawlStart || null,
        },
      });
      toast('Hawl tracker & Nisab override updated', 'success');
      setOverrideOpen(false);
      await qc.invalidateQueries();
    } catch (err) {
      toast((err as Error).message, 'danger');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="stack" style={{ marginTop: 16 }}>
      {hawlTracker && (
        <Card title="Hawl Tracker & Tenant Nisab Override">
          <div className="stats">
            <Stat
              icon="calendar"
              label="Hawl progress (354 lunar days)"
              value={
                hawlTracker.hawlStartDate
                  ? `${hawlTracker.daysElapsed} / ${hawlTracker.lunarYearDays} days`
                  : 'Not started'
              }
              hint={
                hawlTracker.hawlComplete
                  ? 'Hawl complete — Zakah due'
                  : hawlTracker.estimatedDueDate
                    ? `Due ~${hawlTracker.estimatedDueDate}`
                    : 'Set Hawl start date when assets cross Nisab'
              }
            />
            <Stat
              icon="scale"
              label="Effective Nisab"
              value={<Money kobo={hawlTracker.effectiveNisabKobo} />}
              hint={
                hawlTracker.nisabSource === 'tenant_override'
                  ? `Tenant override${hawlTracker.nisabOverrideReason ? `: ${hawlTracker.nisabOverrideReason}` : ''}`
                  : 'Platform gold/silver rate'
              }
            />
          </div>
          {can('islamic:zakah:edit') && (
            <div className="actions" style={{ marginTop: 12 }}>
              <Button small variant="secondary" onClick={() => setOverrideOpen(true)}>
                Configure Hawl / Nisab override
              </Button>
            </div>
          )}
        </Card>
      )}

      {stmt.data && (
        <Card title={`Dedicated Zakah Financial Statement (${stmt.data.standard})`}>
          <div className="stats">
            <Stat
              icon="file-text"
              label="Assessed in period"
              value={<Money kobo={stmt.data.totalAssessedKobo} />}
            />
            <Stat
              icon="wallet"
              label="Disbursed across 8 Asnaf"
              value={<Money kobo={stmt.data.totalFundDisbursedKobo} />}
            />
            <Stat
              icon="shield-check"
              label="Amil share"
              value={`${(stmt.data.amilShareBp / 100).toFixed(2)}%`}
              hint={stmt.data.amilWithinCap ? 'Within 12.5% Shariah cap' : 'Exceeds 12.5% cap'}
            />
          </div>
          <div className="table-wrap" style={{ marginTop: 12 }}>
            <table className="table">
              <thead>
                <tr>
                  <th>Asnaf Category</th>
                  <th className="num-col">Disbursed</th>
                </tr>
              </thead>
              <tbody>
                {Object.entries(stmt.data.asnafBreakdown).map(([k, v]) => (
                  <tr key={k}>
                    <td style={{ textTransform: 'capitalize' }}>{k.replace(/_/g, ' ')}</td>
                    <td className="num-col">
                      <Money kobo={v} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      <Modal
        open={overrideOpen}
        onClose={() => setOverrideOpen(false)}
        title="Hawl Tracker & Tenant Nisab Override"
      >
        <form className="stack" onSubmit={(e) => void saveOverrides(e)}>
          <TextField
            label="Hawl start date (when zakatable net assets crossed Nisab)"
            type="date"
            value={hawlStart}
            onChange={(e) => setHawlStart(e.target.value)}
          />
          <MoneyField
            label="Tenant Nisab override (₦, leave blank to use platform rate)"
            value={nisabAmt}
            onChange={(e) => setNisabAmt(e.target.value)}
          />
          <TextField
            label="Override justification (e.g. local scholar / central bank gold rate)"
            value={nisabReason}
            onChange={(e) => setNisabReason(e.target.value)}
          />
          <div className="modal-actions">
            <Button type="button" variant="ghost" onClick={() => setOverrideOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" loading={busy}>
              Save settings
            </Button>
          </div>
        </form>
      </Modal>
    </div>
  );
}

interface WaqfStatementData {
  period: { from: string; to: string };
  standard: string;
  corpus: {
    openingCorpusKobo: string;
    corpusAdditionsKobo: string;
    incomeReinvestedKobo: string;
    closingCorpusKobo: string;
  };
  incomeStatement: {
    incomeEarnedKobo: string;
    maintenanceKobo: string;
    managementFeeKobo: string;
    distributionsKobo: string;
    incomeReinvestedKobo: string;
    netDistributableSurplusKobo: string;
  };
}

export function WaqfStatementPanel() {
  const q = useApi<WaqfStatementData>('/islamic/waqf/statement');
  if (q.isPending) return <Skeleton lines={3} />;
  if (q.isError) return <Alert tone="danger">{q.error.message}</Alert>;
  const d = q.data;
  return (
    <Card title={`Dedicated Waqf Financial Statement (${d.standard})`}>
      <div className="stats">
        <Stat
          icon="landmark"
          label="Closing Waqf Corpus"
          value={<Money kobo={d.corpus.closingCorpusKobo} />}
          hint="Permanently restricted endowment principal"
        />
        <Stat
          icon="trending-up"
          label="Waqf Income Earned"
          value={<Money kobo={d.incomeStatement.incomeEarnedKobo} />}
        />
        <Stat
          icon="wallet"
          label="Net Distributable Surplus"
          value={<Money kobo={d.incomeStatement.netDistributableSurplusKobo} />}
        />
      </div>
    </Card>
  );
}
