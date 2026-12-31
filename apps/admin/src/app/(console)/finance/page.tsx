'use client';

import {
  Alert,
  Badge,
  Button,
  Card,
  EmptyState,
  formatNaira,
  PageHead,
  SelectField,
  Icon,
  Skeleton,
  Stat,
  StatusBadge,
  TextField,
  useToast,
} from '@barakah/ui';
import Link from 'next/link';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { CompanySelect } from '@/components/company-select';
import { SectionTabs, Toolbar } from '@/components/console';
import { act, ApiError, download, get, qs } from '@/lib/api';

interface SettlementRow {
  settlementId: string;
  tenantId: string;
  companyName: string;
  invoiceNumber: string | null;
  billingPeriod: string | null;
  kind: string | null;
  planKey: string;
  planVersion: number;
  amountPaidKobo: string;
  partnerAmountKobo: string;
  netAmountKobo: string;
  partnerId?: string | null;
  partnerName?: string | null;
  referralCode: string | null;
  paidAt: string;
  provider: string | null;
  method: string | null;
  integrityOk: boolean;
}

interface SettlementReport {
  period: { year: number; month: number };
  batch: {
    id: string;
    status: string;
    notes: string | null;
    approvedAt: string | null;
    approvedBy: string | null;
  } | null;
  totals: {
    paymentCount: number;
    grossAmountKobo: string;
    refundsKobo: string;
    partnerAmountKobo: string;
    netAmountKobo: string;
    anomaliesCount: number;
  };
  anomalies: Array<{ settlementId: string; invoiceNumber: string | null; reason: string }>;
  rows: SettlementRow[];
  /** money given back this month, whenever it was paid */
  adjustments: Array<{
    paymentId: string;
    companyName: string;
    invoiceNumber: string | null;
    refundedKobo: string;
    commissionReturnedKobo: string;
    netAmountKobo: string;
    at: string;
  }>;
}

interface CompanyFinance {
  readOnly: boolean;
  company: { id: string; name: string; status: string };
  subscription: {
    status: string;
    billing_period: string;
    plan_key: string;
    plan_name: string;
    version: number;
  } | null;
  billingTotals: {
    invoice_count: number;
    paid_invoice_count: number;
    total_paid_kobo: string;
    partner_share_kobo: string;
  };
  recentInvoices: Array<{
    id: string;
    number: string;
    kind: string;
    status: string;
    total: string;
    due_at: string;
    paid_at: string | null;
  }>;
  financingSummary: {
    active_count: number;
    total_repayable_kobo: string;
  };
}

interface TenantInvoicesPayload {
  readOnly: boolean;
  notice: string;
  summary: {
    salesCount: number;
    purchaseCount: number;
    receivablesKobo: string;
    payablesKobo: string;
  };
  salesInvoices: Array<{
    id: string;
    tenant_id: string;
    company_name: string;
    number: string | null;
    customer_name: string;
    issue_date: string;
    due_date: string;
    status: string;
    total: string;
    paid: string;
  }>;
  purchaseInvoices: Array<{
    id: string;
    tenant_id: string;
    company_name: string;
    number: string | null;
    supplier_name: string;
    bill_date: string;
    due_date: string;
    status: string;
    total: string;
    paid: string;
  }>;
}

interface VendorRevenuePayload {
  period: { year: number; month: number } | null;
  summary: {
    allTimePaidKobo: string;
    allTimePaidCount: number;
    periodPaidKobo: string;
    periodPaidCount: number;
    pendingKobo: string;
    pendingCount: number;
    failedCount: number;
    activeVendors: number;
    trialingVendors: number;
    graceVendors: number;
    expiredVendors: number;
    mrrKobo: string;
  };
  tiers: Array<{
    tier: string;
    name: string;
    monthlyPriceKobo: string;
    activeCount: number;
    trialingCount: number;
    paidCount: number;
    revenueKobo: string;
  }>;
  payments: Array<{
    id: string;
    tenantId: string;
    companyName: string;
    vendorName: string | null;
    vendorCode: string | null;
    tier: string;
    tierName: string;
    reference: string;
    providerRef: string | null;
    amountKobo: string;
    discountBps: number;
    payerEmail: string;
    status: string;
    note: string | null;
    createdAt: string;
    settledAt: string | null;
  }>;
}

export default function AdminFinancePage() {
  const toast = useToast();
  const now = new Date();
  const [year, setYear] = useState(String(now.getUTCFullYear()));
  const [month, setMonth] = useState(String(now.getUTCMonth() + 1));
  const [report, setReport] = useState<SettlementReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Read-only company finance inspector
  const [lookupId, setLookupId] = useState('');
  const [companyFin, setCompanyFin] = useState<CompanyFinance | null>(null);

  // Finance tabs
  const [finTab, setFinTab] = useState<'settlements' | 'vendorRevenue' | 'tenantInvoices'>(
    'settlements',
  );
  const [vrScope, setVrScope] = useState<'all' | 'month'>('all');
  const [vrStatus, setVrStatus] = useState('all');
  const [vrData, setVrData] = useState<VendorRevenuePayload | null>(null);
  const [vrError, setVrError] = useState<string | null>(null);
  const [tiTenantId, setTiTenantId] = useState('');
  const [tiInterval, setTiInterval] = useState('all');
  const [tiStatus, setTiStatus] = useState('all');
  const [tiFrom, setTiFrom] = useState('');
  const [tiTo, setTiTo] = useState('');
  const [tiData, setTiData] = useState<TenantInvoicesPayload | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await get<SettlementReport>(`/admin/finance/settlements${qs({ year, month })}`);
      setReport(res);
      setError(null);
    } catch (e) {
      setError(
        e instanceof ApiError && e.status === 403
          ? 'Your role cannot view finance and settlement figures.'
          : (e as Error).message,
      );
    }
  }, [year, month]);

  useEffect(() => {
    void load();
  }, [load]);

  async function approveMonth() {
    setBusy(true);
    try {
      await act('POST', '/admin/finance/settlements/approve', {
        year: Number(year),
        month: Number(month),
      });
      toast(`Settlement ${year}-${month.padStart(2, '0')} locked`, 'success');
      await load();
    } catch (e) {
      toast((e as Error).message, 'danger');
    } finally {
      setBusy(false);
    }
  }

  async function inspectCompany(e: FormEvent) {
    e.preventDefault();
    if (!lookupId.trim()) return;
    setBusy(true);
    try {
      const res = await get<CompanyFinance>(
        `/admin/finance/company/${encodeURIComponent(lookupId.trim())}`,
      );
      setCompanyFin(res);
      toast('Read-only finance inspection logged', 'info');
    } catch (err) {
      toast((err as Error).message, 'danger');
      setCompanyFin(null);
    } finally {
      setBusy(false);
    }
  }

  const loadTenantInvoices = useCallback(async () => {
    setBusy(true);
    try {
      const res = await get<TenantInvoicesPayload>(
        `/admin/finance/tenant-invoices${qs({
          tenantId: tiTenantId.trim() || undefined,
          interval: tiInterval,
          status: tiStatus,
          from: tiInterval === 'custom' ? tiFrom || undefined : undefined,
          to: tiInterval === 'custom' ? tiTo || undefined : undefined,
        })}`,
      );
      setTiData(res);
    } catch (err) {
      toast((err as Error).message, 'danger');
    } finally {
      setBusy(false);
    }
  }, [tiTenantId, tiInterval, tiStatus, tiFrom, tiTo, toast]);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const tab = params.get('tab');
    if (tab === 'vendorRevenue' || tab === 'tenantInvoices' || tab === 'settlements') {
      setFinTab(tab);
    }
  }, []);

  const loadVendorRevenue = useCallback(async () => {
    try {
      const res = await get<VendorRevenuePayload>(
        `/admin/finance/vendor-revenue${qs({
          year: vrScope === 'month' ? year : undefined,
          month: vrScope === 'month' ? month : undefined,
          status: vrStatus,
        })}`,
      );
      setVrData(res);
      setVrError(null);
    } catch (e) {
      setVrError(
        e instanceof ApiError && e.status === 403
          ? 'Your role cannot view vendor network revenue.'
          : (e as Error).message,
      );
    }
  }, [vrScope, year, month, vrStatus]);

  useEffect(() => {
    if (finTab === 'vendorRevenue') {
      void loadVendorRevenue();
    }
  }, [finTab, loadVendorRevenue]);

  useEffect(() => {
    if (finTab === 'tenantInvoices' && !tiData) {
      void loadTenantInvoices();
    }
  }, [finTab, tiData, loadTenantInvoices]);

  return (
    <>
      <PageHead
        title="Finance & Partner Settlement"
        sub="Monthly subscription revenue, vendor network revenue, partner revenue shares, price-integrity verification, and read-only company billing inspection."
      />

      <SectionTabs
        label="Finance view"
        value={finTab}
        onChange={setFinTab}
        items={[
          { key: 'settlements', label: 'SaaS & settlements', icon: 'landmark' },
          { key: 'vendorRevenue', label: 'Vendor network', icon: 'store' },
          { key: 'tenantInvoices', label: 'Tenant invoices', icon: 'receipt' },
        ]}
      />

      {finTab === 'vendorRevenue' && (
        <div style={{ display: 'grid', gap: 16 }}>
          <Toolbar label="Vendor revenue filters">
            <SelectField
              label="Range"
              value={vrScope}
              onChange={(e) => setVrScope(e.target.value as 'all' | 'month')}
            >
              <option value="all">All time</option>
              <option value="month">Selected month</option>
            </SelectField>
            {vrScope === 'month' && (
              <>
                <SelectField label="Month" value={month} onChange={(e) => setMonth(e.target.value)}>
                  {Array.from({ length: 12 }, (_, i) => (
                    <option key={i + 1} value={String(i + 1)}>
                      {new Date(Date.UTC(2026, i, 1)).toLocaleString('en-US', { month: 'long' })}
                    </option>
                  ))}
                </SelectField>
                <SelectField label="Year" value={year} onChange={(e) => setYear(e.target.value)}>
                  {Array.from({ length: now.getUTCFullYear() - 2023 }, (_, i) => 2025 + i).map(
                    (y) => (
                      <option key={y} value={String(y)}>
                        {y}
                      </option>
                    ),
                  )}
                </SelectField>
              </>
            )}
            <SelectField
              label="Payment status"
              value={vrStatus}
              onChange={(e) => setVrStatus(e.target.value)}
            >
              <option value="all">All statuses</option>
              <option value="paid">Paid</option>
              <option value="pending">Pending</option>
              <option value="failed">Failed</option>
              <option value="rejected">Rejected</option>
            </SelectField>
            <div className="toolbar-end">
              <Button variant="secondary" onClick={() => void loadVendorRevenue()}>
                Refresh
              </Button>
            </div>
          </Toolbar>

          {vrError && <Alert tone="danger">{vrError}</Alert>}

          {!vrData && !vrError ? (
            <Card>
              <Skeleton lines={5} />
            </Card>
          ) : vrData ? (
            <>
              <div className="metrics">
                <Stat
                  icon="wallet"
                  label="All-Time Vendor Revenue"
                  value={formatNaira(vrData.summary.allTimePaidKobo)}
                  hint={`${vrData.summary.allTimePaidCount.toLocaleString()} paid ${vrData.summary.allTimePaidCount === 1 ? 'payment' : 'payments'}`}
                />
                <Stat
                  icon="trending-up"
                  label={
                    vrScope === 'month'
                      ? `Revenue (${year}-${month.padStart(2, '0')})`
                      : 'Vendor MRR'
                  }
                  value={formatNaira(
                    vrScope === 'month' ? vrData.summary.periodPaidKobo : vrData.summary.mrrKobo,
                  )}
                  hint={
                    vrScope === 'month'
                      ? `${vrData.summary.periodPaidCount.toLocaleString()} paid in period`
                      : 'Active recurring vendor plans'
                  }
                />
                <Stat
                  icon="store"
                  label="Active Paid Vendors"
                  value={vrData.summary.activeVendors.toLocaleString()}
                  hint={`${vrData.summary.trialingVendors} trialing · ${vrData.summary.graceVendors} grace`}
                />
                <Stat
                  icon="clock"
                  label="Pending Payments"
                  value={formatNaira(vrData.summary.pendingKobo)}
                  hint={`${vrData.summary.pendingCount} pending · ${vrData.summary.failedCount} failed`}
                />
              </div>

              <Card title="Revenue by Vendor Tier">
                {vrData.tiers.length === 0 ? (
                  <EmptyState icon="store" title="No vendor tiers configured" />
                ) : (
                  <div className="table-wrap">
                    <table className="table">
                      <thead>
                        <tr>
                          <th>Tier</th>
                          <th className="num-col">Monthly price</th>
                          <th className="num-col">Active vendors</th>
                          <th className="num-col">Trialing</th>
                          <th className="num-col">Paid payments</th>
                          <th className="num-col">Revenue collected</th>
                        </tr>
                      </thead>
                      <tbody>
                        {vrData.tiers.map((t) => (
                          <tr key={t.tier}>
                            <td>
                              <strong>{t.name}</strong>{' '}
                              <span className="small muted">({t.tier})</span>
                            </td>
                            <td className="num-col money">{formatNaira(t.monthlyPriceKobo)}</td>
                            <td className="num-col num">{t.activeCount}</td>
                            <td className="num-col num">{t.trialingCount}</td>
                            <td className="num-col num">{t.paidCount}</td>
                            <td className="num-col money">
                              <strong>{formatNaira(t.revenueKobo)}</strong>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </Card>

              <Card title="Vendor Subscription Payments">
                {vrData.payments.length === 0 ? (
                  <EmptyState
                    icon="receipt"
                    title="No vendor payments yet"
                    children="Vendor subscription payments confirmed through the payment gateway will appear here."
                  />
                ) : (
                  <div className="table-wrap">
                    <table className="table">
                      <thead>
                        <tr>
                          <th>Date</th>
                          <th>Vendor / Company</th>
                          <th>Tier</th>
                          <th>Reference</th>
                          <th className="num-col">ERP discount</th>
                          <th>Status</th>
                          <th className="num-col">Amount</th>
                        </tr>
                      </thead>
                      <tbody>
                        {vrData.payments.map((p) => (
                          <tr key={p.id}>
                            <td className="num">
                              {new Date(p.settledAt ?? p.createdAt).toLocaleDateString('en-NG')}
                            </td>
                            <td>
                              <div>
                                <Link className="link" href={`/companies/${p.tenantId}`}>
                                  <strong>{p.vendorName || p.companyName}</strong>
                                </Link>
                              </div>
                              <div className="small muted">
                                {p.vendorCode ? `${p.vendorCode} · ` : ''}
                                {p.payerEmail}
                              </div>
                            </td>
                            <td>
                              <Badge tone="info">{p.tierName}</Badge>
                            </td>
                            <td className="mono small">
                              <div>{p.reference}</div>
                              {p.providerRef && <div className="muted">{p.providerRef}</div>}
                            </td>
                            <td className="num-col num">
                              {p.discountBps > 0 ? `${(p.discountBps / 100).toFixed(0)}%` : '—'}
                            </td>
                            <td>
                              <StatusBadge status={p.status} />
                              {p.note && <div className="small muted">{p.note}</div>}
                            </td>
                            <td className="num-col money">
                              <strong>{formatNaira(p.amountKobo)}</strong>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </Card>
            </>
          ) : null}
        </div>
      )}

      {finTab === 'settlements' && (
        <Toolbar label="Settlement period">
          <SelectField label="Month" value={month} onChange={(e) => setMonth(e.target.value)}>
            {Array.from({ length: 12 }, (_, i) => (
              <option key={i + 1} value={String(i + 1)}>
                {new Date(Date.UTC(2026, i, 1)).toLocaleString('en-US', { month: 'long' })}
              </option>
            ))}
          </SelectField>
          <SelectField label="Year" value={year} onChange={(e) => setYear(e.target.value)}>
            {Array.from({ length: now.getUTCFullYear() - 2023 }, (_, i) => 2025 + i).map((y) => (
              <option key={y} value={String(y)}>
                {y}
              </option>
            ))}
          </SelectField>
          <div className="toolbar-end">
            <Button
              variant="secondary"
              onClick={() =>
                download(
                  `/admin/finance/settlements/export.csv${qs({ year, month })}`,
                  `settlement-${year}-${month.padStart(2, '0')}.csv`,
                )
              }
            >
              <Icon name="download" size="sm" />
              Export CSV
            </Button>
            {report && !report.batch && (
              <Button loading={busy} onClick={approveMonth}>
                <Icon name="lock" size="sm" />
                Approve &amp; lock month
              </Button>
            )}
          </div>
        </Toolbar>
      )}

      {finTab === 'tenantInvoices' && (
        <div style={{ display: 'grid', gap: 16 }}>
          <Toolbar label="Tenant invoice filters" onSubmit={() => void loadTenantInvoices()}>
            <CompanySelect
              label="Company (optional)"
              value={tiTenantId}
              onChange={setTiTenantId}
              emptyLabel="All businesses"
            />
            <SelectField
              label="Interval"
              value={tiInterval}
              onChange={(e) => setTiInterval(e.target.value)}
            >
              <option value="all">All dates</option>
              <option value="today">Today</option>
              <option value="week">Last 7 days</option>
              <option value="month">This month</option>
              <option value="year">This year</option>
              <option value="custom">Choose a period</option>
            </SelectField>
            {tiInterval === 'custom' && (
              <>
                <TextField
                  label="From"
                  type="date"
                  value={tiFrom}
                  max={tiTo || undefined}
                  onChange={(e) => setTiFrom(e.target.value)}
                />
                <TextField
                  label="To"
                  type="date"
                  value={tiTo}
                  min={tiFrom || undefined}
                  onChange={(e) => setTiTo(e.target.value)}
                />
              </>
            )}
            <SelectField
              label="Status"
              value={tiStatus}
              onChange={(e) => setTiStatus(e.target.value)}
            >
              <option value="all">All statuses</option>
              <option value="draft">Draft</option>
              <option value="issued">Issued</option>
              <option value="posted">Posted</option>
              <option value="cancelled">Cancelled</option>
            </SelectField>
            <Button type="submit" loading={busy}>
              Load tenant invoices
            </Button>
          </Toolbar>

          {tiData && (
            <>
              <Alert tone="info">{tiData.notice}</Alert>
              <div className="metrics">
                <Stat
                  icon="file-text"
                  label="Sales Invoices"
                  value={String(tiData.summary.salesCount)}
                />
                <Stat
                  icon="file-text"
                  label="Purchase Bills"
                  value={String(tiData.summary.purchaseCount)}
                />
                <Stat
                  icon="file-text"
                  label="Issued Receivables"
                  value={formatNaira(tiData.summary.receivablesKobo)}
                />
                <Stat
                  icon="file-text"
                  label="Posted Payables"
                  value={formatNaira(tiData.summary.payablesKobo)}
                />
              </div>

              <Card title="Sales Invoices across Tenants">
                <div className="table-wrap stack">
                  <table className="table">
                    <thead>
                      <tr>
                        <th>Business</th>
                        <th>Number</th>
                        <th>Customer</th>
                        <th>Date</th>
                        <th className="num">Total</th>
                        <th className="num">Paid</th>
                        <th>Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      {tiData.salesInvoices.map((inv) => (
                        <tr key={inv.id}>
                          <td>{inv.company_name}</td>
                          <td>{inv.number ?? 'DRAFT'}</td>
                          <td>{inv.customer_name}</td>
                          <td>{inv.issue_date}</td>
                          <td className="num num-col">{formatNaira(inv.total)}</td>
                          <td className="num num-col">{formatNaira(inv.paid)}</td>
                          <td>
                            <StatusBadge status={inv.status} />
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </Card>

              <Card title="Purchase Bills across Tenants">
                <div className="table-wrap stack">
                  <table className="table">
                    <thead>
                      <tr>
                        <th>Business</th>
                        <th>Number</th>
                        <th>Supplier</th>
                        <th>Date</th>
                        <th className="num">Total</th>
                        <th className="num">Paid</th>
                        <th>Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      {tiData.purchaseInvoices.map((b) => (
                        <tr key={b.id}>
                          <td>{b.company_name}</td>
                          <td>{b.number ?? 'DRAFT'}</td>
                          <td>{b.supplier_name}</td>
                          <td>{b.bill_date}</td>
                          <td className="num num-col">{formatNaira(b.total)}</td>
                          <td className="num num-col">{formatNaira(b.paid)}</td>
                          <td>
                            <StatusBadge status={b.status} />
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </Card>
            </>
          )}
        </div>
      )}

      {finTab === 'settlements' && (
        <>
          {error && <Alert tone="danger">{error}</Alert>}
          {!report && !error && <Skeleton lines={6} />}

          {report && (
            <div style={{ display: 'grid', gap: 16 }}>
              {report.batch && (
                <Alert tone="success">
                  Settlement batch locked ({report.batch.status}) by{' '}
                  {report.batch.approvedBy ?? 'Staff'} on {report.batch.approvedAt?.slice(0, 10)}.
                </Alert>
              )}

              {report.anomalies.length > 0 && (
                <Alert tone="warning">
                  <strong>{report.anomalies.length} price-integrity notice(s)</strong> detected in
                  this period:{' '}
                  {report.anomalies
                    .map((a) => `${a.invoiceNumber ?? a.settlementId}: ${a.reason}`)
                    .join(' · ')}
                </Alert>
              )}

              <div className="metrics">
                <Stat
                  label="Payments settled"
                  icon="receipt"
                  value={String(report.totals.paymentCount)}
                />
                <Stat
                  label="Gross revenue"
                  icon="trending-up"
                  value={formatNaira(report.totals.grossAmountKobo)}
                />
                <Stat
                  label="Refunds"
                  icon="wallet"
                  value={formatNaira(report.totals.refundsKobo)}
                />
                <Stat
                  label="Partner commission"
                  icon="handshake"
                  chip="gold"
                  value={formatNaira(report.totals.partnerAmountKobo)}
                />
                <Stat
                  label="Platform net"
                  icon="landmark"
                  value={formatNaira(report.totals.netAmountKobo)}
                />
              </div>

              <Card title="Settlement Ledger">
                {report.rows.length === 0 ? (
                  <EmptyState icon="landmark" title="No settlements recorded in this period" />
                ) : (
                  <div className="table-wrap stack">
                    <table className="table">
                      <thead>
                        <tr>
                          <th>Company</th>
                          <th>Invoice &amp; Plan</th>
                          <th className="num-col">Paid</th>
                          <th className="num-col">Partner Commission</th>
                          <th className="num-col">Platform Net</th>
                          <th>Partner</th>
                          <th>Integrity</th>
                        </tr>
                      </thead>
                      <tbody>
                        {report.rows.map((r) => (
                          <tr key={r.settlementId}>
                            <td>
                              <strong>{r.companyName}</strong>
                              <div className="small muted">{r.paidAt.slice(0, 10)}</div>
                            </td>
                            <td>
                              <div>{r.invoiceNumber ?? 'Direct'}</div>
                              <div className="small muted">
                                {r.planKey} v{r.planVersion} ({r.billingPeriod ?? '—'})
                              </div>
                            </td>
                            <td className="num num-col">{formatNaira(r.amountPaidKobo)}</td>
                            <td className="num num-col">{formatNaira(r.partnerAmountKobo)}</td>
                            <td className="num num-col">{formatNaira(r.netAmountKobo)}</td>
                            <td>
                              {r.partnerName ? (
                                <Link className="link" href="/partners">
                                  <strong>{r.partnerName}</strong>
                                  {r.referralCode ? (
                                    <div className="small muted">{r.referralCode}</div>
                                  ) : null}
                                </Link>
                              ) : (
                                (r.referralCode ?? '—')
                              )}
                            </td>
                            <td>
                              {r.integrityOk ? (
                                <Badge tone="success">Verified</Badge>
                              ) : (
                                <Badge tone="warning">Check</Badge>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </Card>

              {report.adjustments.length > 0 && (
                <Card title="Refunds and commission taken back">
                  <p className="small muted">
                    These count in the month the money was returned, so earlier approved months do
                    not change.
                  </p>
                  <div className="table-wrap">
                    <table className="table">
                      <thead>
                        <tr>
                          <th>Company</th>
                          <th>Invoice</th>
                          <th className="num-col">Refunded</th>
                          <th className="num-col">Commission taken back</th>
                          <th className="num-col">Effect on platform net</th>
                        </tr>
                      </thead>
                      <tbody>
                        {report.adjustments.map((r) => (
                          <tr key={r.paymentId}>
                            <td>
                              <strong>{r.companyName}</strong>
                              <div className="small muted">{r.at.slice(0, 10)}</div>
                            </td>
                            <td>{r.invoiceNumber ?? '—'}</td>
                            <td className="num num-col">{formatNaira(r.refundedKobo)}</td>
                            <td className="num num-col">{formatNaira(r.commissionReturnedKobo)}</td>
                            <td className="num num-col">{formatNaira(r.netAmountKobo)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </Card>
              )}

              <Card title="Read-Only Company Finance Inspector">
                <p className="small muted">
                  Every inspection is recorded to the immutable platform audit log.
                </p>
                <form onSubmit={inspectCompany} className="form-row">
                  <CompanySelect label="Company" value={lookupId} onChange={setLookupId} required />
                  <Button type="submit" loading={busy}>
                    Inspect finance summary
                  </Button>
                </form>

                {companyFin && (
                  <div className="stack-form" style={{ display: 'grid', gap: 12 }}>
                    <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
                      <strong>{companyFin.company.name}</strong>
                      <StatusBadge status={companyFin.company.status} />
                      {companyFin.subscription && (
                        <Badge tone="info">
                          {companyFin.subscription.plan_name} v{companyFin.subscription.version} (
                          {companyFin.subscription.status})
                        </Badge>
                      )}
                    </div>
                    <div className="metrics">
                      <Stat
                        icon="file-text"
                        label="Invoices (Paid)"
                        value={`${companyFin.billingTotals.paid_invoice_count} / ${companyFin.billingTotals.invoice_count}`}
                      />
                      <Stat
                        icon="wallet"
                        label="Total Subscription Paid"
                        value={formatNaira(companyFin.billingTotals.total_paid_kobo)}
                      />
                      <Stat
                        icon="handshake"
                        label="Partner Commission"
                        value={formatNaira(companyFin.billingTotals.partner_share_kobo)}
                      />
                      <Stat
                        icon="hand-coins"
                        label="Active Financing"
                        value={`${companyFin.financingSummary.active_count} (${formatNaira(companyFin.financingSummary.total_repayable_kobo)})`}
                      />
                    </div>
                  </div>
                )}
              </Card>
            </div>
          )}
        </>
      )}
    </>
  );
}
