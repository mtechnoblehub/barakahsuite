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
import { SignedInput } from '@/components/signed-input';

interface OciStatement {
  from: string;
  to: string;
  entityProfile: string;
  accountingFramework: string;
  frameworkLabel: string;
  netProfitKobo: string;
  otherComprehensiveIncome: Array<{ code: string; name: string; amountKobo: string }>;
  totalOciKobo: string;
  totalComprehensiveIncomeKobo: string;
}

interface SnapshotRow {
  id: string;
  number: string;
  statement_type: 'profit_and_loss' | 'balance_sheet' | 'cash_flow' | 'oci' | 'trial_balance';
  period_label: string;
  ad: string;
  accounting_framework: string;
  version: number;
  restates_id: string | null;
  restatement_reason: string | null;
  status: 'signed_off' | 'restated';
  signed_off_at: string;
}

interface ProductionBatchRow {
  id: string;
  number: string;
  product_name: string;
  sd: string;
  cd: string | null;
  raw_materials_kobo: string;
  overhead_kobo: string;
  finished_goods_kobo: string;
  abnormal_waste_kobo: string;
  status: 'in_progress' | 'completed';
  notes: string | null;
}

interface IntangibleProjectRow {
  id: string;
  number: string;
  title: string;
  phase: 'research' | 'development' | 'in_use';
  criteria_met: boolean;
  criteria_evidence: string | null;
  useful_life_months: number | null;
  expensed_kobo: string;
  capitalised_kobo: string;
  amortised_kobo: string;
}

interface GroupAcquisitionRow {
  id: string;
  number: string;
  subsidiary_name: string;
  ad: string;
  ownership_bp: number;
  consideration_kobo: string;
  nci_kobo: string;
  net_assets_fv_kobo: string;
  goodwill_kobo: string;
  bargain_purchase_kobo: string;
  notes: string | null;
}

interface V2ExtrasOverview {
  snapshots: SnapshotRow[];
  productionBatches: ProductionBatchRow[];
  intangibleProjects: IntangibleProjectRow[];
  groupAcquisitions: GroupAcquisitionRow[];
}

type TabKey = 'oci' | 'snapshots' | 'manufacturing' | 'intangibles' | 'goodwill';

const today = () => new Date().toISOString().slice(0, 10);
const yearStart = () => `${new Date().getFullYear()}-01-01`;

function toKobo(nairaText: string): string {
  const n = Number(nairaText);
  if (!Number.isFinite(n)) return '0';
  return String(Math.round(n * 100));
}

const STATEMENT_LABELS: Record<SnapshotRow['statement_type'], string> = {
  profit_and_loss: 'Profit & Loss',
  balance_sheet: 'Balance Sheet',
  cash_flow: 'Cash Flow',
  oci: 'Comprehensive Income (OCI)',
  trial_balance: 'Trial Balance',
};

export default function StandardsAndProductionPage() {
  const { can } = useSession();
  const toast = useToast();
  const qc = useQueryClient();
  const submit = useSubmit();

  const allowed = can('reports:report:read');
  const canApprovePeriod = can('accounting:period:approve');
  const canCreateJournal = can('accounting:journal:create');
  const canApproveJournal = can('accounting:journal:approve');
  const canPay = can('accounting:payment:create');

  const [tab, setTab] = useState<TabKey>('oci');

  // OCI date filter
  const [ociFrom, setOciFrom] = useState(yearStart());
  const [ociTo, setOciTo] = useState(today());

  const ociQ = useApi<OciStatement>(
    `/accounting/reports/oci?from=${encodeURIComponent(ociFrom)}&to=${encodeURIComponent(ociTo)}`,
    undefined,
    { enabled: allowed },
  );
  const extrasQ = useApi<V2ExtrasOverview>('/accounting/v2-extras', undefined, {
    enabled: allowed,
  });

  // Snapshot modals
  const [showSnap, setShowSnap] = useState(false);
  const [snapType, setSnapType] = useState<SnapshotRow['statement_type']>('profit_and_loss');
  const [snapLabel, setSnapLabel] = useState('');
  const [snapFrom, setSnapFrom] = useState(yearStart());
  const [snapAsOf, setSnapAsOf] = useState(today());
  const [restateTarget, setRestateTarget] = useState<SnapshotRow | null>(null);
  const [restateReason, setRestateReason] = useState('');

  // Manufacturing modals
  const [showBatch, setShowBatch] = useState(false);
  const [bProduct, setBProduct] = useState('');
  const [bDate, setBDate] = useState(today());
  const [bRawNaira, setBRawNaira] = useState('');
  const [bNotes, setBNotes] = useState('');
  const [overheadTarget, setOverheadTarget] = useState<ProductionBatchRow | null>(null);
  const [ohDate, setOhDate] = useState(today());
  const [ohNaira, setOhNaira] = useState('');
  const [ohDesc, setOhDesc] = useState('');
  const [completeTarget, setCompleteTarget] = useState<ProductionBatchRow | null>(null);
  const [compDate, setCompDate] = useState(today());
  const [compWasteNaira, setCompWasteNaira] = useState('0');
  const [compNotes, setCompNotes] = useState('');

  // Intangibles modals
  const [showIntangible, setShowIntangible] = useState(false);
  const [iTitle, setITitle] = useState('');
  const [iPhase, setIPhase] = useState<'research' | 'development'>('development');
  const [iCriteriaMet, setICriteriaMet] = useState(true);
  const [iEvidence, setIEvidence] = useState('');
  const [iLife, setILife] = useState('36');
  const [spendTarget, setSpendTarget] = useState<IntangibleProjectRow | null>(null);
  const [spDate, setSpDate] = useState(today());
  const [spNaira, setSpNaira] = useState('');
  const [spDesc, setSpDesc] = useState('');
  const [amortTarget, setAmortTarget] = useState<IntangibleProjectRow | null>(null);
  const [amDate, setAmDate] = useState(today());
  const [amNaira, setAmNaira] = useState('');
  const [amNotes, setAmNotes] = useState('');

  // Goodwill acquisition modal
  const [showAcq, setShowAcq] = useState(false);
  const [aSub, setASub] = useState('');
  const [aDate, setADate] = useState(today());
  const [aOwnPct, setAOwnPct] = useState('80');
  const [aConsidNaira, setAConsidNaira] = useState('');
  const [aNciNaira, setANciNaira] = useState('0');
  const [aNetAssetsNaira, setANetAssetsNaira] = useState('');
  const [aNotes, setANotes] = useState('');

  const refreshAll = () => {
    void qc.invalidateQueries({ queryKey: ['/accounting/v2-extras'] });
    void qc.invalidateQueries({
      queryKey: [
        `/accounting/reports/oci?from=${encodeURIComponent(ociFrom)}&to=${encodeURIComponent(ociTo)}`,
      ],
    });
  };

  if (!allowed) {
    return (
      <Alert tone="warning">
        You do not have permission to view IFRS statements and schedules.
      </Alert>
    );
  }

  const previewConsid = Number(aConsidNaira || 0);
  const previewNci = Number(aNciNaira || 0);
  const previewFv = Number(aNetAssetsNaira || 0);
  const previewDiff = previewConsid + previewNci - previewFv;

  return (
    <>
      <PageHead
        title="IFRS statements, WIP, R&D & goodwill"
        sub="Statement of Comprehensive Income (OCI), immutable signed-off report snapshots and restatements, manufacturing WIP batches, IAS 38 intangible R&D schedules, and IFRS 3 business combinations."
      />

      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 16 }}>
        {(
          [
            ['oci', 'Comprehensive Income (OCI)'],
            ['snapshots', 'Snapshots & Restatements'],
            ['manufacturing', 'Manufacturing & WIP'],
            ['intangibles', 'Intangible R&D'],
            ['goodwill', 'Group Goodwill (IFRS 3)'],
          ] as Array<[TabKey, string]>
        ).map(([k, label]) => (
          <Button
            key={k}
            variant={tab === k ? 'primary' : 'secondary'}
            small
            onClick={() => setTab(k)}
          >
            {label}
          </Button>
        ))}
      </div>

      {/* 1. STATEMENT OF COMPREHENSIVE INCOME (OCI) */}
      {tab === 'oci' && (
        <Card>
          <div
            style={{
              display: 'flex',
              gap: 12,
              flexWrap: 'wrap',
              alignItems: 'end',
              marginBottom: 16,
            }}
          >
            <label className="field" style={{ margin: 0 }}>
              <span>From</span>
              <input
                className="input"
                type="date"
                value={ociFrom}
                onChange={(e) => setOciFrom(e.target.value)}
              />
            </label>
            <label className="field" style={{ margin: 0 }}>
              <span>To</span>
              <input
                className="input"
                type="date"
                value={ociTo}
                onChange={(e) => setOciTo(e.target.value)}
              />
            </label>
          </div>

          {ociQ.isPending ? (
            <Skeleton lines={5} />
          ) : ociQ.isError ? (
            <Alert tone="danger">Could not load Statement of Comprehensive Income.</Alert>
          ) : (
            <>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 12 }}>
                <Badge tone="neutral">Framework: {ociQ.data.frameworkLabel}</Badge>
                <Badge tone="neutral">
                  Entity profile: {ociQ.data.entityProfile.replace(/_/g, ' ')}
                </Badge>
                <Badge tone="neutral">
                  Period: {ociQ.data.from} to {ociQ.data.to}
                </Badge>
              </div>
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Line item</th>
                      <th className="num-col">Amount</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr>
                      <td>
                        <strong>Profit / (Loss) for the period</strong>
                      </td>
                      <td className="num-col">
                        <Money kobo={ociQ.data.netProfitKobo} />
                      </td>
                    </tr>
                    {ociQ.data.otherComprehensiveIncome.length === 0 ? (
                      <tr>
                        <td className="muted">
                          No Other Comprehensive Income movements in this period
                        </td>
                        <td className="num-col">
                          <Money kobo="0" />
                        </td>
                      </tr>
                    ) : (
                      ociQ.data.otherComprehensiveIncome.map((item) => (
                        <tr key={item.code}>
                          <td>
                            {item.code} — {item.name}
                          </td>
                          <td className="num-col">
                            <Money kobo={item.amountKobo} />
                          </td>
                        </tr>
                      ))
                    )}
                    <tr>
                      <td>Total Other Comprehensive Income</td>
                      <td className="num-col">
                        <Money kobo={ociQ.data.totalOciKobo} />
                      </td>
                    </tr>
                    <tr>
                      <td>
                        <strong>Total Comprehensive Income</strong>
                      </td>
                      <td className="num-col">
                        <strong>
                          <Money kobo={ociQ.data.totalComprehensiveIncomeKobo} />
                        </strong>
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </>
          )}
        </Card>
      )}

      {/* 2. REPORT SNAPSHOTS & RESTATEMENTS (AT69) */}
      {tab === 'snapshots' && (
        <Card>
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              marginBottom: 12,
            }}
          >
            <div>
              <strong>Immutable report snapshots & prior-period restatements</strong>
              <div className="muted" style={{ fontSize: 12 }}>
                Signed-off financial statements are archived verbatim; restatements create a linked
                new version with comparative audit history.
              </div>
            </div>
            {canApprovePeriod && (
              <Button variant="primary" small onClick={() => setShowSnap(true)}>
                Sign off snapshot
              </Button>
            )}
          </div>
          {extrasQ.isPending ? (
            <Skeleton lines={4} />
          ) : extrasQ.isError ? (
            <Alert tone="danger">Could not load report snapshots.</Alert>
          ) : extrasQ.data.snapshots.length === 0 ? (
            <p className="muted">No signed-off snapshots archived yet.</p>
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Snapshot #</th>
                    <th>Statement</th>
                    <th>Period</th>
                    <th>As of</th>
                    <th>Version</th>
                    <th>Status</th>
                    <th>Reason / Notes</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {extrasQ.data.snapshots.map((s) => (
                    <tr key={s.id}>
                      <td>{s.number}</td>
                      <td>{STATEMENT_LABELS[s.statement_type] ?? s.statement_type}</td>
                      <td>{s.period_label}</td>
                      <td>{s.ad}</td>
                      <td>v{s.version}</td>
                      <td>
                        <Badge tone={s.status === 'signed_off' ? 'success' : 'warning'}>
                          {s.status}
                        </Badge>
                      </td>
                      <td>{s.restatement_reason ?? '—'}</td>
                      <td>
                        {canApprovePeriod && s.status === 'signed_off' && (
                          <Button
                            small
                            variant="secondary"
                            onClick={() => {
                              setRestateTarget(s);
                              setRestateReason('');
                            }}
                          >
                            Restate
                          </Button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      )}

      {/* 3. MANUFACTURING & WIP BATCHES (AT60) */}
      {tab === 'manufacturing' && (
        <Card>
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              marginBottom: 12,
            }}
          >
            <div>
              <strong>Manufacturing / Work-in-Progress batches</strong>
              <div className="muted" style={{ fontSize: 12 }}>
                Raw materials (1302) move into WIP (1303), absorb production overhead, transfer
                normal output to Finished Goods (1304), and expense abnormal waste (5204).
              </div>
            </div>
            {canCreateJournal && (
              <Button variant="primary" small onClick={() => setShowBatch(true)}>
                Start batch
              </Button>
            )}
          </div>
          {extrasQ.isPending ? (
            <Skeleton lines={4} />
          ) : extrasQ.isError ? (
            <Alert tone="danger">Could not load production batches.</Alert>
          ) : extrasQ.data.productionBatches.length === 0 ? (
            <p className="muted">No manufacturing batches recorded yet.</p>
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Batch #</th>
                    <th>Product</th>
                    <th>Started</th>
                    <th className="num-col">Raw materials</th>
                    <th className="num-col">Overhead</th>
                    <th className="num-col">Abnormal waste</th>
                    <th className="num-col">Finished goods</th>
                    <th>Status</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {extrasQ.data.productionBatches.map((b) => (
                    <tr key={b.id}>
                      <td>{b.number}</td>
                      <td>{b.product_name}</td>
                      <td>{b.sd}</td>
                      <td className="num-col">
                        <Money kobo={b.raw_materials_kobo} />
                      </td>
                      <td className="num-col">
                        <Money kobo={b.overhead_kobo} />
                      </td>
                      <td className="num-col">
                        <Money kobo={b.abnormal_waste_kobo} />
                      </td>
                      <td className="num-col">
                        <Money kobo={b.finished_goods_kobo} />
                      </td>
                      <td>
                        <Badge tone={b.status === 'completed' ? 'success' : 'warning'}>
                          {b.status === 'completed' ? 'Completed' : 'In progress'}
                        </Badge>
                      </td>
                      <td style={{ display: 'flex', gap: 6 }}>
                        {canApproveJournal && b.status === 'in_progress' && (
                          <>
                            <Button
                              small
                              variant="secondary"
                              onClick={() => {
                                setOverheadTarget(b);
                                setOhDate(today());
                                setOhNaira('');
                                setOhDesc('');
                              }}
                            >
                              + Overhead
                            </Button>
                            <Button
                              small
                              variant="primary"
                              onClick={() => {
                                setCompleteTarget(b);
                                setCompDate(today());
                                setCompWasteNaira('0');
                                setCompNotes('');
                              }}
                            >
                              Complete
                            </Button>
                          </>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      )}

      {/* 4. INTANGIBLE R&D SCHEDULE (AT63) */}
      {tab === 'intangibles' && (
        <Card>
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              marginBottom: 12,
            }}
          >
            <div>
              <strong>Intangible R&D schedule (IAS 38)</strong>
              <div className="muted" style={{ fontSize: 12 }}>
                Research costs are expensed immediately (6701); development costs are capitalised
                (1609) only when feasibility criteria are documented, then amortised (6502 / 1610).
              </div>
            </div>
            {canApproveJournal && (
              <Button variant="primary" small onClick={() => setShowIntangible(true)}>
                New R&D project
              </Button>
            )}
          </div>
          {extrasQ.isPending ? (
            <Skeleton lines={4} />
          ) : extrasQ.isError ? (
            <Alert tone="danger">Could not load intangible R&D projects.</Alert>
          ) : extrasQ.data.intangibleProjects.length === 0 ? (
            <p className="muted">No intangible R&D projects created yet.</p>
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Project #</th>
                    <th>Title</th>
                    <th>Phase</th>
                    <th>Criteria met</th>
                    <th className="num-col">Expensed (Research)</th>
                    <th className="num-col">Capitalised (Dev)</th>
                    <th className="num-col">Amortised</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {extrasQ.data.intangibleProjects.map((p) => {
                    const remaining = BigInt(p.capitalised_kobo) - BigInt(p.amortised_kobo);
                    return (
                      <tr key={p.id}>
                        <td>{p.number}</td>
                        <td>{p.title}</td>
                        <td>
                          <Badge tone={p.phase === 'in_use' ? 'success' : 'neutral'}>
                            {p.phase}
                          </Badge>
                        </td>
                        <td>{p.criteria_met ? 'Yes' : 'No'}</td>
                        <td className="num-col">
                          <Money kobo={p.expensed_kobo} />
                        </td>
                        <td className="num-col">
                          <Money kobo={p.capitalised_kobo} />
                        </td>
                        <td className="num-col">
                          <Money kobo={p.amortised_kobo} />
                        </td>
                        <td style={{ display: 'flex', gap: 6 }}>
                          {canPay && (
                            <Button
                              small
                              variant="secondary"
                              onClick={() => {
                                setSpendTarget(p);
                                setSpDate(today());
                                setSpNaira('');
                                setSpDesc('');
                              }}
                            >
                              Record spend
                            </Button>
                          )}
                          {canApproveJournal && remaining > 0n && (
                            <Button
                              small
                              variant="primary"
                              onClick={() => {
                                setAmortTarget(p);
                                setAmDate(today());
                                setAmNaira('');
                                setAmNotes('');
                              }}
                            >
                              Amortise
                            </Button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      )}

      {/* 5. GROUP BUSINESS COMBINATIONS / GOODWILL (IFRS 3) */}
      {tab === 'goodwill' && (
        <Card>
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              marginBottom: 12,
            }}
          >
            <div>
              <strong>Group business combinations & goodwill (IFRS 3)</strong>
              <div className="muted" style={{ fontSize: 12 }}>
                Computes goodwill (Consideration + NCI − Fair value of identifiable net assets) or
                bargain purchase gain on subsidiary acquisition.
              </div>
            </div>
            {canApprovePeriod && (
              <Button variant="primary" small onClick={() => setShowAcq(true)}>
                Record acquisition
              </Button>
            )}
          </div>
          {extrasQ.isPending ? (
            <Skeleton lines={4} />
          ) : extrasQ.isError ? (
            <Alert tone="danger">Could not load group acquisitions.</Alert>
          ) : extrasQ.data.groupAcquisitions.length === 0 ? (
            <p className="muted">No subsidiary acquisitions recorded yet.</p>
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Ref #</th>
                    <th>Subsidiary</th>
                    <th>Date</th>
                    <th className="num-col">Ownership</th>
                    <th className="num-col">Consideration</th>
                    <th className="num-col">NCI</th>
                    <th className="num-col">Net assets FV</th>
                    <th className="num-col">Goodwill</th>
                    <th className="num-col">Bargain gain</th>
                  </tr>
                </thead>
                <tbody>
                  {extrasQ.data.groupAcquisitions.map((a) => (
                    <tr key={a.id}>
                      <td>{a.number}</td>
                      <td>{a.subsidiary_name}</td>
                      <td>{a.ad}</td>
                      <td className="num-col">{(a.ownership_bp / 100).toFixed(2)}%</td>
                      <td className="num-col">
                        <Money kobo={a.consideration_kobo} />
                      </td>
                      <td className="num-col">
                        <Money kobo={a.nci_kobo} />
                      </td>
                      <td className="num-col">
                        <Money kobo={a.net_assets_fv_kobo} />
                      </td>
                      <td className="num-col">
                        <Money kobo={a.goodwill_kobo} />
                      </td>
                      <td className="num-col">
                        <Money kobo={a.bargain_purchase_kobo} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      )}

      {/* ---------------- MODALS ---------------- */}

      <Modal
        open={showSnap}
        onClose={() => setShowSnap(false)}
        title="Sign off immutable report snapshot"
      >
        {submit.message && <Alert tone="danger">{submit.message}</Alert>}
        <label className="field">
          <span>Statement type</span>
          <select
            className="input"
            value={snapType}
            onChange={(e) => setSnapType(e.target.value as SnapshotRow['statement_type'])}
          >
            {Object.entries(STATEMENT_LABELS).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>Period label</span>
          <input
            className="input"
            placeholder="e.g. FY2026 Q4"
            value={snapLabel}
            onChange={(e) => setSnapLabel(e.target.value)}
          />
        </label>
        <div className="form-grid">
          <label className="field">
            <span>From date</span>
            <input
              className="input"
              type="date"
              value={snapFrom}
              onChange={(e) => setSnapFrom(e.target.value)}
            />
          </label>
          <label className="field">
            <span>As of / To date</span>
            <input
              className="input"
              type="date"
              value={snapAsOf}
              onChange={(e) => setSnapAsOf(e.target.value)}
            />
          </label>
        </div>
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16 }}>
          <Button variant="secondary" onClick={() => setShowSnap(false)}>
            Cancel
          </Button>
          <Button
            variant="primary"
            loading={submit.pending}
            onClick={() =>
              submit.run(async () => {
                await api('/accounting/v2-extras/snapshots', {
                  method: 'POST',
                  body: {
                    statementType: snapType,
                    periodLabel: snapLabel,
                    fromDate: snapFrom || undefined,
                    asOfDate: snapAsOf,
                  },
                });
                toast('Report snapshot signed off and archived');
                setShowSnap(false);
                setSnapLabel('');
                refreshAll();
              })
            }
          >
            Archive snapshot
          </Button>
        </div>
      </Modal>

      <Modal
        open={Boolean(restateTarget)}
        onClose={() => setRestateTarget(null)}
        title={`Restate snapshot ${restateTarget?.number ?? ''}`}
      >
        {submit.message && <Alert tone="danger">{submit.message}</Alert>}
        <label className="field">
          <span>Restatement reason (IAS 8)</span>
          <input
            className="input"
            placeholder="Describe the prior-period adjustment or policy change"
            value={restateReason}
            onChange={(e) => setRestateReason(e.target.value)}
          />
        </label>
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16 }}>
          <Button variant="secondary" onClick={() => setRestateTarget(null)}>
            Cancel
          </Button>
          <Button
            variant="primary"
            loading={submit.pending}
            onClick={() =>
              restateTarget &&
              submit.run(async () => {
                await api(`/accounting/v2-extras/snapshots/${restateTarget.id}/restate`, {
                  method: 'POST',
                  body: { reason: restateReason },
                });
                toast('Restated snapshot created');
                setRestateTarget(null);
                refreshAll();
              })
            }
          >
            Create restated version
          </Button>
        </div>
      </Modal>

      <Modal
        open={showBatch}
        onClose={() => setShowBatch(false)}
        title="Start manufacturing / WIP batch"
      >
        {submit.message && <Alert tone="danger">{submit.message}</Alert>}
        <label className="field">
          <span>Product name</span>
          <input className="input" value={bProduct} onChange={(e) => setBProduct(e.target.value)} />
        </label>
        <div className="form-grid">
          <label className="field">
            <span>Start date</span>
            <input
              className="input"
              type="date"
              value={bDate}
              onChange={(e) => setBDate(e.target.value)}
            />
          </label>
          <label className="field">
            <span>Raw materials issued (NGN)</span>
            <input
              className="input"
              type="number"
              min="0"
              step="0.01"
              value={bRawNaira}
              onChange={(e) => setBRawNaira(e.target.value)}
            />
          </label>
        </div>
        <label className="field">
          <span>Notes (optional)</span>
          <input className="input" value={bNotes} onChange={(e) => setBNotes(e.target.value)} />
        </label>
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16 }}>
          <Button variant="secondary" onClick={() => setShowBatch(false)}>
            Cancel
          </Button>
          <Button
            variant="primary"
            loading={submit.pending}
            onClick={() =>
              submit.run(async () => {
                await api('/accounting/v2-extras/production', {
                  method: 'POST',
                  body: {
                    productName: bProduct,
                    date: bDate,
                    rawMaterialsKobo: toKobo(bRawNaira),
                    notes: bNotes || undefined,
                  },
                });
                toast('Production batch started');
                setShowBatch(false);
                setBProduct('');
                setBRawNaira('');
                setBNotes('');
                refreshAll();
              })
            }
          >
            Start batch
          </Button>
        </div>
      </Modal>

      <Modal
        open={Boolean(overheadTarget)}
        onClose={() => setOverheadTarget(null)}
        title={`Allocate overhead — ${overheadTarget?.number ?? ''}`}
      >
        {submit.message && <Alert tone="danger">{submit.message}</Alert>}
        <div className="form-grid">
          <label className="field">
            <span>Date</span>
            <input
              className="input"
              type="date"
              value={ohDate}
              onChange={(e) => setOhDate(e.target.value)}
            />
          </label>
          <label className="field">
            <span>Overhead amount (NGN)</span>
            <input
              className="input"
              type="number"
              min="0"
              step="0.01"
              value={ohNaira}
              onChange={(e) => setOhNaira(e.target.value)}
            />
          </label>
        </div>
        <label className="field">
          <span>Description</span>
          <input className="input" value={ohDesc} onChange={(e) => setOhDesc(e.target.value)} />
        </label>
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16 }}>
          <Button variant="secondary" onClick={() => setOverheadTarget(null)}>
            Cancel
          </Button>
          <Button
            variant="primary"
            loading={submit.pending}
            onClick={() =>
              overheadTarget &&
              submit.run(async () => {
                await api(`/accounting/v2-extras/production/${overheadTarget.id}/overhead`, {
                  method: 'POST',
                  body: { date: ohDate, amountKobo: toKobo(ohNaira), description: ohDesc },
                });
                toast('Production overhead absorbed into WIP');
                setOverheadTarget(null);
                refreshAll();
              })
            }
          >
            Absorb overhead
          </Button>
        </div>
      </Modal>

      <Modal
        open={Boolean(completeTarget)}
        onClose={() => setCompleteTarget(null)}
        title={`Complete batch — ${completeTarget?.number ?? ''}`}
      >
        {submit.message && <Alert tone="danger">{submit.message}</Alert>}
        <div className="form-grid">
          <label className="field">
            <span>Completion date</span>
            <input
              className="input"
              type="date"
              value={compDate}
              onChange={(e) => setCompDate(e.target.value)}
            />
          </label>
          <label className="field">
            <span>Abnormal waste (NGN, expensed to 5204)</span>
            <input
              className="input"
              type="number"
              min="0"
              step="0.01"
              value={compWasteNaira}
              onChange={(e) => setCompWasteNaira(e.target.value)}
            />
          </label>
        </div>
        <label className="field">
          <span>Notes (optional)</span>
          <input
            className="input"
            value={compNotes}
            onChange={(e) => setCompNotes(e.target.value)}
          />
        </label>
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16 }}>
          <Button variant="secondary" onClick={() => setCompleteTarget(null)}>
            Cancel
          </Button>
          <Button
            variant="primary"
            loading={submit.pending}
            onClick={() =>
              completeTarget &&
              submit.run(async () => {
                await api(`/accounting/v2-extras/production/${completeTarget.id}/complete`, {
                  method: 'POST',
                  body: {
                    date: compDate,
                    abnormalWasteKobo: toKobo(compWasteNaira || '0'),
                    notes: compNotes || undefined,
                  },
                });
                toast('Batch completed and transferred to Finished Goods');
                setCompleteTarget(null);
                refreshAll();
              })
            }
          >
            Complete batch
          </Button>
        </div>
      </Modal>

      <Modal
        open={showIntangible}
        onClose={() => setShowIntangible(false)}
        title="New intangible R&D project"
      >
        {submit.message && <Alert tone="danger">{submit.message}</Alert>}
        <label className="field">
          <span>Project title</span>
          <input className="input" value={iTitle} onChange={(e) => setITitle(e.target.value)} />
        </label>
        <div className="form-grid">
          <label className="field">
            <span>Phase</span>
            <select
              className="input"
              value={iPhase}
              onChange={(e) => setIPhase(e.target.value as 'research' | 'development')}
            >
              <option value="research">Research (expensed)</option>
              <option value="development">Development (capitalisable if criteria met)</option>
            </select>
          </label>
          <label className="field">
            <span>Useful life (months)</span>
            <input
              className="input"
              type="number"
              min="1"
              max="240"
              value={iLife}
              onChange={(e) => setILife(e.target.value)}
            />
          </label>
        </div>
        {iPhase === 'development' && (
          <>
            <label className="field" style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
              <input
                type="checkbox"
                checked={iCriteriaMet}
                onChange={(e) => setICriteriaMet(e.target.checked)}
              />
              <span>IAS 38 technical feasibility & commercial viability criteria met</span>
            </label>
            {iCriteriaMet && (
              <label className="field">
                <span>Feasibility evidence</span>
                <input
                  className="input"
                  placeholder="Board sign-off, prototype test results, budget approval..."
                  value={iEvidence}
                  onChange={(e) => setIEvidence(e.target.value)}
                />
              </label>
            )}
          </>
        )}
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16 }}>
          <Button variant="secondary" onClick={() => setShowIntangible(false)}>
            Cancel
          </Button>
          <Button
            variant="primary"
            loading={submit.pending}
            onClick={() =>
              submit.run(async () => {
                await api('/accounting/v2-extras/intangibles', {
                  method: 'POST',
                  body: {
                    title: iTitle,
                    phase: iPhase,
                    criteriaMet: iPhase === 'development' ? iCriteriaMet : false,
                    criteriaEvidence:
                      iPhase === 'development' && iCriteriaMet ? iEvidence : undefined,
                    usefulLifeMonths: iLife ? Number(iLife) : undefined,
                  },
                });
                toast('R&D project created');
                setShowIntangible(false);
                setITitle('');
                setIEvidence('');
                refreshAll();
              })
            }
          >
            Create project
          </Button>
        </div>
      </Modal>

      <Modal
        open={Boolean(spendTarget)}
        onClose={() => setSpendTarget(null)}
        title={`Record spend — ${spendTarget?.number ?? ''}`}
      >
        {submit.message && <Alert tone="danger">{submit.message}</Alert>}
        <div className="form-grid">
          <label className="field">
            <span>Date</span>
            <input
              className="input"
              type="date"
              value={spDate}
              onChange={(e) => setSpDate(e.target.value)}
            />
          </label>
          <label className="field">
            <span>Amount (NGN)</span>
            <input
              className="input"
              type="number"
              min="0"
              step="0.01"
              value={spNaira}
              onChange={(e) => setSpNaira(e.target.value)}
            />
          </label>
        </div>
        <label className="field">
          <span>Description</span>
          <input className="input" value={spDesc} onChange={(e) => setSpDesc(e.target.value)} />
        </label>
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16 }}>
          <Button variant="secondary" onClick={() => setSpendTarget(null)}>
            Cancel
          </Button>
          <Button
            variant="primary"
            loading={submit.pending}
            onClick={() =>
              spendTarget &&
              submit.run(async () => {
                await api(`/accounting/v2-extras/intangibles/${spendTarget.id}/spend`, {
                  method: 'POST',
                  body: { date: spDate, amountKobo: toKobo(spNaira), description: spDesc },
                });
                toast('R&D spend posted');
                setSpendTarget(null);
                refreshAll();
              })
            }
          >
            Post spend
          </Button>
        </div>
      </Modal>

      <Modal
        open={Boolean(amortTarget)}
        onClose={() => setAmortTarget(null)}
        title={`Post amortisation — ${amortTarget?.number ?? ''}`}
      >
        {submit.message && <Alert tone="danger">{submit.message}</Alert>}
        <div className="form-grid">
          <label className="field">
            <span>Date</span>
            <input
              className="input"
              type="date"
              value={amDate}
              onChange={(e) => setAmDate(e.target.value)}
            />
          </label>
          <label className="field">
            <span>Amortisation amount (NGN)</span>
            <input
              className="input"
              type="number"
              min="0"
              step="0.01"
              value={amNaira}
              onChange={(e) => setAmNaira(e.target.value)}
            />
          </label>
        </div>
        <label className="field">
          <span>Notes (optional)</span>
          <input className="input" value={amNotes} onChange={(e) => setAmNotes(e.target.value)} />
        </label>
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16 }}>
          <Button variant="secondary" onClick={() => setAmortTarget(null)}>
            Cancel
          </Button>
          <Button
            variant="primary"
            loading={submit.pending}
            onClick={() =>
              amortTarget &&
              submit.run(async () => {
                await api(`/accounting/v2-extras/intangibles/${amortTarget.id}/amortise`, {
                  method: 'POST',
                  body: { date: amDate, amountKobo: toKobo(amNaira), notes: amNotes || undefined },
                });
                toast('Development amortisation posted');
                setAmortTarget(null);
                refreshAll();
              })
            }
          >
            Post amortisation
          </Button>
        </div>
      </Modal>

      <Modal
        open={showAcq}
        onClose={() => setShowAcq(false)}
        title="Record subsidiary acquisition (IFRS 3)"
      >
        {submit.message && <Alert tone="danger">{submit.message}</Alert>}
        <label className="field">
          <span>Subsidiary name</span>
          <input className="input" value={aSub} onChange={(e) => setASub(e.target.value)} />
        </label>
        <div className="form-grid">
          <label className="field">
            <span>Acquisition date</span>
            <input
              className="input"
              type="date"
              value={aDate}
              onChange={(e) => setADate(e.target.value)}
            />
          </label>
          <label className="field">
            <span>Ownership % (&gt;50% to 100%)</span>
            <input
              className="input"
              type="number"
              min="50.01"
              max="100"
              step="0.01"
              value={aOwnPct}
              onChange={(e) => setAOwnPct(e.target.value)}
            />
          </label>
        </div>
        <div className="form-grid">
          <label className="field">
            <span>Consideration (NGN)</span>
            <input
              className="input"
              type="number"
              min="0"
              step="0.01"
              value={aConsidNaira}
              onChange={(e) => setAConsidNaira(e.target.value)}
            />
          </label>
          <label className="field">
            <span>NCI fair value (NGN)</span>
            <input
              className="input"
              type="number"
              min="0"
              step="0.01"
              value={aNciNaira}
              onChange={(e) => setANciNaira(e.target.value)}
            />
          </label>
          <label className="field">
            <span>Net assets FV (NGN)</span>
            <SignedInput
              ariaLabel="Net assets fair value in NGN"
              value={aNetAssetsNaira}
              onChange={setANetAssetsNaira}
              placeholder="0.00"
            />
          </label>
        </div>
        {(aConsidNaira || aNetAssetsNaira) && (
          <Alert tone="info">
            {previewDiff >= 0
              ? `Computed IFRS 3 Goodwill: NGN ${previewDiff.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
              : `Computed Bargain Purchase Gain: NGN ${Math.abs(previewDiff).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`}
          </Alert>
        )}
        <label className="field">
          <span>Notes (optional)</span>
          <input className="input" value={aNotes} onChange={(e) => setANotes(e.target.value)} />
        </label>
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16 }}>
          <Button variant="secondary" onClick={() => setShowAcq(false)}>
            Cancel
          </Button>
          <Button
            variant="primary"
            loading={submit.pending}
            onClick={() =>
              submit.run(async () => {
                await api('/accounting/v2-extras/acquisitions', {
                  method: 'POST',
                  body: {
                    subsidiaryName: aSub,
                    acquisitionDate: aDate,
                    ownershipBp: Math.round(Number(aOwnPct) * 100),
                    considerationKobo: toKobo(aConsidNaira || '0'),
                    nciKobo: toKobo(aNciNaira || '0'),
                    netAssetsFvKobo: toKobo(aNetAssetsNaira || '0'),
                    notes: aNotes || undefined,
                  },
                });
                toast('Business combination recorded');
                setShowAcq(false);
                setASub('');
                setAConsidNaira('');
                setANciNaira('0');
                setANetAssetsNaira('');
                setANotes('');
                refreshAll();
              })
            }
          >
            Record acquisition
          </Button>
        </div>
      </Modal>
    </>
  );
}
