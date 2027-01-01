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
import { lagosToday } from '@/lib/invoice-form';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';

interface AgeingData {
  asOf: string;
  totals: {
    current: string;
    d1_30: string;
    d31_60: string;
    d61_90: string;
    over_90: string;
    total: string;
    unappliedCredit: string;
    net: string;
  };
  rows: Array<{
    contactId: string;
    name: string;
    current: string;
    d1_30: string;
    d31_60: string;
    d61_90: string;
    over_90: string;
    total: string;
    unappliedCredit: string;
    net: string;
  }>;
}

interface ControlChecksData {
  checks: Array<{ key: string; label: string; ledger: string; records: string; agrees: boolean }>;
}

interface GrniSummary {
  openCount: number;
  openTotalKobo: string;
  agrees: boolean;
}

export default function AccountsPayableDashboardPage() {
  const { can } = useSession();
  const today = lagosToday();
  const allowed = can('accounting:bill:read') || can('accounting:payment:read');

  const ageingQ = useApi<AgeingData>(
    `/accounting/reports/payables-ageing?asOf=${today}`,
    undefined,
    { enabled: allowed },
  );
  const grniQ = useApi<GrniSummary>('/accounting/reports/grni', undefined, {
    enabled: can('accounting:bill:read'),
  });
  const checksQ = useApi<ControlChecksData>('/accounting/control-checks', undefined, {
    enabled: can('accounting:journal:read'),
  });

  if (!allowed) {
    return <Alert tone="warning">You do not have permission to view Accounts Payable.</Alert>;
  }

  const apCheck = checksQ.data?.checks.find((c) => c.key === 'payables');
  const t = ageingQ.data?.totals;
  const overdueKobo = t
    ? (BigInt(t.d1_30) + BigInt(t.d31_60) + BigInt(t.d61_90) + BigInt(t.over_90)).toString()
    : '0';

  return (
    <>
      <PageHead
        title="Accounts Payable"
        sub="Supplier open bills, overdue ageing, supplier advances, GRNI clearing, retentions, and GL control reconciliation."
        actions={
          <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
            {can('accounting:bill:create') && (
              <Link href="/accounting/bills/new">
                <Button small>New bill</Button>
              </Link>
            )}
            {can('accounting:payment:create') && (
              <Link href="/accounting/supplier-payments/new">
                <Button small variant="secondary">
                  Record payment
                </Button>
              </Link>
            )}
            <Link href="/accounting/grni">
              <Button small variant="secondary">
                GRNI & 3-Way Match
              </Button>
            </Link>
            <Link href="/accounting/retention-payable">
              <Button small variant="secondary">
                Retention payable
              </Button>
            </Link>
          </div>
        }
      />

      {apCheck && (
        <Alert tone={apCheck.agrees ? 'success' : 'danger'}>
          GL Control Reconciliation (2101 Trade Payables): Subledger{' '}
          <strong>
            <Money kobo={apCheck.records} />
          </strong>{' '}
          vs General Ledger{' '}
          <strong>
            <Money kobo={apCheck.ledger} />
          </strong>{' '}
          — {apCheck.agrees ? 'Reconciled' : 'Difference detected, review Reconciliation screen.'}
        </Alert>
      )}

      {ageingQ.isPending ? (
        <Skeleton lines={6} />
      ) : ageingQ.isError ? (
        <Alert tone="danger">{ageingQ.error.message}</Alert>
      ) : (
        <>
          <div className="stats stack">
            <Stat icon="receipt" label="Gross payables" value={<Money kobo={t?.total ?? '0'} />} />
            <Stat icon="clock" label="Overdue" value={<Money kobo={overdueKobo} />} />
            <Stat
              icon="wallet"
              label="Unapplied payments / advances"
              value={<Money kobo={t?.unappliedCredit ?? '0'} />}
            />
            <Stat
              icon="package"
              label="GRNI (received, not billed)"
              value={<Money kobo={grniQ.data?.openTotalKobo ?? '0'} />}
              hint={grniQ.data ? `${grniQ.data.openCount} open receipt(s)` : undefined}
            />
          </div>

          <Card title="Supplier balances & ageing">
            <div className="row" style={{ justifyContent: 'flex-end', marginBottom: 12 }}>
              <Link href="/accounting/reports?r=payables-ageing">
                <Button small variant="secondary">
                  Full ageing report
                </Button>
              </Link>
            </div>
            {ageingQ.data.rows.length === 0 ? (
              <EmptyState title="No open supplier balances">
                Approved supplier bills and unapplied payments will appear here.
              </EmptyState>
            ) : (
              <div className="table-wrap" tabIndex={0} role="region" aria-label="Supplier ageing">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Supplier</th>
                      <th className="num-col">Current</th>
                      <th className="num-col">1–30d</th>
                      <th className="num-col">31–60d</th>
                      <th className="num-col">61–90d</th>
                      <th className="num-col">90+d</th>
                      <th className="num-col">Advances</th>
                      <th className="num-col">Net payable</th>
                    </tr>
                  </thead>
                  <tbody>
                    {ageingQ.data.rows.map((r) => {
                      const hasOverdue =
                        BigInt(r.d1_30) + BigInt(r.d31_60) + BigInt(r.d61_90) + BigInt(r.over_90) >
                        0n;
                      return (
                        <tr key={r.contactId}>
                          <td>
                            <Link href={`/accounting/suppliers/${r.contactId}`}>
                              <strong>{r.name}</strong>
                            </Link>{' '}
                            {hasOverdue && <Badge tone="warning">Overdue</Badge>}
                          </td>
                          <td className="num-col">
                            <Money kobo={r.current} />
                          </td>
                          <td className="num-col">
                            <Money kobo={r.d1_30} />
                          </td>
                          <td className="num-col">
                            <Money kobo={r.d31_60} />
                          </td>
                          <td className="num-col">
                            <Money kobo={r.d61_90} />
                          </td>
                          <td className="num-col">
                            <Money kobo={r.over_90} />
                          </td>
                          <td className="num-col">
                            <Money kobo={r.unappliedCredit} />
                          </td>
                          <td className="num-col">
                            <strong>
                              <Money kobo={r.net} />
                            </strong>
                          </td>
                        </tr>
                      );
                    })}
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
