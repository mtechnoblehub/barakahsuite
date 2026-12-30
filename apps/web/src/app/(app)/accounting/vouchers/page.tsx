'use client';
import {
  VOUCHER_CATEGORIES,
  VOUCHER_CATEGORY_KEYS,
  type VoucherCategory,
} from '@barakah/contracts';
import { Alert, Badge, Button, Card, EmptyState, Money, PageHead, Skeleton } from '@barakah/ui';
import { useState } from 'react';
import { apiFile, saveFile } from '@/lib/api';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';

interface VoucherItem {
  entryId: string;
  entryNo: number;
  voucherNumber: string;
  date: string;
  journalType: string;
  journalTypeLabel: string;
  category: VoucherCategory;
  categoryLabel: string;
  memo: string;
  totalKobo: string;
  postedBy: string | null;
}

interface OciResponse {
  from: string;
  to: string;
  frameworkLabel: string;
  netProfitKobo: string;
  otherComprehensiveIncome: Array<{ code: string; name: string; amountKobo: string }>;
  totalOciKobo: string;
  totalComprehensiveIncomeKobo: string;
}

export default function VouchersWorkspacePage() {
  const { can } = useSession();
  const allowed = can('accounting:journal:read');
  const canReports = can('reports:report:read');
  const [category, setCategory] = useState<string>('');
  const [downloading, setDownloading] = useState<string | null>(null);

  const path = `/accounting/vouchers${category ? `?category=${category}` : ''}`;
  const q = useApi<{ vouchers: VoucherItem[] }>(path, undefined, { enabled: allowed });
  const ociQ = useApi<OciResponse>('/accounting/reports/oci', undefined, { enabled: canReports });

  if (!allowed) {
    return <Alert tone="warning">You do not have permission to view accounting vouchers.</Alert>;
  }

  return (
    <>
      <PageHead
        title="Voucher workspace & OCI"
        sub="Filter posted Receipt, Payment, Contra, Journal, Revaluation, Write-off and Closing vouchers with printable PDF evidence alongside Total Comprehensive Income (OCI)."
      />

      {ociQ.data && (
        <Card title={`Total Comprehensive Income (${ociQ.data.from} to ${ociQ.data.to})`}>
          <div className="muted small" style={{ marginBottom: '0.5rem' }}>
            Framework: {ociQ.data.frameworkLabel}
          </div>
          <div className="row small" style={{ gap: '1.5rem', flexWrap: 'wrap' }}>
            <span>
              Net profit/loss:{' '}
              <strong>
                <Money kobo={ociQ.data.netProfitKobo} />
              </strong>
            </span>
            <span>
              Other comprehensive income (OCI):{' '}
              <strong>
                <Money kobo={ociQ.data.totalOciKobo} />
              </strong>
            </span>
            <span>
              Total comprehensive income:{' '}
              <strong>
                <Money kobo={ociQ.data.totalComprehensiveIncomeKobo} />
              </strong>
            </span>
          </div>
        </Card>
      )}

      <div className="row stack" style={{ margin: '1rem 0' }}>
        <select
          className="input"
          aria-label="Filter by voucher category"
          value={category}
          onChange={(e) => setCategory(e.target.value)}
        >
          <option value="">All voucher categories</option>
          {VOUCHER_CATEGORY_KEYS.map((k) => (
            <option key={k} value={k}>
              {VOUCHER_CATEGORIES[k]}
            </option>
          ))}
        </select>
      </div>

      {q.isPending ? (
        <Skeleton lines={5} />
      ) : q.isError ? (
        <Alert tone="danger">{q.error.message}</Alert>
      ) : q.data.vouchers.length === 0 ? (
        <EmptyState title="No posted vouchers found">
          Posted general ledger entries appear here automatically as printable vouchers.
        </EmptyState>
      ) : (
        <div
          className="table-wrap stack"
          tabIndex={0}
          role="region"
          aria-label="Accounting vouchers"
        >
          <table className="table">
            <thead>
              <tr>
                <th>Voucher</th>
                <th>Date</th>
                <th>Category &amp; Type</th>
                <th>Narration</th>
                <th className="num-col">Amount</th>
                <th>
                  <span className="visually-hidden">PDF</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {q.data.vouchers.map((v) => (
                <tr key={v.entryId}>
                  <td>
                    <strong>{v.voucherNumber}</strong>
                    {v.postedBy && <div className="muted small">{v.postedBy}</div>}
                  </td>
                  <td>{v.date}</td>
                  <td>
                    <Badge tone="info">{v.categoryLabel}</Badge>
                    <div className="muted small">
                      {v.journalType} · {v.journalTypeLabel}
                    </div>
                  </td>
                  <td>{v.memo}</td>
                  <td className="num-col">
                    <Money kobo={v.totalKobo} />
                  </td>
                  <td>
                    <Button
                      small
                      variant="secondary"
                      loading={downloading === v.entryId}
                      onClick={() => {
                        setDownloading(v.entryId);
                        void apiFile(`/accounting/vouchers/${v.entryId}/pdf`)
                          .then((f) => saveFile(f.blob, f.fileName))
                          .finally(() => setDownloading(null));
                      }}
                    >
                      PDF
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
