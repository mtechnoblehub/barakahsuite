'use client';
import { Icon, ThemeToggle } from '@barakah/ui';
import { useTranslations } from 'next-intl';
import { LanguageSwitch } from './language-switch';
import { PartnerBadge } from './partner-badge';

/** the brand panel beside the partner sign-in */
export function PartnerAside() {
  const t = useTranslations('aside');
  return (
    <aside className="auth-side partner-side">
      <div className="logo partner-logo">
        {}
        <img
          className="brand-logo"
          src="/brand/logo-reversed.svg"
          alt="Barakah Suite"
          width={146}
          height={36}
        />
        <PartnerBadge />
      </div>
      <div className="auth-theme auth-toggles">
        <LanguageSwitch />
        <ThemeToggle />
      </div>
      <div>
        <span className="auth-eyebrow">{t('eyebrow')}</span>
        <blockquote>{t.rich('quote', { b: (c) => <b>{c}</b> })}</blockquote>
        <p className="auth-subcopy">{t('subcopy')}</p>
        <ul className="auth-points">
          <li>
            <Icon name="handshake" />
            {t('links')}
          </li>
          <li>
            <Icon name="banknote" />
            {t('commission')}
          </li>
          <li>
            <Icon name="trending-up" />
            {t('grow')}
          </li>
        </ul>
      </div>
      <small>{t('legal')}</small>
    </aside>
  );
}
