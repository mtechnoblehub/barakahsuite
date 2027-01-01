'use client';
import {
  Alert,
  Badge,
  Button,
  Card,
  Money,
  PageHead,
  Skeleton,
  Stat,
  TextField,
  plainLabel,
  useToast,
} from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { lagosToday, showDate } from '@/lib/invoice-form';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';
import { useSubmit } from '@/lib/use-submit';

interface AccountingDashboardData {
  entity: {
    name: string;
    profile: string;
    framework: string;
    legalHold: boolean;
    taxRetentionYears: number;
  };
  period: { from: string; to: string };
  revenueKobo: string;
  expensesKobo: string;
  netProfitKobo: string;
  cashAndBankKobo: string;
  receivables: { totalKobo: string; overdueKobo: string; overdueCount: number };
  payables: { totalKobo: string; overdueKobo: string; overdueCount: number };
  funds: { restrictedKobo: string; unrestrictedKobo: string };
  controls: {
    pendingApprovals: number;
    openExceptions: number;
    highSeverityExceptions: number;
    unidentifiedReceiptsCount: number;
    unidentifiedReceiptsKobo: string;
    totalBankAccounts: number;
    overdueReconciliations: number;
  };
}

export default function AccountingDashboardPage() {
  const { can } = useSession();
  const toast = useToast();
  const qc = useQueryClient();
  const autoRun = useSubmit();
  const today = lagosToday();
  const [from, setFrom] = useState(`${today.slice(0, 4)}-01-01`);
  const [to, setTo] = useState(today);
  const allowed = can('accounting:journal:read');
  // The menu brings everyone here; people who only handle sales go on to the invoices.
  const router = useRouter();
  useEffect(() => {
    if (!allowed) router.replace('/accounting/invoices');
  }, [allowed, router]);

  const q = useApi<AccountingDashboardData>(
    `/accounting/reports/accounting-dashboard?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
    undefined,
    { enabled: allowed },
  );

  if (!allowed) return <Skeleton lines={6} />;

  return (
    <>
      <PageHead
        title="Accounting Dashboard"
        sub={
          q.data
            ? `${q.data.entity.name} · ${plainLabel(q.data.entity.profile)} · ${plainLabel(q.data.entity.framework)}`
            : 'Authoritative financial health, obligations, restricted funds, and control exceptions.'
        }
        actions={
          <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
            {can('accounting:journal:create') && (
              <Link href="/accounting/journals/new">
                <Button small>New journal</Button>
              </Link>
            )}
            <Link href="/accounting/general-ledger">
              <Button small variant="secondary">
                General ledger
              </Button>
            </Link>
            <Link href="/accounting/reconciliation">
              <Button small variant="secondary">
                Reconciliation
              </Button>
            </Link>
            {can('accounting:journal:approve') && (
              <Button
                small
                variant="secondary"
                loading={autoRun.pending}
                onClick={() =>
                  void autoRun.run(async () => {
                    const r = await api<{
                      recurringJournals: { created: number; posted: number };
                      recurringDocuments: { created: number; issued: number };
                      schedules: { posted: number; failed: number };
                    }>('/accounting/automation/run-due', { method: 'POST', body: {} });
                    await qc.invalidateQueries();
                    toast(
                      `Automations complete: ${r.recurringJournals.posted} journals, ${r.recurringDocuments.created} recurring docs, ${r.schedules.posted} schedule lines posted`,
                      'success',
                    );
                  })
                }
              >
                Run due automations
              </Button>
            )}
          </div>
        }
      />

      <Card title="Reporting period">
        <div className="row" style={{ gap: 12, flexWrap: 'wrap', alignItems: 'flex-end' }}>
          <TextField
            label="From"
            type="date"
            value={from}
            onChange={(e) => setFrom(e.target.value)}
          />
          <TextField label="To" type="date" value={to} onChange={(e) => setTo(e.target.value)} />
          {q.data && (
            <div className="row small" style={{ gap: 8, alignItems: 'center', paddingBottom: 8 }}>
              <Badge tone="neutral">Retention: {q.data.entity.taxRetentionYears} yrs</Badge>
              {q.data.entity.legalHold && <Badge tone="warning">Legal hold active</Badge>}
            </div>
          )}
        </div>
      </Card>

      {q.isPending ? (
        <Skeleton lines={6} />
      ) : q.isError ? (
        <Alert tone="danger">{q.error.message}</Alert>
      ) : (
        <>
          <div className="stats stack">
            <Stat icon="trending-up" label="Revenue" value={<Money kobo={q.data.revenueKobo} />} />
            <Stat icon="receipt" label="Expenses" value={<Money kobo={q.data.expensesKobo} />} />
            <Stat
              icon="scale"
              label="Net profit / loss"
              value={<Money kobo={q.data.netProfitKobo} />}
            />
            <Stat
              icon="banknote"
              label="Cash & bank"
              value={<Money kobo={q.data.cashAndBankKobo} />}
            />
          </div>

          <div className="stats stack">
            <Stat
              icon="arrow-down-left"
              label="Accounts receivable"
              value={<Money kobo={q.data.receivables.totalKobo} />}
              hint={
                q.data.receivables.overdueCount > 0
                  ? `${q.data.receivables.overdueCount} overdue`
                  : 'None overdue'
              }
            />
            <Stat
              icon="arrow-up-right"
              label="Accounts payable"
              value={<Money kobo={q.data.payables.totalKobo} />}
              hint={
                q.data.payables.overdueCount > 0
                  ? `${q.data.payables.overdueCount} overdue`
                  : 'None overdue'
              }
            />
            <Stat
              icon="lock"
              label="Restricted funds"
              value={<Money kobo={q.data.funds.restrictedKobo} />}
              hint="Ring-fenced from commercial cash"
            />
            <Stat
              icon="heart-handshake"
              label="Unrestricted funds"
              value={<Money kobo={q.data.funds.unrestrictedKobo} />}
            />
          </div>

          <div className="grid-2 stack">
            <Card title="Control & exception queue">
              <ul className="list">
                <li>
                  <span>
                    <strong>Posting exceptions</strong>
                    <span className="muted small" style={{ display: 'block' }}>
                      {q.data.controls.highSeverityExceptions > 0
                        ? `${q.data.controls.highSeverityExceptions} high severity`
                        : 'Failed automatic postings requiring attention'}
                    </span>
                  </span>
                  <Link href="/accounting/posting-exceptions">
                    <Badge tone={q.data.controls.openExceptions > 0 ? 'danger' : 'success'}>
                      {q.data.controls.openExceptions} open
                    </Badge>
                  </Link>
                </li>
                <li>
                  <span>
                    <strong>Pending approvals</strong>
                    <span className="muted small" style={{ display: 'block' }}>
                      Entries waiting for a second authorised approver
                    </span>
                  </span>
                  <Link href="/approvals">
                    <Badge tone={q.data.controls.pendingApprovals > 0 ? 'warning' : 'success'}>
                      {q.data.controls.pendingApprovals} waiting
                    </Badge>
                  </Link>
                </li>
                <li>
                  <span>
                    <strong>Unidentified receipts (2604)</strong>
                    <span className="muted small" style={{ display: 'block' }}>
                      Suspense receipts awaiting customer identification
                    </span>
                  </span>
                  <Link href="/accounting/unidentified-receipts">
                    <Badge
                      tone={q.data.controls.unidentifiedReceiptsCount > 0 ? 'warning' : 'success'}
                    >
                      {q.data.controls.unidentifiedReceiptsCount} ·{' '}
                      <Money kobo={q.data.controls.unidentifiedReceiptsKobo} />
                    </Badge>
                  </Link>
                </li>
                <li>
                  <span>
                    <strong>Bank reconciliations overdue</strong>
                    <span className="muted small" style={{ display: 'block' }}>
                      {q.data.controls.totalBankAccounts} active bank account(s)
                    </span>
                  </span>
                  <Link href="/banking/accounts">
                    <Badge
                      tone={q.data.controls.overdueReconciliations > 0 ? 'warning' : 'success'}
                    >
                      {q.data.controls.overdueReconciliations} overdue
                    </Badge>
                  </Link>
                </li>
              </ul>
            </Card>

            <Card title="Quick workspaces">
              <ul className="list">
                <li>
                  <span>Accounts Receivable Dashboard</span>
                  <Link href="/accounting/receivables">Open</Link>
                </li>
                <li>
                  <span>Accounts Payable Dashboard</span>
                  <Link href="/accounting/payables">Open</Link>
                </li>
                <li>
                  <span>GRNI & 3-Way Match</span>
                  <Link href="/accounting/grni">Open</Link>
                </li>
                <li>
                  <span>Voucher Workspace</span>
                  <Link href="/accounting/vouchers">Open</Link>
                </li>
                <li>
                  <span>Financial Statements & Trial Balance</span>
                  <Link href="/accounting/reports?r=trial-balance">Open</Link>
                </li>
                <li>
                  <span>Period Close & Fiscal Years ({showDate(q.data.period.to)})</span>
                  <Link href="/accounting/fiscal-years">Open</Link>
                </li>
              </ul>
            </Card>
          </div>
        </>
      )}
    </>
  );
}
