'use client';
import {
  Alert,
  Badge,
  Button,
  Card,
  EmptyState,
  Modal,
  Icon,
  PageHead,
  SelectField,
  Skeleton,
  Stat,
  TextField,
  formatNaira,
  useToast,
} from '@barakah/ui';
import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CompanySelect } from '@/components/company-select';
import { PAGE_SIZE, Pager, Toolbar } from '@/components/console';
import { act, ApiError, download, get, qs } from '@/lib/api';
import { VirtualAccountsTab } from '@/components/virtual-accounts-tab';

type AccountType = 'bank' | 'wallet' | 'virtual' | 'other';

const ACCOUNT_TYPES: Array<[AccountType | 'all', string]> = [
  ['all', 'All types'],
  ['bank', 'Banks'],
  ['wallet', 'Wallets'],
  ['virtual', 'Virtual accounts'],
  ['other', 'Others'],
];

const TYPE_LABEL: Record<AccountType, string> = {
  bank: 'Bank',
  wallet: 'Wallet',
  virtual: 'Virtual account',
  other: 'Other',
};

interface LinkedAccount {
  id: string;
  tenantId: string;
  companyName: string;
  name: string;
  accountType: AccountType;
  bankName: string | null;
  accountNumberMasked: string | null;
  currency: string;
  isDefault: boolean;
  isActive: boolean;
  createdAt: string;
}

interface AccountReport {
  summary: {
    totalAccounts: number;
    activeAccounts: number;
    revokedAccounts: number;
    verifiedAccounts: number;
    businessesWithAccounts: number;
    totalBusinesses: number;
    adoptionRatePct: number;
    totalInflowKobo: string;
    totalOutflowKobo: string;
    netFlowKobo: string;
    totalStatementLines: number;
    reconciledLines: number;
    reconciliationRatePct: number;
    finishedReconciliations: number;
  };
  byBank: Array<{
    bankName: string;
    accountCount: number;
    activeCount: number;
    inflowKobo: string;
    outflowKobo: string;
    txnCount: number;
    reconciledRatePct: number;
  }>;
  monthly: Array<{
    month: string;
    inflowKobo: string;
    outflowKobo: string;
    netFlowKobo: string;
    txnCount: number;
    reconciledCount: number;
    reconciledRatePct: number;
  }>;
  accounts: Array<{
    id: string;
    tenantId: string;
    companyName: string;
    name: string;
    bankName: string | null;
    accountNumberMasked: string | null;
    currency: string;
    isActive: boolean;
    verified: boolean;
    inflowKobo: string;
    outflowKobo: string;
    netFlowKobo: string;
    txnCount: number;
    reconciledCount: number;
    reconciledRatePct: number;
    lastTxnDate: string | null;
    lastReconciledAsOf: string | null;
  }>;
}

export default function LinkedAccountsPage() {
  const toast = useToast();
  const [tab, setTab] = useState<'accounts' | 'reports' | 'virtual'>('accounts');

  // Accounts list state
  const [accounts, setAccounts] = useState<LinkedAccount[]>([]);
  const [tenantFilter, setTenantFilter] = useState('');
  const [accountType, setAccountType] = useState<AccountType | 'all'>('all');
  const typeRef = useRef<AccountType | 'all'>('all');
  const [loading, setLoading] = useState(true);
  const [offset, setOffset] = useState(0);
  const [total, setTotal] = useState<number>();
  const [error, setError] = useState<string | null>(null);

  const [revokeTarget, setRevokeTarget] = useState<LinkedAccount | null>(null);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState<'all' | 'active' | 'revoked'>('all');

  // Report state
  const [report, setReport] = useState<AccountReport | null>(null);
  const [reportLoading, setReportLoading] = useState(false);
  const [reportError, setReportError] = useState<string | null>(null);
  const [reportTenant, setReportTenant] = useState('');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [exporting, setExporting] = useState(false);

  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    return accounts.filter(
      (a) =>
        (status === 'all' || (status === 'active') === a.isActive) &&
        (!q ||
          [a.companyName, a.name, a.bankName ?? '', a.accountNumberMasked ?? '']
            .join(' ')
            .toLowerCase()
            .includes(q)),
    );
  }, [accounts, search, status]);
  const active = accounts.filter((a) => a.isActive).length;
  const partial = (total ?? 0) > accounts.length;

  const load = useCallback(async (tenantId?: string, off = 0, type = typeRef.current) => {
    typeRef.current = type;
    setError(null);
    setLoading(true);
    try {
      const res = await get<{ accounts: LinkedAccount[]; total: number }>(
        `/admin/linked-accounts${qs({ tenantId: tenantId?.trim() || undefined, type: type === 'all' ? undefined : type, limit: PAGE_SIZE, offset: off })}`,
      );
      setAccounts(res.accounts);
      setTotal(res.total);
      setOffset(off);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not load linked accounts');
    } finally {
      setLoading(false);
    }
  }, []);

  const loadReport = useCallback(
    async (opts?: { tenantId?: string; from?: string; to?: string }) => {
      setReportError(null);
      setReportLoading(true);
      try {
        const res = await get<AccountReport>(
          `/admin/linked-accounts/report${qs({
            tenantId: opts?.tenantId?.trim() || undefined,
            from: opts?.from?.trim() || undefined,
            to: opts?.to?.trim() || undefined,
          })}`,
        );
        setReport(res);
      } catch (err) {
        setReportError(
          err instanceof ApiError ? err.message : 'Could not load virtual & bank account report',
        );
      } finally {
        setReportLoading(false);
      }
    },
    [],
  );

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (tab === 'reports' && !report && !reportLoading) {
      void loadReport({ tenantId: reportTenant, from: fromDate, to: toDate });
    }
  }, [tab, report, reportLoading, loadReport, reportTenant, fromDate, toDate]);

  async function submitRevoke(e: FormEvent) {
    e.preventDefault();
    if (!revokeTarget) return;
    setBusy(true);
    try {
      await act('POST', `/admin/linked-accounts/${revokeTarget.id}/revoke`, {
        reason: reason.trim(),
      });
      toast(`Revoked bank link "${revokeTarget.name}"`, 'success');
      setRevokeTarget(null);
      setReason('');
      await load(tenantFilter);
    } catch (err) {
      toast((err as Error).message, 'danger');
    } finally {
      setBusy(false);
    }
  }

  async function handleExportReport() {
    setExporting(true);
    try {
      await download(
        `/admin/linked-accounts/report.csv${qs({
          tenantId: reportTenant.trim() || undefined,
          from: fromDate.trim() || undefined,
          to: toDate.trim() || undefined,
        })}`,
        'virtual-bank-accounts-report.csv',
      );
      toast('Exported virtual & bank accounts report CSV', 'success');
    } catch (err) {
      toast((err as Error).message, 'danger');
    } finally {
      setExporting(false);
    }
  }

  return (
    <>
      <PageHead
        title="Bank & Virtual Accounts"
        sub="Monitor linked settlement and virtual bank accounts, track inflows/outflows, reconciliation rates, and export platform banking reports."
      />

      <div className="tabs" role="tablist" aria-label="Bank and virtual account views">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'accounts'}
          className={tab === 'accounts' ? 'active' : undefined}
          onClick={() => setTab('accounts')}
        >
          <Icon name="credit-card" size="sm" />
          Linked Accounts
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'reports'}
          className={tab === 'reports' ? 'active' : undefined}
          onClick={() => setTab('reports')}
        >
          <Icon name="bar-chart-3" size="sm" />
          Virtual &amp; Bank Reports
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'virtual'}
          className={tab === 'virtual' ? 'active' : undefined}
          onClick={() => setTab('virtual')}
        >
          <Icon name="landmark" size="sm" />
          Partner Banks &amp; Virtual Accounts
        </button>
      </div>

      {tab === 'virtual' && <VirtualAccountsTab />}

      {tab === 'virtual' ? null : tab === 'accounts' ? (
        <>
          {error && <Alert tone="danger">{error}</Alert>}

          <div className="stats">
            <Stat
              label="Linked accounts"
              icon="credit-card"
              value={loading ? '…' : (total ?? accounts.length)}
            />
            <Stat
              label="Active"
              icon="circle-check"
              value={loading ? '…' : active}
              hint={partial ? 'On this page' : undefined}
            />
            <Stat
              label="Revoked"
              icon="ban"
              chip="red"
              value={loading ? '…' : accounts.length - active}
              hint={partial ? 'On this page' : undefined}
            />
            <Stat
              label="Businesses"
              icon="building-2"
              chip="blue"
              value={loading ? '…' : new Set(accounts.map((a) => a.tenantId)).size}
              hint={partial ? 'On this page' : undefined}
            />
          </div>

          <Toolbar label="Filter linked accounts" onSubmit={() => void load(tenantFilter)}>
            <TextField
              label="Search"
              grow
              placeholder="Business, account label, bank or last digits"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            <CompanySelect
              label="Company"
              value={tenantFilter}
              onChange={setTenantFilter}
              emptyLabel="All businesses"
            />
            <SelectField
              label="Type"
              value={accountType}
              onChange={(e) => {
                const k = e.target.value as AccountType | 'all';
                setAccountType(k);
                void load(tenantFilter, 0, k);
              }}
            >
              {ACCOUNT_TYPES.map(([k, l]) => (
                <option key={k} value={k}>
                  {l}
                </option>
              ))}
            </SelectField>
            <Button type="submit" variant="secondary">
              <Icon name="filter" size="sm" />
              Apply
            </Button>
            <div className="toolbar-end segmented" role="group" aria-label="Status">
              {(['all', 'active', 'revoked'] as const).map((k) => (
                <button
                  key={k}
                  type="button"
                  aria-pressed={status === k}
                  onClick={() => setStatus(k)}
                >
                  {k}
                </button>
              ))}
            </div>
          </Toolbar>

          {loading ? (
            <Card>
              <Skeleton lines={6} />
            </Card>
          ) : shown.length === 0 ? (
            <Card>
              <EmptyState icon="credit-card" title="No linked bank accounts">
                {accounts.length === 0
                  ? 'Businesses link settlement accounts from their banking settings.'
                  : 'No account matches these filters.'}
              </EmptyState>
            </Card>
          ) : (
            <div className="table-wrap stack">
              <table className="table">
                <thead>
                  <tr>
                    <th>Business</th>
                    <th>Account</th>
                    <th>Bank or provider</th>
                    <th>Number</th>
                    <th>Currency</th>
                    <th>Status</th>
                    <th>
                      <span className="visually-hidden">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {shown.map((a) => (
                    <tr key={a.id}>
                      <td>
                        <strong>{a.companyName}</strong>
                        <span className="cell-sub">
                          Linked{' '}
                          {new Date(a.createdAt).toLocaleDateString('en-NG', {
                            day: 'numeric',
                            month: 'short',
                            year: 'numeric',
                          })}
                        </span>
                      </td>
                      <td>
                        <span className="chips">
                          {a.name}
                          {a.isDefault && <Badge tone="info">Default</Badge>}
                        </span>
                      </td>
                      <td>
                        {a.bankName ?? <span className="muted">Not set</span>}
                        <div className="small muted">{TYPE_LABEL[a.accountType] ?? 'Bank'}</div>
                      </td>
                      <td>
                        <span className="mono">{a.accountNumberMasked ?? '—'}</span>
                      </td>
                      <td>{a.currency}</td>
                      <td>
                        <Badge tone={a.isActive ? 'success' : 'neutral'}>
                          {a.isActive ? 'Active' : 'Revoked'}
                        </Badge>
                      </td>
                      <td>
                        <div className="row-actions">
                          {a.isActive && (
                            <Button
                              small
                              variant="danger"
                              onClick={() => {
                                setRevokeTarget(a);
                                setReason('');
                              }}
                            >
                              Revoke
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
          <Pager
            total={total}
            offset={offset}
            onChange={(o) => void load(tenantFilter, o)}
            noun="linked accounts"
          />
        </>
      ) : (
        <div className="stack">
          {reportError && <Alert tone="danger">{reportError}</Alert>}

          <Toolbar
            label="Filter virtual and bank account report"
            onSubmit={() => void loadReport({ tenantId: reportTenant, from: fromDate, to: toDate })}
          >
            <CompanySelect
              label="Company"
              value={reportTenant}
              onChange={setReportTenant}
              emptyLabel="All businesses"
            />
            <TextField
              label="From"
              type="date"
              value={fromDate}
              onChange={(e) => setFromDate(e.target.value)}
            />
            <TextField
              label="To"
              type="date"
              value={toDate}
              onChange={(e) => setToDate(e.target.value)}
            />
            <Button type="submit" variant="secondary" loading={reportLoading}>
              <Icon name="filter" size="sm" />
              Apply
            </Button>
            <div className="toolbar-end">
              <Button
                type="button"
                variant="secondary"
                loading={exporting}
                onClick={() => void handleExportReport()}
              >
                <Icon name="download" size="sm" />
                Export CSV
              </Button>
            </div>
          </Toolbar>

          {reportLoading && !report ? (
            <Card>
              <Skeleton lines={8} />
            </Card>
          ) : report ? (
            <>
              <div className="stats">
                <Stat
                  label="Total inflow"
                  icon="arrow-down-left"
                  value={formatNaira(report.summary.totalInflowKobo)}
                  hint={`${report.summary.totalStatementLines.toLocaleString()} statement lines`}
                />
                <Stat
                  label="Total outflow"
                  icon="arrow-up-right"
                  chip="red"
                  value={formatNaira(report.summary.totalOutflowKobo)}
                  hint={`Net ${formatNaira(report.summary.netFlowKobo)}`}
                />
                <Stat
                  label="Reconciliation rate"
                  icon="circle-check"
                  value={`${report.summary.reconciliationRatePct}%`}
                  hint={`${report.summary.reconciledLines.toLocaleString()} / ${report.summary.totalStatementLines.toLocaleString()} matched`}
                />
                <Stat
                  label="Account adoption"
                  icon="building-2"
                  chip="blue"
                  value={`${report.summary.adoptionRatePct}%`}
                  hint={`${report.summary.businessesWithAccounts} / ${report.summary.totalBusinesses} businesses · ${report.summary.verifiedAccounts} verified`}
                />
              </div>

              <div
                className="grid-2"
                style={{
                  display: 'grid',
                  gap: '1rem',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))',
                }}
              >
                <Card>
                  <div className="card-head">
                    <h2>Monthly Volume &amp; Reconciliation</h2>
                    <span className="muted small">Statement inflows vs outflows</span>
                  </div>
                  {report.monthly.length === 0 ? (
                    <p className="muted small">
                      No statement transactions recorded in this period.
                    </p>
                  ) : (
                    <div className="table-wrap">
                      <table className="table">
                        <thead>
                          <tr>
                            <th>Month</th>
                            <th className="num">Inflow</th>
                            <th className="num">Outflow</th>
                            <th className="num">Lines</th>
                            <th className="num">Reconciled</th>
                          </tr>
                        </thead>
                        <tbody>
                          {report.monthly.map((m) => (
                            <tr key={m.month}>
                              <td className="mono">{m.month}</td>
                              <td className="num money">{formatNaira(m.inflowKobo)}</td>
                              <td className="num money">{formatNaira(m.outflowKobo)}</td>
                              <td className="num">{m.txnCount.toLocaleString()}</td>
                              <td className="num">
                                <Badge
                                  tone={
                                    m.reconciledRatePct >= 80
                                      ? 'success'
                                      : m.reconciledRatePct >= 40
                                        ? 'warning'
                                        : 'neutral'
                                  }
                                >
                                  {m.reconciledRatePct}%
                                </Badge>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </Card>

                <Card>
                  <div className="card-head">
                    <h2>Breakdown by Bank / Provider</h2>
                    <span className="muted small">{report.byBank.length} banks</span>
                  </div>
                  {report.byBank.length === 0 ? (
                    <p className="muted small">No linked accounts found for this filter.</p>
                  ) : (
                    <div className="table-wrap">
                      <table className="table">
                        <thead>
                          <tr>
                            <th>Bank</th>
                            <th className="num">Accounts</th>
                            <th className="num">Inflow</th>
                            <th className="num">Outflow</th>
                            <th className="num">Reconciled</th>
                          </tr>
                        </thead>
                        <tbody>
                          {report.byBank.map((b) => (
                            <tr key={b.bankName}>
                              <td>
                                <strong>{b.bankName}</strong>
                                <span className="cell-sub">{b.activeCount} active</span>
                              </td>
                              <td className="num">{b.accountCount}</td>
                              <td className="num money">{formatNaira(b.inflowKobo)}</td>
                              <td className="num money">{formatNaira(b.outflowKobo)}</td>
                              <td className="num">{b.reconciledRatePct}%</td>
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
                  <h2>Account Utilisation &amp; Reconciliation Report</h2>
                  <span className="muted small">
                    {report.accounts.length} account{report.accounts.length === 1 ? '' : 's'}
                  </span>
                </div>
                {report.accounts.length === 0 ? (
                  <EmptyState icon="bar-chart-3" title="No account activity yet">
                    Once businesses link bank or virtual accounts and import statements, inflows,
                    outflows, and reconciliation rates appear here.
                  </EmptyState>
                ) : (
                  <div className="table-wrap">
                    <table className="table">
                      <thead>
                        <tr>
                          <th>Business &amp; Account</th>
                          <th>Bank / Number</th>
                          <th>Status</th>
                          <th className="num">Inflow</th>
                          <th className="num">Outflow</th>
                          <th className="num">Net Flow</th>
                          <th className="num">Reconciled</th>
                          <th>Last Activity</th>
                        </tr>
                      </thead>
                      <tbody>
                        {report.accounts.map((a) => (
                          <tr key={a.id}>
                            <td>
                              <strong>{a.companyName}</strong>
                              <span className="cell-sub">{a.name}</span>
                            </td>
                            <td>
                              {a.bankName ?? <span className="muted">Not set</span>}
                              <span className="cell-sub mono">
                                {a.accountNumberMasked ?? '—'} · {a.currency}
                              </span>
                            </td>
                            <td>
                              <span className="chips">
                                <Badge tone={a.isActive ? 'success' : 'neutral'}>
                                  {a.isActive ? 'Active' : 'Revoked'}
                                </Badge>
                                {a.verified && <Badge tone="info">Verified</Badge>}
                              </span>
                            </td>
                            <td className="num money">{formatNaira(a.inflowKobo)}</td>
                            <td className="num money">{formatNaira(a.outflowKobo)}</td>
                            <td className="num money">{formatNaira(a.netFlowKobo)}</td>
                            <td className="num">
                              {a.txnCount > 0 ? (
                                <>
                                  <strong>{a.reconciledRatePct}%</strong>
                                  <span className="cell-sub">
                                    {a.reconciledCount}/{a.txnCount}
                                  </span>
                                </>
                              ) : (
                                <span className="muted">—</span>
                              )}
                            </td>
                            <td>
                              {a.lastTxnDate ? (
                                <span>{a.lastTxnDate}</span>
                              ) : (
                                <span className="muted">No txns</span>
                              )}
                              {a.lastReconciledAsOf && (
                                <span className="cell-sub">Rec: {a.lastReconciledAsOf}</span>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </Card>

              <Alert tone="info">
                Virtual accounts opened at sign-up through the partner banks, and the payments into
                them, are under Partner Banks &amp; Virtual Accounts.
              </Alert>
            </>
          ) : null}
        </div>
      )}

      <Modal
        open={Boolean(revokeTarget)}
        onClose={() => setRevokeTarget(null)}
        title={`Revoke linked account · ${revokeTarget?.name ?? ''}`}
      >
        <form onSubmit={submitRevoke} className="stack-form">
          <p className="small muted">
            Deactivating this linked bank account stops new payout/reconciliation use by{' '}
            <strong>{revokeTarget?.companyName}</strong> and writes a permanent platform audit
            entry.
          </p>
          <TextField
            label="Reason for revocation"
            required
            placeholder="e.g. Compliance hold or mismatched mandate"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
          <div className="actions" style={{ justifyContent: 'flex-end' }}>
            <Button type="button" variant="secondary" onClick={() => setRevokeTarget(null)}>
              Cancel
            </Button>
            <Button type="submit" variant="danger" loading={busy}>
              Confirm revocation
            </Button>
          </div>
        </form>
      </Modal>
    </>
  );
}
