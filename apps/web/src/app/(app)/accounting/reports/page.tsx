'use client';
import { Alert, Button, Card, PageHead, SelectField, Skeleton, TextField } from '@barakah/ui';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { Suspense, useState } from 'react';
import {
  Ageing,
  GeneralLedger,
  SalesAnalytics,
  SalesByPerson,
  VatSummary,
} from '@/components/report-views';
import {
  BalanceSheet,
  CashFlow,
  ChangesInEquity,
  ledgerHref,
  ProfitAndLoss,
  StatementNotes,
  TrialBalance,
} from '@/components/statement-views';
import { SectionSelect } from '@/components/list-kit';
import { apiFile, saveFile } from '@/lib/api';
import { lagosToday } from '@/lib/invoice-form';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';
import { useSubmit } from '@/lib/use-submit';

type Kind = 'range' | 'asof';
const REPORTS: Array<{ key: string; label: string; path: string; kind: Kind; blurb: string }> = [
  {
    key: 'profit-and-loss',
    label: 'Profit and loss',
    path: '/accounting/reports/profit-and-loss',
    kind: 'range',
    blurb: 'What you earned and spent in a period.',
  },
  {
    key: 'balance-sheet',
    label: 'Balance sheet',
    path: '/accounting/reports/balance-sheet',
    kind: 'asof',
    blurb: 'What you own and owe on a date.',
  },
  {
    key: 'cash-flow',
    label: 'Cash flow',
    path: '/accounting/reports/cash-flow',
    kind: 'range',
    blurb: 'Where your cash came from and where it went: operating, investing and financing.',
  },
  {
    key: 'changes-in-equity',
    label: 'Changes in equity',
    path: '/accounting/reports/changes-in-equity',
    kind: 'range',
    blurb: 'What changed the owners’ share and each fund: profit, money added and money taken out.',
  },
  {
    key: 'notes',
    label: 'Notes',
    path: '/accounting/reports/notes',
    kind: 'range',
    blurb: 'What a reader needs to know about the statements, and the schedules behind them.',
  },
  {
    key: 'trial-balance',
    label: 'Trial balance',
    path: '/accounting/reports/trial-balance',
    kind: 'asof',
    blurb: 'Every account’s balance; debits equal credits.',
  },
  {
    key: 'general-ledger',
    label: 'General ledger',
    path: '/accounting/reports/general-ledger',
    kind: 'range',
    blurb: 'Every entry in your books, account by account, with a running balance.',
  },
  {
    key: 'vat-summary',
    label: 'Tax summary',
    path: '/accounting/reports/vat-summary',
    kind: 'range',
    blurb: 'VAT charged and paid, PAYE, pension, NHF and withholding tax, and what is due.',
  },
  {
    key: 'receivables-ageing',
    label: 'Receivables ageing',
    path: '/accounting/reports/receivables-ageing',
    kind: 'asof',
    blurb: 'Who owes you, and for how long.',
  },
  {
    key: 'payables-ageing',
    label: 'Payables ageing',
    path: '/accounting/reports/payables-ageing',
    kind: 'asof',
    blurb: 'Whom you owe, and for how long.',
  },
  {
    key: 'sales-analytics',
    label: 'Sales analytics',
    path: '/accounting/reports/sales-analytics',
    kind: 'range',
    blurb: 'Total sales, best and worst sellers, and profit after cost, for a period.',
  },
  {
    key: 'sales-by-person',
    label: 'Sales by sales person',
    path: '/accounting/reports/sales-by-person',
    kind: 'range',
    blurb: 'What each sales person sold and collected in a period, and what is still owed.',
  },
];

const EVERY = ['branchId', 'projectId', 'fundId', 'departmentId', 'contactId', 'currency'] as const;
/** What each statement can be narrowed to, compared with or split by. */
const OPTIONS: Record<string, readonly string[]> = {
  'profit-and-loss': ['compare', 'by', ...EVERY],
  'cash-flow': ['compare', 'method', 'branchId'],
  'balance-sheet': ['compareDate', 'branchId'],
  'trial-balance': ['view', 'category', 'compare', ...EVERY],
  'general-ledger': EVERY,
  'receivables-ageing': ['branchId', 'currency', 'bands'],
  'payables-ageing': ['branchId', 'currency', 'bands'],
};
interface Named {
  id: string;
  name: string;
}

function Reports() {
  const { can } = useSession();
  const sp = useSearchParams();
  const pick = sp.get('r') ?? 'profit-and-loss';
  const rep = REPORTS.find((r) => r.key === pick) ?? REPORTS[0]!;
  const [from, setFrom] = useState(sp.get('start') ?? '');
  const [to, setTo] = useState(sp.get('end') ?? '');
  const [asOf, setAsOf] = useState('');
  // The profit and loss can be read on the other basis for comparison. Blank follows the company's setting.
  const [basis, setBasis] = useState('');
  const [choice, setChoice] = useState<Record<string, string>>({});
  // the general ledger is every account, or the one chosen
  const [ledgerAccount, setLedgerAccount] = useState(sp.get('account') ?? '');
  const ledgerAccounts = useApi<{ accounts: Array<{ id: string; code: string; name: string }> }>(
    '/accounting/reports/ledger-accounts',
    undefined,
    { enabled: can('reports:report:read') && pick === 'general-ledger' },
  );
  const cash = rep.key === 'profit-and-loss' && basis === 'cash';
  // the cash basis is worked out from whole documents, which cannot be cut by branch, project or fund
  const offered = (OPTIONS[rep.key] ?? []).filter(
    (k) => !(cash && (EVERY as readonly string[]).includes(k)),
  );
  const filters = useApi<{
    branches: Named[];
    projects: Named[];
    funds: Named[];
    departments: Named[];
    contacts: Named[];
    currencies: string[];
  }>('/accounting/reports/filters', undefined, {
    enabled: can('reports:report:read') && offered.length > 0,
  });
  const chosen = Object.fromEntries(
    offered
      .filter((k) => choice[k] && !(k === 'compare' && choice.by && offered.includes('by')))
      .map((k) => [k === 'compareDate' ? 'compare' : k, choice[k]!]),
  );
  const path =
    rep.key === 'general-ledger' && ledgerAccount ? `${rep.path}/${ledgerAccount}` : rep.path;
  const query =
    rep.kind === 'range'
      ? { from, to, ...(rep.key === 'profit-and-loss' && basis ? { basis } : {}), ...chosen }
      : { asOf, ...(rep.key === 'trial-balance' ? { from } : {}), ...chosen };
  const q = useApi<Record<string, any>>(path, query, { enabled: can('reports:report:read') });
  const pickOne = (
    key: string,
    label: string,
    options: Array<[string, string]>,
    blank: string,
    disabled = false,
  ) =>
    offered.includes(key) &&
    options.length > 0 && (
      <SelectField
        label={label}
        value={choice[key] ?? ''}
        disabled={disabled}
        onChange={(e) => setChoice((c) => ({ ...c, [key]: e.target.value }))}
      >
        <option value="">{blank}</option>
        {options.map(([v, l]) => (
          <option key={v} value={v}>
            {l}
          </option>
        ))}
      </SelectField>
    );
  const names = (xs: Named[] | undefined) =>
    (xs ?? []).map((x): [string, string] => [x.id, x.name]);
  const exp = useSubmit();

  const here =
    rep.key === 'general-ledger' && ledgerAccount
      ? ledgerHref(ledgerAccount, from, to)
      : `/accounting/reports?r=${rep.key}`;

  if (!can('reports:report:read'))
    return <Alert tone="warning">You do not have permission to see reports. Ask the owner.</Alert>;
  const download = (format: 'xlsx' | 'pdf' | 'csv') =>
    void exp.run(async () => {
      const f = await apiFile(path, { query: { ...query, format } });
      saveFile(f.blob, f.fileName);
    });

  return (
    <>
      <PageHead
        title="Reports"
        sub="Every figure comes straight from the books. Export any report to Excel or PDF."
      />
      <nav className="subnav report-nav" aria-label="Reports">
        <SectionSelect
          label="Report"
          current={`/accounting/reports?r=${rep.key}`}
          groups={[
            {
              items: REPORTS.map((r) => ({
                href: `/accounting/reports?r=${r.key}`,
                label: r.label,
              })),
            },
          ]}
        />
        <div className="subnav-items">
          {REPORTS.map((r) => (
            <Link
              key={r.key}
              className="subnav-item"
              href={`/accounting/reports?r=${r.key}`}
              aria-current={r.key === rep.key ? 'page' : undefined}
            >
              {r.label}
            </Link>
          ))}
        </div>
      </nav>
      <Card>
        <p className="report-blurb">{rep.blurb}</p>
        <div className="toolbar">
          {rep.kind === 'range' ? (
            <>
              <TextField
                label="From"
                type="date"
                value={from}
                onChange={(e) => setFrom(e.target.value)}
                hint="Blank: start of your financial year."
              />
              <TextField
                label="To"
                type="date"
                value={to}
                onChange={(e) => setTo(e.target.value)}
                hint={`Blank: today (${lagosToday()}).`}
              />
            </>
          ) : (
            <>
              {rep.key === 'trial-balance' && (
                <TextField
                  label="Movements from"
                  type="date"
                  value={from}
                  onChange={(e) => setFrom(e.target.value)}
                  hint="Blank: start of your financial year."
                />
              )}
              <TextField
                label="As at"
                type="date"
                value={asOf}
                onChange={(e) => setAsOf(e.target.value)}
                hint="Blank: today."
              />
            </>
          )}
          {rep.key === 'general-ledger' && (
            <SelectField
              label="Account"
              value={ledgerAccount}
              onChange={(e) => setLedgerAccount(e.target.value)}
            >
              <option value="">All accounts</option>
              {ledgerAccounts.data?.accounts.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.code} {a.name}
                </option>
              ))}
            </SelectField>
          )}
          {rep.key === 'profit-and-loss' && (
            <SelectField label="Basis" value={basis} onChange={(e) => setBasis(e.target.value)}>
              <option value="">Company setting</option>
              <option value="accrual">Accrual basis</option>
              <option value="cash">Cash basis</option>
            </SelectField>
          )}
          {pickOne(
            'view',
            'View',
            [
              ['opening', 'Opening balances only'],
              ['unadjusted', 'Before adjustments'],
              ['closing', 'Closing trial balance'],
              ['post_closing', 'After year-end closing'],
            ],
            'After adjustments',
          )}
          {pickOne(
            'category',
            'Accounts',
            [
              ['asset', 'Assets'],
              ['liability', 'Liabilities'],
              ['equity', 'Equity'],
              ['income', 'Income'],
              ['expense', 'Expenses'],
            ],
            'All accounts',
          )}
          {pickOne('method', 'Method', [['direct', 'Direct']], 'Indirect')}
          {pickOne(
            'by',
            'Split by',
            [
              ['month', 'Month'],
              ['quarter', 'Quarter'],
            ],
            'Whole period',
          )}
          {pickOne(
            'compare',
            'Compare with',
            [
              ['previous_period', 'The period before'],
              ['previous_year', 'The same time last year'],
            ],
            'Nothing',
            offered.includes('by') && Boolean(choice.by),
          )}
          {pickOne(
            'compareDate',
            'Compare with',
            [
              ['year_start', 'Start of the year'],
              ['previous_year', 'The same day last year'],
            ],
            'Nothing',
          )}
          {(filters.data?.branches.length ?? 0) > 1 &&
            pickOne('branchId', 'Branch', names(filters.data?.branches), 'All branches')}
          {pickOne('projectId', 'Project', names(filters.data?.projects), 'All projects')}
          {pickOne('fundId', 'Fund', names(filters.data?.funds), 'All funds')}
          {pickOne(
            'departmentId',
            'Department',
            names(filters.data?.departments),
            'All departments',
          )}
          {pickOne('contactId', 'Customer or supplier', names(filters.data?.contacts), 'Everyone')}
          {pickOne(
            'currency',
            'Recorded in',
            (filters.data?.currencies ?? []).length > 0
              ? [['NGN', 'Naira'], ...filters.data!.currencies.map((c): [string, string] => [c, c])]
              : [],
            'Any currency',
          )}
          {pickOne(
            'bands',
            'Late by',
            [
              ['7,14,30', '7, 14 and 30 days'],
              ['15,30,60', '15, 30 and 60 days'],
              ['30,90,180', '30, 90 and 180 days'],
              ['90,180,365', '90, 180 and 365 days'],
            ],
            '30, 60 and 90 days',
          )}
          {can('reports:report:export') && (
            <div className="toolbar-end">
              <Button
                allowReadOnly
                variant="secondary"
                loading={exp.pending}
                onClick={() => download('xlsx')}
              >
                Export Excel
              </Button>
              <Button
                allowReadOnly
                variant="secondary"
                loading={exp.pending}
                onClick={() => download('csv')}
              >
                Export CSV
              </Button>
              <Button
                allowReadOnly
                variant="secondary"
                loading={exp.pending}
                onClick={() => download('pdf')}
              >
                Export PDF
              </Button>
            </div>
          )}
        </div>
        {q.isPending ? (
          <Skeleton lines={6} />
        ) : q.isError ? (
          <Alert tone="danger">{q.error.message}</Alert>
        ) : (
          <>
            <p className="muted small">
              {rep.kind === 'range' ? `${q.data.from} to ${q.data.to}` : `As at ${q.data.asOf}`}
              {/* every report says how fresh its figures are, whether or not it was asked to */}
              {`. Produced ${new Date(q.data.generatedAt ?? q.dataUpdatedAt).toLocaleString('en-GB', { timeZone: 'Africa/Lagos', dateStyle: 'medium', timeStyle: 'short' })}`}
            </p>
            {rep.key === 'profit-and-loss' && <ProfitAndLoss d={q.data} />}
            {rep.key === 'cash-flow' && <CashFlow d={q.data} />}
            {rep.key === 'changes-in-equity' && <ChangesInEquity d={q.data} />}
            {rep.key === 'notes' && <StatementNotes d={q.data} />}
            {rep.key === 'general-ledger' && <GeneralLedger d={q.data} from={here} />}
            {rep.key === 'sales-by-person' && <SalesByPerson d={q.data} from={here} />}
            {rep.key === 'sales-analytics' && <SalesAnalytics d={q.data} />}
            {rep.key === 'balance-sheet' && <BalanceSheet d={q.data} />}
            {rep.key === 'trial-balance' && <TrialBalance d={q.data} />}
            {rep.key === 'vat-summary' && <VatSummary d={q.data} />}
            {rep.key === 'receivables-ageing' && <Ageing d={q.data} who="Customer" from={here} />}
            {rep.key === 'payables-ageing' && <Ageing d={q.data} who="Supplier" from={here} />}
          </>
        )}
      </Card>
    </>
  );
}

/** A link to one account's ledger opens it afresh, with the account and dates of the link. */
function Opened() {
  const sp = useSearchParams();
  return <Reports key={['account', 'start', 'end'].map((k) => sp.get(k) ?? '').join('|')} />;
}

export default function ReportsPage() {
  return (
    <Suspense>
      <Opened />
    </Suspense>
  );
}
