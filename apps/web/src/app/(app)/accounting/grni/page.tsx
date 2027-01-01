'use client';
import {
  Alert,
  Badge,
  Button,
  Card,
  EmptyState,
  Money,
  PageHead,
  Skeleton,
  Stat,
} from '@barakah/ui';
import Link from 'next/link';
import { useState } from 'react';
import { showDate } from '@/lib/invoice-form';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';

interface GrniItem {
  id: string;
  grnNo: string;
  poNo: string | null;
  supplierName: string;
  itemName: string;
  receivedDate: string;
  receivedQty: number;
  billedQty: number;
  unbilledQty: number;
  receivedValueKobo: string;
  billedValueKobo: string;
  unbilledValueKobo: string;
  ageDays: number;
  matched: boolean;
}

interface GrniResponse {
  items: GrniItem[];
  openCount: number;
  openTotalKobo: string;
  glGrniBalanceKobo: string;
  differenceKobo: string;
  agrees: boolean;
}

export default function GrniMatchPage() {
  const { can } = useSession();
  const [openOnly, setOpenOnly] = useState(true);
  const allowed = can('accounting:bill:read');

  const q = useApi<GrniResponse>('/accounting/reports/grni', undefined, { enabled: allowed });

  if (!allowed) {
    return (
      <Alert tone="warning">
        You do not have permission to view the GRNI & 3-Way Match schedule.
      </Alert>
    );
  }

  const rows = (q.data?.items ?? []).filter((x) => !openOnly || !x.matched);

  return (
    <>
      <PageHead
        title="GRNI & 3-Way Match"
        sub="Goods Received Not Invoiced (2110) schedule reconciling purchase orders, goods receipts, and supplier bills."
        actions={
          <div className="row" style={{ gap: 8 }}>
            <Link href="/accounting/bills/new">
              <Button small>Match with supplier bill</Button>
            </Link>
            <Link href="/procurement">
              <Button small variant="secondary">
                Procurement GRNs
              </Button>
            </Link>
          </div>
        }
      />

      {q.isPending ? (
        <Skeleton lines={6} />
      ) : q.isError ? (
        <Alert tone="danger">{q.error.message}</Alert>
      ) : (
        <>
          <Alert tone={q.data.agrees ? 'success' : 'danger'}>
            GRNI Control Reconciliation (2110 Goods Received Not Invoiced): Open schedule{' '}
            <strong>
              <Money kobo={q.data.openTotalKobo} />
            </strong>{' '}
            vs GL{' '}
            <strong>
              <Money kobo={q.data.glGrniBalanceKobo} />
            </strong>{' '}
            —{' '}
            {q.data.agrees ? (
              'Reconciled (difference ₦0.00)'
            ) : (
              <>
                Difference of <Money kobo={q.data.differenceKobo} />
              </>
            )}
          </Alert>

          <div className="stats stack">
            <Stat icon="package" label="Open GRNI lines" value={String(q.data.openCount)} />
            <Stat
              icon="receipt"
              label="Unbilled GRNI total"
              value={<Money kobo={q.data.openTotalKobo} />}
            />
            <Stat
              icon="landmark"
              label="GL 2110 balance"
              value={<Money kobo={q.data.glGrniBalanceKobo} />}
            />
          </div>

          <Card title="Received goods schedule">
            <div className="row" style={{ justifyContent: 'flex-end', marginBottom: 12 }}>
              <Button small variant="secondary" onClick={() => setOpenOnly((v) => !v)}>
                {openOnly ? 'Show matched too' : 'Open only'}
              </Button>
            </div>
            {rows.length === 0 ? (
              <EmptyState title="No unbilled goods receipts">
                Every posted goods receipt has been matched to a supplier bill.
              </EmptyState>
            ) : (
              <div className="table-wrap" tabIndex={0}>
                <table className="table">
                  <thead>
                    <tr>
                      <th>GRN / PO</th>
                      <th>Supplier</th>
                      <th>Item</th>
                      <th>Received</th>
                      <th>Age</th>
                      <th className="num-col">Rcvd / Billed qty</th>
                      <th className="num-col">Received value</th>
                      <th className="num-col">Unbilled GRNI</th>
                      <th>Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((r) => (
                      <tr key={r.id}>
                        <td>
                          <strong>{r.grnNo}</strong>
                          {r.poNo && <div className="muted small">PO {r.poNo}</div>}
                        </td>
                        <td>{r.supplierName}</td>
                        <td>{r.itemName}</td>
                        <td>{showDate(r.receivedDate)}</td>
                        <td>{r.matched ? '—' : `${r.ageDays}d`}</td>
                        <td className="num-col">
                          {r.receivedQty} / {r.billedQty}
                        </td>
                        <td className="num-col">
                          <Money kobo={r.receivedValueKobo} />
                        </td>
                        <td className="num-col">
                          <strong>
                            <Money kobo={r.unbilledValueKobo} />
                          </strong>
                        </td>
                        <td>
                          <Badge
                            tone={r.matched ? 'success' : r.ageDays > 30 ? 'danger' : 'warning'}
                          >
                            {r.matched ? 'Matched' : 'Open GRNI'}
                          </Badge>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        </>
      )}
    </>
  );
}
