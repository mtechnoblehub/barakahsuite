'use client';

import { Badge, Button, Icon, ThemeToggle } from '@barakah/ui';
import { useTranslations } from 'next-intl';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { type ReactNode, useEffect, useState } from 'react';
import { LanguageSwitch } from '@/components/language-switch';
import { LocationGate } from '@/components/location-gate';
import { PartnerBadge } from '@/components/partner-badge';
import { PinnedBanner } from '@/components/pinned-banner';
import { useLabel, useStageLabel } from '@/lib/labels';
import { usePartnerSession } from '@/lib/session';

const NAV = [
  { key: 'dashboard', icon: 'layout-dashboard' },
  { key: 'onboarding', icon: 'shield-check' },
  { key: 'pipeline', icon: 'users' },
  { key: 'referrals', icon: 'handshake' },
  { key: 'network', icon: 'trending-up' },
  { key: 'community', icon: 'map-pin' },
  { key: 'commissions', icon: 'banknote' },
  { key: 'support', icon: 'life-buoy' },
  { key: 'profile', icon: 'user' },
] as const;

export default function PartnerHubLayout({ children }: { children: ReactNode }) {
  const { state, logout } = usePartnerSession();
  const t = useTranslations('hub');
  const stage = useStageLabel();
  const category = useLabel('category');
  const tier = useLabel('tier');
  const path = usePathname();
  const router = useRouter();
  const [open, setOpen] = useState(false);

  useEffect(() => {
    setOpen(false);
  }, [path]);

  useEffect(() => {
    if (state.status === 'anonymous') router.replace('/login');
  }, [state.status, router]);

  if (state.status !== 'ready') {
    return (
      <div className="main" aria-busy="true">
        <span className="visually-hidden">{t('loading')}</span>
      </div>
    );
  }

  const { partner } = state;
  const inSection = (key: string) => path === `/${key}` || path.startsWith(`/${key}/`);
  const here = NAV.find((n) => inSection(n.key));

  return (
    <div className={`shell${open ? ' open' : ''}`}>
      <aside className="sidebar admin" aria-label={t('navigation')}>
        <div className="brand brand-stacked">
          <img className="brand-logo brand-logo-light" src="/brand/logo.png" alt="Barakah Suite" />
          <img
            className="brand-logo brand-logo-dark"
            src="/brand/logo-white.png"
            alt="Barakah Suite"
          />
          <PartnerBadge />
        </div>

        <div className="sidebar-nav">
          <div className="nav-label">{t('workspace')}</div>
          {NAV.map((item) => (
            <Link
              key={item.key}
              className="nav-item"
              href={`/${item.key}`}
              aria-current={inSection(item.key) ? 'page' : undefined}
            >
              <Icon name={item.icon} />
              <span>{t(`nav.${item.key}`)}</span>
            </Link>
          ))}
        </div>

        <div className="sidebar-foot">
          <div className="side-card">
            <b>{partner.name}</b>
            <span>
              {t('categoryTier', {
                category: category(partner.category),
                tier: tier(partner.tier),
              })}
            </span>
          </div>
        </div>
      </aside>

      {open && (
        <button
          type="button"
          className="scrim"
          aria-label={t('closeMenu')}
          onClick={() => setOpen(false)}
        />
      )}

      <div style={{ minInlineSize: 0 }}>
        <header className="topbar ph-topbar">
          <div className="topbar-left">
            <button
              className="btn btn-ghost btn-sm menu-btn"
              aria-label={t('openMenu')}
              aria-expanded={open}
              onClick={() => setOpen((o) => !o)}
            >
              <Icon name="menu" />
            </button>
            <nav className="crumbs-bar" aria-label={t('youAreHere')}>
              <span className="crumb-root">{t('partnerHub')}</span>
              <Icon name="chevron-right" size="sm" />
              <strong>{here ? t(`nav.${here.key}`) : t('workspace')}</strong>
            </nav>
          </div>
          <div className="topbar-right">
            <span className="ph-stage">
              <Badge tone={partner.onboardingStage === 'active' ? 'success' : 'warning'}>
                {partner.onboardingStage === 'active'
                  ? t('activePartner')
                  : t('setupStage', { stage: stage(partner.onboardingStage) })}
              </Badge>
            </span>
            {partner.isCertified && (
              <span className="ph-stage">
                <Badge tone="success">{t('certified')}</Badge>
              </span>
            )}
            <LanguageSwitch />
            <ThemeToggle />
            <Button
              small
              variant="secondary"
              aria-label={t('signOut')}
              onClick={() => void logout().then(() => router.replace('/login'))}
            >
              <span className="ph-signout-icon" aria-hidden="true">
                <Icon name="log-out" size="sm" />
              </span>
              <span className="ph-signout-text">{t('signOut')}</span>
            </Button>
          </div>
        </header>

        <main className="main" id="main">
          <PinnedBanner />
          {partner.locationState && partner.locationLga ? (
            children
          ) : (
            <LocationGate state={partner.locationState} lga={partner.locationLga} />
          )}
        </main>
      </div>
    </div>
  );
}
