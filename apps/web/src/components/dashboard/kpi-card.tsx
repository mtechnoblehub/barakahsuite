'use client';
import { formatNaira, Icon, Money, localizeDigits } from '@barakah/ui';
import { useTranslations } from 'next-intl';
import Link from 'next/link';
import { change } from './periods';

/**
 * One money figure, with how it moved against the period before. `goodWhen` says which way is good
 * news: more cash is good, more owed to suppliers is not, more owed to you is neither on its own.
 */
export function KpiCard({
  href,
  label,
  icon,
  tone,
  value,
  previous,
  goodWhen,
  compareLabel,
  hint,
  loading,
}: {
  href: string;
  label: string;
  icon: string;
  tone: 'green' | 'gold' | 'blue' | 'slate';
  value: string | null | undefined;
  previous?: string | null;
  goodWhen: 'up' | 'down' | 'neither';
  compareLabel: string;
  hint?: string;
  loading: boolean;
}) {
  const t = useTranslations('dashboard.kpi');
  const delta =
    value !== null && value !== undefined && previous !== null && previous !== undefined
      ? change(BigInt(value), BigInt(previous))
      : null;
  const mood =
    !delta || delta.direction === 'flat' || goodWhen === 'neither'
      ? 'neutral'
      : (delta.direction === 'up') === (goodWhen === 'up')
        ? 'good'
        : 'bad';

  return (
    <Link className="kpi" href={href} title={hint}>
      <span className="kpi-top">
        <span className="kpi-label">{label}</span>
        <span className={`kpi-icon kpi-icon--${tone}`} aria-hidden="true">
          <Icon name={icon} size="sm" />
        </span>
      </span>
      <span
        className={`kpi-value${value && BigInt(value) < 0n ? ' is-negative' : ''}`}
        aria-busy={loading && value === undefined ? true : undefined}
      >
        {value === undefined ? (
          <span className="kpi-skeleton">
            <span className="visually-hidden">{t('loading')}</span>
          </span>
        ) : value === null ? (
          '—'
        ) : (
          <Money kobo={value} />
        )}
      </span>
      {delta ? (
        <span className={`kpi-delta kpi-delta--${mood}`}>
          {delta.direction !== 'flat' && (
            <Icon
              name={delta.direction === 'up' ? 'arrow-up-right' : 'arrow-down-right'}
              size="sm"
            />
          )}
          <span className="kpi-delta-value">
            {delta.direction === 'flat'
              ? t('noChange')
              : delta.pct !== null
                ? `${delta.pct > 0 ? '+' : ''}${localizeDigits(`${delta.pct.toLocaleString('en-NG', { maximumFractionDigits: 1 })}%`)}`
                : `${delta.diff > 0n ? '+' : ''}${formatNaira(delta.diff.toString())}`}
          </span>
          <span className="kpi-delta-vs">{t('vs', { period: compareLabel })}</span>
        </span>
      ) : (
        hint && <span className="kpi-hint">{hint}</span>
      )}
    </Link>
  );
}
