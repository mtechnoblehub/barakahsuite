'use client';
import {
  Alert,
  Badge,
  Button,
  Card,
  EmptyState,
  Money,
  PageHead,
  SelectField,
  Skeleton,
  TextField,
  plainLabel,
} from '@barakah/ui';
import Link from 'next/link';
import { useState } from 'react';
import { GeneralLedger } from '@/components/report-views';
import { apiFile, saveFile } from '@/lib/api';
import { lagosToday, showDate } from '@/lib/invoice-form';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';

interface GlHealthData {
  abnormalBalances: Array<{
    accountId: string;
    code: string;
    name: string;
    type: string;
    expectedSide: 'debit' | 'credit';
    actualSide: 'debit' | 'credit';
    balanceKobo: string;
    lastDate: string | null;
  }>;
  suspenseAccounts: Array<{
    accountId: string;
    code: string;
    name: string;
    balanceKobo: string;
    lastDate: string | null;
  }>;
  inactiveWithBalance: Array<{
    accountId: string;
    code: string;
    name: string;
    type: string;
    balanceKobo: string;
    lastDate: string | null;
  }>;
}

export default function GeneralLedgerPage() {
  const { can } = useSession();
  const today = lagosToday();
  const [tab, setTab] = useState<'ledger' | 'health'>('ledger');
  const [from, setFrom] = useState(`${today.slice(0, 4)}-01-01`);
  const [to, setTo] = useState(today);
  const [accountId, setAccountId] = useState('');
  const [exporting, setExporting] = useState(false);

  const allowed = can('reports:report:read') || can('accounting:journal:read');
  const accountsQ = useApi<{
    accounts: Array<{ id: string; code: string; name: string; type: string }>;
  }>('/accounting/reports/ledger-accounts', undefined, { enabled: allowed });

  const glPath = accountId
    ? `/accounting/reports/general-ledger/${accountId}?from=${from}&to=${to}`
    : `/accounting/reports/general-ledger?from=${from}&to=${to}`;
  const glQ = useApi<unknown>(glPath, undefined, { enabled: allowed && tab === 'ledger' });
  const healthQ = useApi<GlHealthData>('/accounting/reports/gl-health', undefined, {
    enabled: allowed,
  });

  if (!allowed) {
    return <Alert tone="warning">You do not have permission to view the General Ledger.</Alert>;
  }

  const totalAlerts =
    (healthQ.data?.abnormalBalances.length ?? 0) +
    (healthQ.data?.suspenseAccounts.length ?? 0) +
    (healthQ.data?.inactiveWithBalance.length ?? 0);

  async function download(fmt: 'pdf' | 'xlsx') {
    setExporting(true);
    try {
      const f = await apiFile(`${glPath}&format=${fmt}`);
      saveFile(f.blob, f.fileName);
    } finally {
      setExporting(false);
    }
  }

  return (
    <>
      <PageHead
        title="General Ledger"
        sub="Authoritative account statements with running balances, drill-down to source journals, and abnormal/suspense review."
        actions={
          <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
            <Button
              small
              variant={tab === 'ledger' ? 'primary' : 'secondary'}
              onClick={() => setTab('ledger')}
            >
              Account statements
            </Button>
            <Button
              small
              variant={tab === 'health' ? 'primary' : 'secondary'}
              onClick={() => setTab('health')}
            >
              Health & review {totalAlerts > 0 ? `(${totalAlerts})` : ''}
            </Button>
            {tab === 'ledger' && (
              <>
                <Button
                  small
                  variant="secondary"
                  loading={exporting}
                  onClick={() => void download('pdf')}
                >
                  PDF
                </Button>
                <Button
                  small
                  variant="secondary"
                  loading={exporting}
                  onClick={() => void download('xlsx')}
                >
                  Excel
                </Button>
              </>
            )}
          </div>
        }
      />

      {tab === 'ledger' ? (
        <>
          <Card title="Filter ledger">
            <div className="row" style={{ gap: 12, flexWrap: 'wrap', alignItems: 'flex-end' }}>
              <SelectField
                label="Account"
                value={accountId}
                onChange={(e) => setAccountId(e.target.value)}
              >
                <option value="">All active accounts</option>
                {(accountsQ.data?.accounts ?? []).map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.code} · {a.name}
                  </option>
                ))}
              </SelectField>
              <TextField
                label="From"
                type="date"
                value={from}
                onChange={(e) => setFrom(e.target.value)}
              />
              <TextField
                label="To"
                type="date"
                value={to}
                onChange={(e) => setTo(e.target.value)}
              />
            </div>
          </Card>

          <div className="stack">
            {glQ.isPending ? (
              <Skeleton lines={8} />
            ) : glQ.isError ? (
              <Alert tone="danger">{glQ.error.message}</Alert>
            ) : (
              <GeneralLedger d={glQ.data as Record<string, unknown>} from={from} />
            )}
          </div>
        </>
      ) : (
        <div className="stack">
          {healthQ.isPending ? (
            <Skeleton lines={6} />
          ) : healthQ.isError ? (
            <Alert tone="danger">{healthQ.error.message}</Alert>
          ) : (
            <>
              <Card title="Abnormal balances">
                <p className="muted small">
                  Active accounts carrying a balance opposite to their normal debit/credit side.
                </p>
                {healthQ.data.abnormalBalances.length === 0 ? (
                  <EmptyState title="No abnormal balances detected">
                    Every active account is on its expected normal balance side.
                  </EmptyState>
                ) : (
                  <div className="table-wrap" tabIndex={0}>
                    <table className="table">
                      <thead>
                        <tr>
                          <th>Account</th>
                          <th>Expected</th>
                          <th>Actual</th>
                          <th className="num-col">Balance</th>
                          <th>Last movement</th>
                        </tr>
                      </thead>
                      <tbody>
                        {healthQ.data.abnormalBalances.map((a) => (
                          <tr key={a.accountId}>
                            <td>
                              <Button
                                small
                                variant="secondary"
                                onClick={() => {
                                  setAccountId(a.accountId);
                                  setTab('ledger');
                                }}
                              >
                                {a.code} · {a.name}
                              </Button>
                            </td>
                            <td>{plainLabel(a.expectedSide)}</td>
                            <td>
                              <Badge tone="warning">{plainLabel(a.actualSide)}</Badge>
                            </td>
                            <td className="num-col">
                              <Money kobo={a.balanceKobo} />
                            </td>
                            <td>{a.lastDate ? showDate(a.lastDate) : '—'}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </Card>

              <Card title="Suspense & clearing accounts with open balances">
                {healthQ.data.suspenseAccounts.length === 0 ? (
                  <EmptyState title="All suspense & clearing accounts are zero">
                    No unallocated balances sitting in suspense or transit clearing.
                  </EmptyState>
                ) : (
                  <ul className="list">
                    {healthQ.data.suspenseAccounts.map((s) => (
                      <li key={s.accountId}>
                        <span>
                          <strong>
                            {s.code} · {s.name}
                          </strong>
                          {s.lastDate && (
                            <span className="muted small" style={{ display: 'block' }}>
                              Last movement {showDate(s.lastDate)}
                            </span>
                          )}
                        </span>
                        <span className="row" style={{ gap: 10, alignItems: 'center' }}>
                          <Money kobo={s.balanceKobo} />
                          <Link href="/accounting/unidentified-receipts">Review</Link>
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </Card>

              <Card title="Inactive accounts with non-zero balances">
                {healthQ.data.inactiveWithBalance.length === 0 ? (
                  <EmptyState title="No inactive accounts carry a balance">
                    All deactivated accounts have zero balances.
                  </EmptyState>
                ) : (
                  <ul className="list">
                    {healthQ.data.inactiveWithBalance.map((i) => (
                      <li key={i.accountId}>
                        <span>
                          <strong>
                            {i.code} · {i.name}
                          </strong>{' '}
                          <Badge tone="neutral">{plainLabel(i.type)}</Badge>
                        </span>
                        <Money kobo={i.balanceKobo} />
                      </li>
                    ))}
                  </ul>
                )}
              </Card>
            </>
          )}
        </div>
      )}
    </>
  );
}
