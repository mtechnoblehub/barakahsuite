'use client';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import type { ReactNode } from 'react';
import { SectionSelect } from '@/components/list-kit';
import { useSession } from '@/lib/session';

type Tab = { href: string; label: string; permission: string };

/** Everything to do with Zakah lives inside the Zakah tab, as its own second row. */
const ZAKAH_TABS: Tab[] = [
  { href: '/halal-finance/zakah', label: 'Zakah obligations', permission: 'islamic:zakah:read' },
  {
    href: '/halal-finance/zakah-calculator',
    label: 'Zakah calculator',
    permission: 'islamic:zakah:read',
  },
  {
    href: '/halal-finance/disbursements',
    label: 'Disbursements',
    permission: 'islamic:disbursement:read',
  },
  {
    href: '/halal-finance/funds',
    label: 'Choose Zakah & Waqf Foundation',
    permission: 'islamic:zakah:read',
  },
];

const TABS: Tab[] = [
  { href: '/halal-finance/overview', label: 'Overview', permission: 'islamic:zakah:read' },
  { href: '/halal-finance/zakah', label: 'Zakah', permission: 'islamic:zakah:read' },
  { href: '/halal-finance/waqf', label: 'Waqf', permission: 'islamic:waqf:read' },
  {
    href: '/halal-finance/qard-hasan',
    label: 'Qard Hasan',
    permission: 'islamic:qard_hasan:read',
  },
  {
    href: '/halal-finance/fund-accounts',
    label: 'Fund accounts',
    permission: 'islamic:fund:read',
  },
  { href: '/halal-finance/charity', label: 'Charity given', permission: 'islamic:donation:read' },
  {
    href: '/halal-finance/financing',
    label: 'Financiers and contracts',
    permission: 'islamic:financing:read',
  },
  {
    href: '/halal-finance/profit-sharing',
    label: 'Profit to share',
    permission: 'islamic:financing:read',
  },
  {
    href: '/halal-finance/institutional',
    label: 'Investor accounts and pools',
    permission: 'islamic:financing:read',
  },
  { href: '/halal-finance/takaful', label: 'Takaful', permission: 'islamic:zakah:read' },
  { href: '/halal-finance/funding', label: 'Funding', permission: 'funding:readiness:read' },
  {
    href: '/halal-finance/investments',
    label: 'Investments',
    permission: 'funding:investment:read',
  },
];

/**
 * A charity on the Zakah & Waqf plan has Zakah, funds, disbursements and Waqf in its own menu; here it keeps the
 * financing side, where it asks partners for funding.
 */
const CHARITY_TABS: Tab[] = [
  {
    href: '/halal-finance/funding',
    label: 'Funding requests',
    permission: 'funding:readiness:read',
  },
  {
    href: '/halal-finance/qard-hasan',
    label: 'Qard Hasan',
    permission: 'islamic:qard_hasan:read',
  },
  {
    href: '/halal-finance/fund-accounts',
    label: 'Fund accounts',
    permission: 'islamic:fund:read',
  },
  {
    href: '/halal-finance/financing',
    label: 'Financiers and contracts',
    permission: 'islamic:financing:read',
  },
  {
    href: '/halal-finance/profit-sharing',
    label: 'Profit to share',
    permission: 'islamic:financing:read',
  },
  {
    href: '/halal-finance/institutional',
    label: 'Investor accounts and pools',
    permission: 'islamic:financing:read',
  },
  { href: '/halal-finance/takaful', label: 'Takaful', permission: 'islamic:zakah:read' },
  {
    href: '/halal-finance/investments',
    label: 'Investments',
    permission: 'funding:investment:read',
  },
];

export default function HalalFinanceLayout({ children }: { children: ReactNode }) {
  const path = usePathname();
  const { can, hasModule } = useSession();

  const charity = hasModule('foundation');
  const shown = (charity ? CHARITY_TABS : TABS).filter((t) => can(t.permission));
  if (shown.length === 0) return null;

  const onPath = (href: string) => path === href || path.startsWith(`${href}/`);
  const zakahShown = charity ? [] : ZAKAH_TABS.filter((t) => can(t.permission));
  const inZakah = zakahShown.some((t) => onPath(t.href));
  const isTabCurrent = (t: Tab) => (t.href === '/halal-finance/zakah' ? inZakah : onPath(t.href));
  const current =
    (inZakah ? zakahShown.find((t) => onPath(t.href)) : shown.find(isTabCurrent))?.href ??
    shown[0]!.href;

  return (
    <>
      <nav className="subnav" aria-label="Halal Finance sections">
        <SectionSelect
          label="Halal Finance section"
          current={current}
          groups={[
            {
              label: 'Halal Finance',
              items: shown.filter((t) => t.href !== '/halal-finance/zakah' || !zakahShown.length),
            },
            ...(zakahShown.length ? [{ label: 'Zakah', items: zakahShown }] : []),
          ]}
        />
        <div className="subnav-group">
          <span className="subnav-label">Halal Finance</span>
          <div className="subnav-items">
            {shown.map((t) => (
              <Link
                key={t.href}
                className="subnav-item"
                href={t.href}
                aria-current={isTabCurrent(t) ? 'page' : undefined}
              >
                {t.label}
              </Link>
            ))}
          </div>
        </div>
        {inZakah && (
          <div className="subnav-group">
            <span className="subnav-label">Zakah</span>
            <div className="subnav-items">
              {zakahShown.map((t) => (
                <Link
                  key={t.href}
                  className="subnav-item"
                  href={t.href}
                  aria-current={onPath(t.href) ? 'page' : undefined}
                >
                  {t.label}
                </Link>
              ))}
            </div>
          </div>
        )}
      </nav>
      {children}
    </>
  );
}
