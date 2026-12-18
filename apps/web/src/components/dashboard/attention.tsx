'use client';
import { Card, Icon } from '@barakah/ui';
import { useTranslations } from 'next-intl';
import Link from 'next/link';

export interface AttentionItem {
  key: string;
  icon: string;
  /** critical: money at risk. warning: work waiting on someone. */
  level: 'critical' | 'warning';
  title: string;
  detail?: string;
  href: string;
  action: string;
}

/** What needs doing today, most urgent first, each with the way to deal with it. */
export function AttentionList({ items, loading }: { items: AttentionItem[]; loading: boolean }) {
  const t = useTranslations('dashboard.attention');
  const sorted = [...items].sort((a, b) =>
    a.level === b.level ? 0 : a.level === 'critical' ? -1 : 1,
  );
  return (
    <Card className="dash-attn">
      <div className="card-head">
        <h2>{t('title')}</h2>
        {sorted.length > 0 && <span className="dash-attn-count">{sorted.length}</span>}
      </div>
      {loading ? (
        <div className="dash-attn-skeleton" aria-busy="true">
          <span />
          <span />
        </div>
      ) : sorted.length === 0 ? (
        <p className="dash-attn-clear">
          <span className="dash-attn-clear-icon" aria-hidden="true">
            <Icon name="circle-check" size="sm" />
          </span>
          {t('clear')}
        </p>
      ) : (
        <ul className="dash-attn-list">
          {sorted.map((it) => (
            <li key={it.key} className={`dash-attn-item dash-attn-item--${it.level}`}>
              <span className="dash-attn-icon" aria-hidden="true">
                <Icon name={it.icon} size="sm" />
              </span>
              <span className="dash-attn-text">
                <strong>{it.title}</strong>
                {it.detail && <span>{it.detail}</span>}
              </span>
              <Link className="dash-attn-action" href={it.href}>
                {it.action}
                <Icon name="chevron-right" size="sm" />
              </Link>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
