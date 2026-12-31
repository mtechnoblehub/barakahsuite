'use client';
import { useTranslations } from 'next-intl';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import type { ReactNode } from 'react';
import { BackLink } from '@/components/back-link';
import { UPCOMING } from '@/components/integration-placeholder';
import { SectionSelect } from '@/components/list-kit';
import { type UpgradeArea, UpgradeBanner } from '@/components/upgrade-prompt';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';

type SubnavKey = Parameters<ReturnType<typeof useTranslations<'subnav'>>>[0];

interface SettingsTab {
  key: SubnavKey;
  href: string;
  label: string;
  permission: string;
  module?: string;
}

const GROUPS: Array<{ key: SubnavKey; label: string; tabs: SettingsTab[] }> = [
  {
    key: 'orgAndTeam',
    label: 'Organization & team',
    tabs: [
      {
        key: 'company',
        href: '/settings/company',
        label: 'Company',
        permission: 'org:settings:read',
      },
      { key: 'users', href: '/settings/users', label: 'Users', permission: 'org:user:read' },
      { key: 'roles', href: '/settings/roles', label: 'Roles', permission: 'org:role:read' },
      {
        key: 'branches',
        href: '/settings/branches',
        label: 'Branches',
        permission: 'org:branch:read',
      },
      {
        key: 'kycVerification',
        href: '/settings/kyc',
        label: 'KYC & Verification',
        permission: 'org:settings:read',
      },
      {
        key: 'workflows',
        href: '/settings/workflows',
        label: 'Workflows',
        permission: 'org:settings:read',
      },
      {
        key: 'cooperative',
        href: '/settings/cooperative',
        label: 'Cooperative',
        permission: 'org:settings:read',
      },
    ],
  },
  {
    key: 'invoicingAndPayments',
    label: 'Invoicing & payments',
    tabs: [
      {
        key: 'invoiceSettings',
        href: '/settings/invoices',
        label: 'Invoice settings',
        permission: 'org:settings:read',
      },
      {
        key: 'paymentMethods',
        href: '/settings/payment-methods',
        label: 'Payment methods',
        permission: 'org:settings:read',
      },
      {
        key: 'currenciesFx',
        href: '/settings/currencies',
        label: 'Currencies & FX',
        permission: 'org:settings:read',
      },
      {
        key: 'professionalServices',
        href: '/settings/professional-services',
        label: 'Professional Services',
        permission: 'org:settings:read',
      },
    ],
  },
  {
    key: 'integrationsAndSecurity',
    label: 'Integrations & security',
    tabs: [
      {
        key: 'apiWebhooks',
        href: '/settings/developer',
        label: 'API and webhooks',
        permission: 'org:settings:edit',
      },
      {
        key: 'auditLog',
        href: '/settings/audit',
        label: 'Audit log',
        permission: 'org:audit_log:read',
      },
      {
        key: 'attendanceDevices',
        href: '/settings/attendance-devices',
        label: 'Attendance devices',
        permission: 'hr:attendance:read',
        module: 'hr',
      },
      {
        key: 'posIntegration',
        href: '/settings/pos',
        label: 'POS integration',
        permission: 'org:settings:read',
      },
      {
        key: 'virtualBankAccount',
        href: '/settings/virtual-bank-account',
        label: 'Virtual bank account',
        permission: 'org:settings:read',
      },
      {
        key: 'virtualBankWallets',
        href: '/settings/virtual-wallets',
        label: 'Virtual bank wallets',
        permission: 'org:settings:read',
      },
      {
        key: 'marketplaces',
        href: '/settings/marketplaces',
        label: 'Marketplaces',
        permission: 'org:settings:read',
      },
    ],
  },
];

function settingsUpgradeArea(path: string): UpgradeArea | null {
  if (path.startsWith('/settings/invoices')) return 'invoicing';
  if (path.startsWith('/settings/users') || path.startsWith('/settings/roles'))
    return 'staff_management';
  if (path.startsWith('/settings/branches')) return 'branch_management';
  return null;
}

export default function SettingsLayout({ children }: { children: ReactNode }) {
  const path = usePathname();
  const { can, hasModule } = useSession();
  const ts = useTranslations('subnav');
  const featuresQ = useApi<{ tillCountEnabled: boolean; cooperativeEnabled: boolean }>(
    '/accounting/features',
    undefined,
    { enabled: hasModule('accounting') },
  );
  const coopOn = featuresQ.data?.cooperativeEnabled === true;
  const show = (t: SettingsTab) =>
    can(t.permission) &&
    (!t.module || hasModule(t.module)) &&
    (t.href !== '/settings/cooperative' || coopOn);
  const allTabs = GROUPS.flatMap((g) => g.tabs);

  return (
    <>
      <nav className="subnav" aria-label="Settings sections">
        <SectionSelect
          label="Settings section"
          current={
            allTabs.find((t) => path === t.href || path.startsWith(`${t.href}/`))?.href ?? ''
          }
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
                    aria-current={
                      path === t.href || path.startsWith(`${t.href}/`) ? 'page' : undefined
                    }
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
      <BackLink
        fallback={
          path.startsWith('/settings/roles/')
            ? { href: '/settings/roles', label: 'Back to roles' }
            : null
        }
      />
      {settingsUpgradeArea(path) && <UpgradeBanner area={settingsUpgradeArea(path)!} compact />}
      {children}
    </>
  );
}
