'use client';
import { formatNaira, Icon, Money, localizeDigits } from '@barakah/ui';
import { useTranslations } from 'next-intl';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { change } from './periods';

/**
 * The top of the business dashboard: who is here, and the one answer an owner wants first —
 * how much cash the business has — with how it moved and the day's main actions beside it.
 */
export function DashboardHero({
  title,
  sub,
  cash,
  previousCash,
  compareLabel,
  cashHref,
  loading,
  controls,
  children,
}: {
  title: string;
  sub: string;
  /** undefined while loading, null when this person may not see bank balances */
  cash: string | null | undefined;
  previousCash?: string | null;
  compareLabel: string;
  cashHref: string;
  loading: boolean;
  /** period picker and the main button */
  controls?: ReactNode;
  /** quick actions */
  children?: ReactNode;
}) {
  const t = useTranslations('dashboard');
  const tk = useTranslations('dashboard.kpi');
  const showCash = cash !== null;
  const delta =
    cash !== null && cash !== undefined && previousCash !== null && previousCash !== undefined
      ? change(BigInt(cash), BigInt(previousCash))
      : null;
  const mood =
    !delta || delta.direction === 'flat' ? 'neutral' : delta.direction === 'up' ? 'good' : 'bad';

  return (
    <section className="dash-hero" aria-labelledby="dash-hero-title">
      <div className="dash-hero-top">
        <div className="dash-hero-intro">
          <h1 id="dash-hero-title">{title}</h1>
          <p className="dash-hero-sub">{sub}</p>
        </div>
        {controls && <div className="dash-hero-controls">{controls}</div>}
      </div>

      {showCash && (
        <Link className="dash-hero-figure" href={cashHref}>
          <span className="dash-hero-label">
            <Icon name="wallet" size="sm" />
            {t('stats.cash')}
          </span>
          <span
            className={`dash-hero-amount${cash && BigInt(cash) < 0n ? ' is-negative' : ''}`}
            aria-busy={loading && cash === undefined ? true : undefined}
          >
            {cash === undefined ? (
              <span className="kpi-skeleton">
                <span className="visually-hidden">{tk('loading')}</span>
              </span>
            ) : (
              <Money kobo={cash} />
            )}
          </span>
          {delta ? (
            <span className={`dash-hero-delta dash-hero-delta--${mood}`}>
              {delta.direction !== 'flat' && (
                <Icon
                  name={delta.direction === 'up' ? 'arrow-up-right' : 'arrow-down-right'}
                  size="sm"
                />
              )}
              <strong>
                {delta.direction === 'flat'
                  ? tk('noChange')
                  : delta.pct !== null
                    ? `${delta.pct > 0 ? '+' : ''}${localizeDigits(`${delta.pct.toLocaleString('en-NG', { maximumFractionDigits: 1 })}%`)}`
                    : `${delta.diff > 0n ? '+' : ''}${formatNaira(delta.diff.toString())}`}
              </strong>
              <span>{tk('vs', { period: compareLabel })}</span>
            </span>
          ) : (
            <span className="dash-hero-delta">{t('stats.cashHint')}</span>
          )}
        </Link>
      )}

      {children && <div className="dash-hero-actions">{children}</div>}
    </section>
  );
}
