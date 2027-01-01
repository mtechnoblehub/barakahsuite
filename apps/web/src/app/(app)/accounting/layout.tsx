'use client';
import { useTranslations } from 'next-intl';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import type { ReactNode } from 'react';
import { BackLink } from '@/components/back-link';
import { FreeTierQuotaStrip } from '@/components/free-tier-quota-strip';
import { type UpgradeArea, UpgradeBanner } from '@/components/upgrade-prompt';
import { UPCOMING } from '@/components/integration-placeholder';
import { SectionSelect } from '@/components/list-kit';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';

type SubnavKey = Parameters<ReturnType<typeof useTranslations<'subnav'>>>[0];

interface AccountingTab {
  key: SubnavKey;
  href: string;
  label: string;
  permission: string;
}

const GROUPS: Array<{ key: SubnavKey; label: string; tabs: AccountingTab[] }> = [
  {
    key: 'sales',
    label: 'Sales',
    tabs: [
      {
        key: 'receivablesDashboard',
        href: '/accounting/receivables',
        label: 'AR dashboard',
        permission: 'accounting:invoice:read',
      },
      {
        key: 'invoices',
        href: '/accounting/invoices',
        label: 'Invoices',
        permission: 'accounting:invoice:read',
      },
      {
        key: 'quotes',
        href: '/accounting/quotes',
        label: 'Quotes & proforma',
        permission: 'accounting:invoice:read',
      },
      {
        key: 'recurringInvoices',
        href: '/accounting/recurring-invoices',
        label: 'Recurring invoices',
        permission: 'accounting:invoice:read',
      },
      {
        key: 'receipts',
        href: '/accounting/receipts',
        label: 'Receipts',
        permission: 'accounting:payment:read',
      },
      {
        key: 'customers',
        href: '/accounting/customers',
        label: 'Customers',
        permission: 'accounting:contact:read',
      },
      {
        key: 'items',
        href: '/accounting/items',
        label: 'Items',
        permission: 'accounting:item:read',
      },
      {
        key: 'quickSale',
        href: '/accounting/quick-sale',
        label: 'Quick sale',
        permission: 'accounting:quick_sale:create',
      },
      {
        key: 'tillCounts',
        href: '/accounting/till',
        label: 'Till counts',
        permission: 'accounting:payment:read',
      },
      {
        key: 'waybills',
        href: '/accounting/waybills',
        label: 'Waybills',
        permission: 'accounting:waybill:read',
      },
      {
        key: 'receivable',
        href: '/accounting/retention',
        label: 'Retention',
        permission: 'accounting:payment:read',
      },
      {
        key: 'unidentifiedReceipts',
        href: '/accounting/unidentified-receipts',
        label: 'Unidentified receipts',
        permission: 'accounting:payment:read',
      },
      {
        key: 'badDebts',
        href: '/accounting/bad-debts',
        label: 'Bad debts',
        permission: 'accounting:payment:read',
      },
      {
        key: 'deposits',
        href: '/accounting/deposits',
        label: 'Security deposits',
        permission: 'accounting:payment:read',
      },
    ],
  },
  {
    key: 'purchases',
    label: 'Purchases',
    tabs: [
      {
        key: 'payablesDashboard',
        href: '/accounting/payables',
        label: 'AP dashboard',
        permission: 'accounting:bill:read',
      },
      {
        key: 'bills',
        href: '/accounting/bills',
        label: 'Bills',
        permission: 'accounting:bill:read',
      },
      {
        key: 'recurringBills',
        href: '/accounting/recurring-bills',
        label: 'Recurring bills',
        permission: 'accounting:bill:read',
      },
      {
        key: 'landedCosts',
        href: '/accounting/landed-costs',
        label: 'Landed costs',
        permission: 'accounting:bill:read',
      },
      {
        key: 'suppliers',
        href: '/accounting/suppliers',
        label: 'Suppliers',
        permission: 'accounting:contact:read',
      },
      {
        key: 'vendorDatabase',
        href: '/accounting/vendors',
        label: 'Vendor Database',
        permission: 'accounting:contact:read',
      },
      {
        key: 'paymentsOut',
        href: '/accounting/supplier-payments',
        label: 'Supplier payments',
        permission: 'accounting:payment:read',
      },
      {
        key: 'requisitions',
        href: '/accounting/requisitions',
        label: 'Requisitions',
        permission: 'accounting:requisition:read',
      },
      {
        key: 'expenses',
        href: '/accounting/expenses',
        label: 'Expenses',
        permission: 'accounting:expense:read',
      },
      {
        key: 'commission',
        href: '/accounting/commission',
        label: 'Commission',
        permission: 'accounting:payment:read',
      },
      {
        key: 'payable',
        href: '/accounting/retention-payable',
        label: 'Retention payable',
        permission: 'accounting:payment:read',
      },
      {
        key: 'grniMatch',
        href: '/accounting/grni',
        label: 'GRNI & 3-way match',
        permission: 'accounting:bill:read',
      },
    ],
  },
  {
    key: 'ledgerAndReports',
    label: 'Ledger and reports',
    tabs: [
      {
        key: 'accountingDashboard',
        href: '/accounting',
        label: 'Overview',
        permission: 'accounting:journal:read',
      },
      {
        key: 'generalLedger',
        href: '/accounting/general-ledger',
        label: 'General ledger',
        permission: 'accounting:journal:read',
      },
      {
        key: 'postingExceptions',
        href: '/accounting/posting-exceptions',
        label: 'Posting exceptions',
        permission: 'accounting:journal:read',
      },
      {
        key: 'financialReadiness',
        href: '/accounting/readiness',
        label: 'Financial readiness',
        permission: 'reports:report:read',
      },
      {
        key: 'relatedParties',
        href: '/accounting/related-parties',
        label: 'Related parties',
        permission: 'reports:report:read',
      },
      {
        key: 'journalEntries',
        href: '/accounting/journal-entries',
        label: 'Journal entries',
        permission: 'accounting:journal:read',
      },
      {
        key: 'recurringJournals',
        href: '/accounting/recurring',
        label: 'Recurring journals',
        permission: 'accounting:journal:read',
      },
      {
        key: 'chartOfAccounts',
        href: '/accounting/chart',
        label: 'Chart of accounts',
        permission: 'accounting:account:read',
      },
      {
        key: 'ownerMoney',
        href: '/accounting/owner-money',
        label: 'Owner’s money',
        permission: 'accounting:journal:read',
      },
      {
        key: 'fiscalYears',
        href: '/accounting/fiscal-years',
        label: 'Fiscal years',
        permission: 'accounting:period:read',
      },
      {
        key: 'reconciliation',
        href: '/accounting/reconciliation',
        label: 'Reconciliation',
        permission: 'reports:report:read',
      },
      {
        key: 'foreignBalances',
        href: '/accounting/currencies',
        label: 'Foreign balances',
        permission: 'accounting:period:read',
      },
      {
        key: 'groupStatements',
        href: '/accounting/group',
        label: 'Group of companies',
        permission: 'accounting:period:read',
      },
      {
        key: 'yearEndRecords',
        href: '/accounting/year-end-records',
        label: 'Segments, shares & going concern',
        permission: 'reports:report:read',
      },
      {
        key: 'cashForecast',
        href: '/accounting/cash-forecast',
        label: 'Cash forecast',
        permission: 'reports:report:read',
      },
      {
        key: 'memorandum',
        href: '/accounting/memorandum',
        label: 'Off-ledger records',
        permission: 'accounting:journal:read',
      },
      {
        key: 'vouchers',
        href: '/accounting/vouchers',
        label: 'Vouchers',
        permission: 'accounting:journal:read',
      },
      {
        key: 'pettyCash',
        href: '/accounting/petty-cash',
        label: 'Petty cash',
        permission: 'accounting:payment:read',
      },
      {
        key: 'treasuryControls',
        href: '/accounting/treasury-controls',
        label: 'Money in transit & set-off',
        permission: 'accounting:payment:read',
      },
      {
        key: 'schedules',
        href: '/accounting/schedules',
        label: 'Schedules & provisions',
        permission: 'accounting:journal:read',
      },
      {
        key: 'managementAccounting',
        href: '/accounting/management',
        label: 'Costs, leases & projects',
        permission: 'reports:report:read',
      },
      {
        key: 'taxOverview',
        href: '/accounting/tax-register',
        label: 'Tax',
        permission: 'accounting:payment:read',
      },
      {
        key: 'taxRates',
        href: '/accounting/tax',
        label: 'Tax rates & payments',
        permission: 'accounting:account:read',
      },
      {
        key: 'taxCompliance',
        href: '/accounting/tax-compliance',
        label: 'Tax compliance & NRS',
        permission: 'accounting:payment:read',
      },
      {
        key: 'reports',
        href: '/accounting/reports',
        label: 'Reports',
        permission: 'reports:report:read',
      },
      {
        key: 'standards',
        href: '/accounting/standards',
        label: 'Statements, production & R&D',
        permission: 'reports:report:read',
      },
    ],
  },
];

/** Trading-only screens a charity on the Zakah & Waqf plan does not need. */
const NOT_FOR_CHARITIES = new Set([
  '/accounting/till',
  '/accounting/marketplaces',
  '/accounting/commission',
  '/accounting/landed-costs',
  '/accounting/quick-sale',
  '/accounting/waybills',
  '/accounting/vendors',
  '/accounting/owner-money',
]);

/** Advanced accounting tabs hidden on Free Bookkeeping. */
const NOT_FOR_FREE_BOOKKEEPING = new Set([
  '/accounting/waybills',
  '/accounting/requisitions',
  '/accounting/tax',
]);

/** The overview sits at /accounting itself, so it is only open on exactly that page. */
const isOpen = (href: string, path: string) =>
  path === href || (href !== '/accounting' && path.startsWith(`${href}/`));

function backTarget(path: string): { href: string; label: string } | null {
  if (path.startsWith('/accounting/credit-notes/'))
    return { href: '/accounting/invoices', label: 'Back to Invoices' };
  if (path.startsWith('/accounting/debit-notes/'))
    return { href: '/accounting/invoices', label: 'Back to Invoices' };
  if (path.startsWith('/accounting/supplier-credit-notes/'))
    return { href: '/accounting/bills', label: 'Back to Bills' };
  if (path.startsWith('/accounting/journals/')) {
    const rest = path.slice('/accounting/journals/'.length).split('/');
    if (rest.length >= 2 && rest.at(-1) === 'edit')
      return { href: `/accounting/journals/${rest[0]}`, label: 'Back' };
    return { href: '/accounting/journal-entries', label: 'Back to Journal entries' };
  }
  const tab = GROUPS.flatMap((g) => g.tabs).find((t) => path !== t.href && isOpen(t.href, path));
  if (!tab) return null;
  const rest = path.slice(tab.href.length + 1).split('/');
  if (rest.length >= 2 && rest.at(-1) === 'edit' && rest[0] !== 'book')
    return { href: `${tab.href}/${rest[0]}`, label: 'Back' };
  return { href: tab.href, label: `Back to ${tab.label}` };
}

function accountingUpgradeArea(path: string): UpgradeArea | null {
  if (path.startsWith('/accounting/quick-sale')) return 'quick_sales';
  if (path.startsWith('/accounting/customers')) return 'customers';
  if (path.startsWith('/accounting/suppliers')) return 'suppliers';
  if (path.startsWith('/accounting/bills') || path.startsWith('/accounting/supplier-payments'))
    return 'bills_payouts';
  if (path.startsWith('/accounting/reports')) return 'financial_reports';
  if (path.startsWith('/accounting/items')) return 'inventory';
  if (path.startsWith('/accounting/invoices')) return 'automated_reminders';
  return null;
}

export default function AccountingLayout({ children }: { children: ReactNode }) {
  const path = usePathname();
  const { can, hasModule } = useSession();
  const ts = useTranslations('subnav');
  const featuresQ = useApi<{ tillCountEnabled: boolean; cooperativeEnabled: boolean }>(
    '/accounting/features',
    undefined,
    { enabled: hasModule('accounting') },
  );
  if (!hasModule('accounting')) return null;
  const back = backTarget(path);
  const charity = hasModule('foundation');
  const freeBookkeeping = !charity && !hasModule('hr');
  const tillOff = featuresQ.data?.tillCountEnabled === false;
  const show = (t: { href: string; permission: string }) =>
    can(t.permission) &&
    !(tillOff && t.href === '/accounting/till') &&
    !(charity && NOT_FOR_CHARITIES.has(t.href)) &&
    !(freeBookkeeping && NOT_FOR_FREE_BOOKKEEPING.has(t.href));
  return (
    <>
      <nav className="subnav" aria-label={charity ? 'Finance sections' : 'Accounting sections'}>
        <SectionSelect
          label={charity ? 'Finance section' : 'Accounting section'}
          current={GROUPS.flatMap((g) => g.tabs).find((t) => isOpen(t.href, path))?.href ?? ''}
          groups={GROUPS.map((g) => ({
            label: ts(g.key),
            items: g.tabs.filter(show).map((t) => ({ ...t, label: ts(t.key) })),
          })).filter((g) => g.items.length > 0)}
        />
        {GROUPS.map((g) => {
          const shown = g.tabs.filter(show);
          if (shown.length === 0) return null;
          return (
            <div key={g.label} className="subnav-group">
              <span className="subnav-label">{ts(g.key)}</span>
              <div className="subnav-items">
                {shown.map((t) => (
                  <Link
                    key={t.href}
                    className="subnav-item"
                    href={t.href}
                    aria-current={isOpen(t.href, path) ? 'page' : undefined}
                  >
                    {ts(t.key)}
                    {UPCOMING.has(t.href) && <span className="soon-pill">{ts('soon')}</span>}
                  </Link>
                ))}
              </div>
            </div>
          );
        })}
      </nav>
      {}
      {freeBookkeeping && <FreeTierQuotaStrip />}
      {freeBookkeeping && accountingUpgradeArea(path) && (
        <UpgradeBanner area={accountingUpgradeArea(path)!} compact />
      )}
      {path.split('/').length > 3 && <BackLink fallback={back} />}
      {children}
    </>
  );
}
