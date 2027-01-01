'use client';
import {
  VOUCHER_CATEGORIES,
  VOUCHER_CATEGORY_KEYS,
  type VoucherCategory,
} from '@barakah/contracts';
import { Alert, Badge, Button, Card, EmptyState, Money, PageHead, Skeleton } from '@barakah/ui';
import Link from 'next/link';
import { useState } from 'react';
import { showDate } from '@/lib/invoice-form';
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
  const draftsQ = useApi<{
    journals: Array<{
      id: string;
      number: string;
      entryDate: string;
      memo: string;
      status: string;
      total: string;
    }>;
  }>('/accounting/journals?status=draft', undefined, { enabled: allowed });
  const ociQ = useApi<OciResponse>('/accounting/reports/oci', undefined, { enabled: canReports });

  if (!allowed) {
    return <Alert tone="warning">You do not have permission to view accounting vouchers.</Alert>;
  }

  return (
    <>
      <PageHead
        title="Voucher Workspace"
        sub="Create, review, approve, and print all 10 voucher categories (receipt, payment, contra, journal, credit/debit, petty cash, revaluation, write-off, close, opening)."
        actions={
          <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
            {can('accounting:journal:create') && (
              <Link href="/accounting/journals/new">
                <Button small>New journal voucher</Button>
              </Link>
            )}
            {can('accounting:payment:create') && (
              <Link href="/accounting/receipts/new">
                <Button small variant="secondary">
                  Receipt voucher
                </Button>
              </Link>
            )}
            {can('accounting:payment:create') && (
              <Link href="/accounting/supplier-payments/new">
                <Button small variant="secondary">
                  Payment voucher
                </Button>
              </Link>
            )}
            {can('accounting:payment:create') && (
              <Link href="/accounting/petty-cash">
                <Button small variant="secondary">
                  Petty cash voucher
                </Button>
              </Link>
            )}
            {can('accounting:payment:create') && (
              <Link href="/banking/transfers">
                <Button small variant="secondary">
                  Contra voucher
                </Button>
              </Link>
            )}
          </div>
        }
      />

      {(draftsQ.data?.journals?.length ?? 0) > 0 && (
        <Card
          title={`Draft vouchers awaiting submission / approval (${draftsQ.data!.journals.length})`}
        >
          <ul className="list">
            {draftsQ.data!.journals.slice(0, 10).map((j) => (
              <li key={j.id}>
                <span>
                  <Link href={`/accounting/journals/${j.id}`}>
                    <strong>{j.number}</strong>
                  </Link>{' '}
                  · {j.memo}
                  <span className="muted small" style={{ display: 'block' }}>
                    {showDate(j.entryDate)}
                  </span>
                </span>
                <span className="row" style={{ gap: 8, alignItems: 'center' }}>
                  <Money kobo={j.total} />
                  <Badge tone="warning">Draft</Badge>
                  <Link href={`/accounting/journals/${j.id}`}>
                    <Button small variant="secondary">
                      Review / submit
                    </Button>
                  </Link>
                </span>
              </li>
            ))}
          </ul>
        </Card>
      )}

      {ociQ.data && (
        <Card title={`Total income, ${showDate(ociQ.data.from)} to ${showDate(ociQ.data.to)}`}>
          <div className="muted small" style={{ marginBottom: '0.5rem' }}>
            Accounting framework: {ociQ.data.frameworkLabel}
          </div>
          <div className="row small" style={{ gap: '1.5rem', flexWrap: 'wrap' }}>
            <span>
              Profit or loss:{' '}
              <strong>
                <Money kobo={ociQ.data.netProfitKobo} />
              </strong>
            </span>
            <span>
              Changes in asset and currency values:{' '}
              <strong>
                <Money kobo={ociQ.data.totalOciKobo} />
              </strong>
            </span>
            <span>
              Total:{' '}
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
          Posted entries appear here as vouchers you can print.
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
                <th>Type</th>
                <th>Description</th>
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
                  <td>{showDate(v.date)}</td>
                  <td>
                    <Badge tone="info">{v.categoryLabel}</Badge>
                    <div className="muted small">{v.journalTypeLabel}</div>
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
