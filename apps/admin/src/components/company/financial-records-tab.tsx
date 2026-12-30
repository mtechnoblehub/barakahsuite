'use client';

import {
  Alert,
  Badge,
  Button,
  Card,
  EmptyState,
  formatNaira,
  Icon,
  Skeleton,
  StatusBadge,
  plainLabel,
} from '@barakah/ui';
import { useEffect, useState } from 'react';
import { ApiError, download, get } from '@/lib/api';

type FinancialRecordsResponse =
  | {
      consentGranted: false;
      companyName?: string;
      version: string | null;
      grantedAt: string | null;
      revokedAt: string | null;
    }
  | {
      consentGranted: true;
      companyName?: string;
      version: string | null;
      grantedAt: string | null;
      summary: {
        totalAssetsKobo: string;
        totalLiabilitiesKobo: string;
        totalEquityKobo: string;
        totalRevenueKobo: string;
        totalExpensesKobo: string;
        netIncomeKobo: string;
        invoiced_kobo?: string;
        invoice_count?: number;
        billed_kobo?: string;
        bill_count?: number;
        receipts_kobo?: string;
        expenses_kobo?: string;
        customers_count?: number;
        suppliers_count?: number;
        assets?: { asset_count: number; total_cost_kobo: string; total_nbv_kobo: string };
        inventory?: {
          stocked_item_count: number;
          warehouse_count: number;
          total_quantity_milli: string;
          total_value_kobo: string;
          catalog_item_count: number;
        };
      };
      trialBalance: Array<{
        code: string;
        name: string;
        type: string;
        debit_kobo: string;
        credit_kobo: string;
      }>;
      bankAccounts: Array<{
        id: string;
        name: string;
        bank_name: string | null;
        currency: string;
        is_active: boolean;
        balance_kobo: string;
      }>;
      fixedAssets?: Array<{
        id: string;
        code: string;
        name: string;
        category_name: string | null;
        purchase_date: string;
        purchase_cost_kobo: string;
        accumulated_depreciation_kobo: string;
        nbv_kobo: string;
        status: string;
      }>;
      inventoryItems?: Array<{
        item_id: string;
        item_name: string;
        sku: string | null;
        unit: string | null;
        warehouse_id: string;
        warehouse_name: string;
        quantity_milli: string;
        avg_cost_kobo: string;
        value_kobo: string;
      }>;
      invoices: Array<{
        id: string;
        number: string | null;
        issue_date: string;
        status: string;
        total: string;
        customer_name: string | null;
      }>;
      bills: Array<{
        id: string;
        number: string | null;
        bill_date: string;
        status: string;
        total: string;
        supplier_name: string | null;
      }>;
      receipts: Array<{
        id: string;
        number: string | null;
        received_date: string;
        method: string;
        amount: string;
        customer_name: string | null;
      }>;
      journals: Array<{
        id: string;
        entry_no: string | null;
        entry_date: string;
        description: string | null;
        source_type: string | null;
        total_debit: string;
      }>;
      payrollRuns: Array<{
        id: string;
        period_year: number;
        period_month: number;
        status: string;
        total_gross_kobo: string;
        total_net_kobo: string;
      }>;
    };

function formatQty(milli: string) {
  const v = BigInt(milli || '0');
  const neg = v < 0n ? '-' : '';
  const abs = v < 0n ? -v : v;
  const frac = (abs % 1000n).toString().padStart(3, '0').replace(/0+$/, '');
  return `${neg}${(abs / 1000n).toLocaleString()}${frac ? `.${frac}` : ''}`;
}

export function FinancialRecordsTab({ companyId }: { companyId: string }) {
  const [data, setData] = useState<FinancialRecordsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);

  useEffect(() => {
    setData(null);
    setError(null);
    get<FinancialRecordsResponse>(`/admin/companies/${companyId}/financial-records`)
      .then(setData)
      .catch((e: ApiError) => setError(e.message));
  }, [companyId]);

  if (error) return <Alert tone="danger">{error}</Alert>;
  if (!data) return <Skeleton lines={8} />;

  if (!data.consentGranted) {
    return (
      <Card title="Financial Records (Customer-Controlled)">
        <EmptyState icon="lock" title="Financial records are private">
          This business has not accepted the Funding Terms &amp; Conditions data-sharing consent
          {data.revokedAt
            ? ` (consent was revoked on ${new Date(data.revokedAt).toLocaleDateString()})`
            : ''}
          . Financial records become visible here automatically when the customer accepts the Terms
          &amp; Conditions while applying for funding.
        </EmptyState>
      </Card>
    );
  }

  const {
    summary,
    bankAccounts,
    trialBalance,
    fixedAssets = [],
    inventoryItems = [],
    invoices,
    bills,
    receipts,
    journals,
    payrollRuns,
  } = data;

  const handleDownloadCsv = async () => {
    setExporting(true);
    try {
      const slug = (data.companyName || companyId.slice(0, 8))
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 40);
      await download(
        `/admin/companies/${companyId}/financial-records/export.csv`,
        `financial-report-${slug}.csv`,
      );
    } finally {
      setExporting(false);
    }
  };

  return (
    <div style={{ display: 'grid', gap: 16 }}>
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
        }}
      >
        <div style={{ flex: '1 1 360px' }}>
          <Alert tone="success">
            <strong>Customer Consent Active</strong>
            {data.grantedAt ? ` · Granted ${new Date(data.grantedAt).toLocaleString()}` : ''}
            {data.version ? ` · Terms ${data.version}` : ''} — All views and exports of this
            business&apos;s financial records are recorded in the platform audit log.
          </Alert>
        </div>
        <div className="actions">
          <Button variant="secondary" loading={exporting} onClick={() => void handleDownloadCsv()}>
            <Icon name="download" size="sm" /> Download report (CSV)
          </Button>
          <Button variant="secondary" onClick={() => window.print()}>
            <Icon name="printer" size="sm" /> Print / Save PDF
          </Button>
        </div>
      </div>

      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(175px, 1fr))',
          gap: 12,
        }}
      >
        <Card>
          <div className="small muted">Total Revenue</div>
          <div style={{ fontSize: '1.3rem', fontWeight: 700, marginTop: 4 }}>
            {formatNaira(summary.totalRevenueKobo)}
          </div>
        </Card>
        <Card>
          <div className="small muted">Total Expenses</div>
          <div style={{ fontSize: '1.3rem', fontWeight: 700, marginTop: 4 }}>
            {formatNaira(summary.totalExpensesKobo)}
          </div>
        </Card>
        <Card>
          <div className="small muted">Net Income</div>
          <div style={{ fontSize: '1.3rem', fontWeight: 700, marginTop: 4 }}>
            {formatNaira(summary.netIncomeKobo)}
          </div>
        </Card>
        <Card>
          <div className="small muted">Total Assets</div>
          <div style={{ fontSize: '1.3rem', fontWeight: 700, marginTop: 4 }}>
            {formatNaira(summary.totalAssetsKobo)}
          </div>
        </Card>
        <Card>
          <div className="small muted">Total Liabilities</div>
          <div style={{ fontSize: '1.3rem', fontWeight: 700, marginTop: 4 }}>
            {formatNaira(summary.totalLiabilitiesKobo)}
          </div>
        </Card>
        <Card>
          <div className="small muted">Inventory Valuation</div>
          <div style={{ fontSize: '1.3rem', fontWeight: 700, marginTop: 4 }}>
            {formatNaira(summary.inventory?.total_value_kobo ?? '0')}
          </div>
          <div className="small muted">
            {summary.inventory?.stocked_item_count ?? 0} stocked SKUs ·{' '}
            {summary.inventory?.warehouse_count ?? 0}{' '}
            {(summary.inventory?.warehouse_count ?? 0) === 1 ? 'warehouse' : 'warehouses'}
          </div>
        </Card>
        <Card>
          <div className="small muted">Fixed Assets (NBV)</div>
          <div style={{ fontSize: '1.3rem', fontWeight: 700, marginTop: 4 }}>
            {formatNaira(summary.assets?.total_nbv_kobo ?? '0')}
          </div>
          <div className="small muted">
            {summary.assets?.asset_count ?? 0} active · Cost{' '}
            {formatNaira(summary.assets?.total_cost_kobo ?? '0')}
          </div>
        </Card>
        <Card>
          <div className="small muted">Invoices / Bills</div>
          <div style={{ fontSize: '1.3rem', fontWeight: 700, marginTop: 4 }}>
            {summary.invoice_count ?? 0} / {summary.bill_count ?? 0}
          </div>
          <div className="small muted">Receipts: {formatNaira(summary.receipts_kobo ?? '0')}</div>
        </Card>
      </div>

      <Card title="Cash & Bank Accounts">
        {bankAccounts.length === 0 ? (
          <EmptyState icon="landmark" title="No bank accounts recorded" />
        ) : (
          <div className="table-wrap stack">
            <table className="table">
              <thead>
                <tr>
                  <th>Account</th>
                  <th>Bank</th>
                  <th>Status</th>
                  <th className="num-col">Ledger Balance</th>
                </tr>
              </thead>
              <tbody>
                {bankAccounts.map((b) => (
                  <tr key={b.id}>
                    <td>
                      <strong>{b.name}</strong>
                    </td>
                    <td>{b.bank_name ?? '—'}</td>
                    <td>
                      <Badge tone={b.is_active ? 'success' : 'neutral'}>
                        {b.is_active ? 'Active' : 'Inactive'}
                      </Badge>
                    </td>
                    <td className="num num-col">{formatNaira(b.balance_kobo)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Card title="Inventory & Stock Valuation">
        {inventoryItems.length === 0 ? (
          <EmptyState
            icon="package"
            title="No inventory stock on hand"
            children={
              summary.inventory?.catalog_item_count
                ? `${summary.inventory.catalog_item_count} active catalog items exist, with zero tracked stock balances.`
                : 'No tracked inventory balances have been recorded for this business.'
            }
          />
        ) : (
          <div className="table-wrap stack">
            <table className="table">
              <thead>
                <tr>
                  <th>Item</th>
                  <th>Warehouse</th>
                  <th className="num-col">Qty on Hand</th>
                  <th className="num-col">Avg Unit Cost</th>
                  <th className="num-col">Valuation</th>
                </tr>
              </thead>
              <tbody>
                {inventoryItems.map((inv) => (
                  <tr key={`${inv.item_id}-${inv.warehouse_id}`}>
                    <td>
                      <strong>{inv.item_name}</strong>
                      {inv.sku && <div className="small muted">SKU: {inv.sku}</div>}
                    </td>
                    <td>{inv.warehouse_name}</td>
                    <td className="num num-col">
                      {formatQty(inv.quantity_milli)}
                      {inv.unit ? ` ${inv.unit}` : ''}
                    </td>
                    <td className="num num-col">{formatNaira(inv.avg_cost_kobo)}</td>
                    <td className="num num-col">
                      <strong>{formatNaira(inv.value_kobo)}</strong>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Card title="Fixed Assets Register">
        {fixedAssets.length === 0 ? (
          <EmptyState icon="building" title="No fixed assets recorded" />
        ) : (
          <div className="table-wrap stack">
            <table className="table">
              <thead>
                <tr>
                  <th>Asset</th>
                  <th>Category</th>
                  <th>Purchased</th>
                  <th>Status</th>
                  <th className="num-col">Cost</th>
                  <th className="num-col">Net Book Value</th>
                </tr>
              </thead>
              <tbody>
                {fixedAssets.map((fa) => (
                  <tr key={fa.id}>
                    <td>
                      <strong>{fa.name}</strong>
                      <div className="small muted">{fa.code}</div>
                    </td>
                    <td>{fa.category_name ?? '—'}</td>
                    <td className="num">{fa.purchase_date}</td>
                    <td>
                      <StatusBadge status={fa.status} />
                    </td>
                    <td className="num num-col">{formatNaira(fa.purchase_cost_kobo)}</td>
                    <td className="num num-col">
                      <strong>{formatNaira(fa.nbv_kobo)}</strong>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Card title="Trial Balance (Posted Ledger Accounts)">
        {trialBalance.length === 0 ? (
          <EmptyState icon="file-text" title="No posted ledger balances yet" />
        ) : (
          <div className="table-wrap stack">
            <table className="table">
              <thead>
                <tr>
                  <th>Code</th>
                  <th>Account</th>
                  <th>Type</th>
                  <th className="num-col">Debit</th>
                  <th className="num-col">Credit</th>
                </tr>
              </thead>
              <tbody>
                {trialBalance.map((a) => (
                  <tr key={a.code}>
                    <td>
                      <code>{a.code}</code>
                    </td>
                    <td>{a.name}</td>
                    <td style={{ textTransform: 'capitalize' }}>{plainLabel(a.type)}</td>
                    <td className="num num-col">{formatNaira(a.debit_kobo)}</td>
                    <td className="num num-col">{formatNaira(a.credit_kobo)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(340px, 1fr))',
          gap: 16,
        }}
      >
        <Card title="Recent Sales Invoices">
          {invoices.length === 0 ? (
            <EmptyState icon="file-text" title="No sales invoices" />
          ) : (
            <div className="table-wrap stack">
              <table className="table">
                <thead>
                  <tr>
                    <th>Invoice</th>
                    <th>Customer</th>
                    <th>Status</th>
                    <th className="num-col">Total</th>
                  </tr>
                </thead>
                <tbody>
                  {invoices.map((i) => (
                    <tr key={i.id}>
                      <td>
                        <strong>{i.number ?? 'Draft'}</strong>
                        <div className="small muted">{i.issue_date}</div>
                      </td>
                      <td>{i.customer_name ?? '—'}</td>
                      <td>
                        <StatusBadge status={i.status} />
                      </td>
                      <td className="num num-col">{formatNaira(i.total)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>

        <Card title="Recent Supplier Bills">
          {bills.length === 0 ? (
            <EmptyState icon="file-text" title="No supplier bills" />
          ) : (
            <div className="table-wrap stack">
              <table className="table">
                <thead>
                  <tr>
                    <th>Bill</th>
                    <th>Supplier</th>
                    <th>Status</th>
                    <th className="num-col">Total</th>
                  </tr>
                </thead>
                <tbody>
                  {bills.map((b) => (
                    <tr key={b.id}>
                      <td>
                        <strong>{b.number ?? 'Draft'}</strong>
                        <div className="small muted">{b.bill_date}</div>
                      </td>
                      <td>{b.supplier_name ?? '—'}</td>
                      <td>
                        <StatusBadge status={b.status} />
                      </td>
                      <td className="num num-col">{formatNaira(b.total)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      </div>

      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(340px, 1fr))',
          gap: 16,
        }}
      >
        <Card title="Recent Receipts">
          {receipts.length === 0 ? (
            <EmptyState icon="banknote" title="No receipts recorded" />
          ) : (
            <div className="table-wrap stack">
              <table className="table">
                <thead>
                  <tr>
                    <th>Receipt</th>
                    <th>Customer</th>
                    <th>Method</th>
                    <th className="num-col">Amount</th>
                  </tr>
                </thead>
                <tbody>
                  {receipts.map((r) => (
                    <tr key={r.id}>
                      <td>
                        <strong>{r.number ?? '—'}</strong>
                        <div className="small muted">{r.received_date}</div>
                      </td>
                      <td>{r.customer_name ?? '—'}</td>
                      <td style={{ textTransform: 'capitalize' }}>{plainLabel(r.method)}</td>
                      <td className="num num-col">{formatNaira(r.amount)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>

        <Card title="Recent Posted Journals">
          {journals.length === 0 ? (
            <EmptyState icon="file-text" title="No posted journal entries" />
          ) : (
            <div className="table-wrap stack">
              <table className="table">
                <thead>
                  <tr>
                    <th>Entry</th>
                    <th>Description</th>
                    <th className="num-col">Amount</th>
                  </tr>
                </thead>
                <tbody>
                  {journals.map((j) => (
                    <tr key={j.id}>
                      <td>
                        <strong>{j.entry_no ?? '—'}</strong>
                        <div className="small muted">{j.entry_date}</div>
                      </td>
                      <td className="small">{j.description ?? j.source_type ?? '—'}</td>
                      <td className="num num-col">{formatNaira(j.total_debit)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      </div>

      <Card title="Recent Payroll Runs">
        {payrollRuns.length === 0 ? (
          <EmptyState icon="users" title="No payroll runs recorded" />
        ) : (
          <div className="table-wrap stack">
            <table className="table">
              <thead>
                <tr>
                  <th>Period</th>
                  <th>Status</th>
                  <th className="num-col">Gross</th>
                  <th className="num-col">Net</th>
                </tr>
              </thead>
              <tbody>
                {payrollRuns.map((pr) => (
                  <tr key={pr.id}>
                    <td>
                      <strong>
                        {pr.period_year}-{String(pr.period_month).padStart(2, '0')}
                      </strong>
                    </td>
                    <td>
                      <StatusBadge status={pr.status} />
                    </td>
                    <td className="num num-col">{formatNaira(pr.total_gross_kobo)}</td>
                    <td className="num num-col">{formatNaira(pr.total_net_kobo)}</td>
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
