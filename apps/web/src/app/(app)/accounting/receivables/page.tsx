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

export default function AccountsReceivableDashboardPage() {
  const { can } = useSession();
  const today = lagosToday();
  const allowed = can('accounting:invoice:read') || can('accounting:payment:read');

  const ageingQ = useApi<AgeingData>(
    `/accounting/reports/receivables-ageing?asOf=${today}`,
    undefined,
    { enabled: allowed },
  );
  const checksQ = useApi<ControlChecksData>('/accounting/control-checks', undefined, {
    enabled: can('accounting:journal:read'),
  });

  if (!allowed) {
    return <Alert tone="warning">You do not have permission to view Accounts Receivable.</Alert>;
  }

  const arCheck = checksQ.data?.checks.find((c) => c.key === 'receivables');
  const t = ageingQ.data?.totals;
  const overdueKobo = t
    ? (BigInt(t.d1_30) + BigInt(t.d31_60) + BigInt(t.d61_90) + BigInt(t.over_90)).toString()
    : '0';

  return (
    <>
      <PageHead
        title="Accounts Receivable"
        sub="Customer open items, overdue ageing, unapplied receipts, bad debt allowances, and GL control reconciliation."
        actions={
          <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
            {can('accounting:invoice:create') && (
              <Link href="/accounting/invoices/new">
                <Button small>New invoice</Button>
              </Link>
            )}
            {can('accounting:payment:create') && (
              <Link href="/accounting/receipts/new">
                <Button small variant="secondary">
                  Record receipt
                </Button>
              </Link>
            )}
            <Link href="/accounting/unidentified-receipts">
              <Button small variant="secondary">
                Unidentified receipts
              </Button>
            </Link>
            <Link href="/accounting/bad-debts">
              <Button small variant="secondary">
                Bad debts
              </Button>
            </Link>
            <Link href="/accounting/retention">
              <Button small variant="secondary">
                Retention
              </Button>
            </Link>
          </div>
        }
      />

      {arCheck && (
        <Alert tone={arCheck.agrees ? 'success' : 'danger'}>
          GL Control Reconciliation (1201 Trade Receivables): Subledger{' '}
          <strong>
            <Money kobo={arCheck.records} />
          </strong>{' '}
          vs General Ledger{' '}
          <strong>
            <Money kobo={arCheck.ledger} />
          </strong>{' '}
          — {arCheck.agrees ? 'Reconciled' : 'Difference detected, review Reconciliation screen.'}
        </Alert>
      )}

      {ageingQ.isPending ? (
        <Skeleton lines={6} />
      ) : ageingQ.isError ? (
        <Alert tone="danger">{ageingQ.error.message}</Alert>
      ) : (
        <>
          <div className="stats stack">
            <Stat
              icon="receipt"
              label="Gross receivables"
              value={<Money kobo={t?.total ?? '0'} />}
            />
            <Stat icon="clock" label="Overdue" value={<Money kobo={overdueKobo} />} />
            <Stat
              icon="wallet"
              label="Unapplied receipts / credits"
              value={<Money kobo={t?.unappliedCredit ?? '0'} />}
            />
            <Stat icon="scale" label="Net receivables" value={<Money kobo={t?.net ?? '0'} />} />
          </div>

          <Card title="Customer balances & ageing">
            <div className="row" style={{ justifyContent: 'flex-end', marginBottom: 12 }}>
              <Link href="/accounting/reports?r=receivables-ageing">
                <Button small variant="secondary">
                  Full ageing report
                </Button>
              </Link>
            </div>
            {ageingQ.data.rows.length === 0 ? (
              <EmptyState title="No open customer balances">
                Issued invoices and unapplied customer receipts will appear here.
              </EmptyState>
            ) : (
              <div className="table-wrap" tabIndex={0} role="region" aria-label="Customer ageing">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Customer</th>
                      <th className="num-col">Current</th>
                      <th className="num-col">1–30d</th>
                      <th className="num-col">31–60d</th>
                      <th className="num-col">61–90d</th>
                      <th className="num-col">90+d</th>
                      <th className="num-col">Credits</th>
                      <th className="num-col">Net due</th>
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
                            <Link href={`/accounting/customers/${r.contactId}`}>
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
