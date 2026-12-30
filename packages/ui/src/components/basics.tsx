import type { HTMLAttributes, ReactNode } from 'react';
import { Icon } from './icon';

export type Tone = 'success' | 'warning' | 'danger' | 'info' | 'neutral';

export function Alert({
  tone = 'info',
  children,
  live,
}: {
  tone?: Exclude<Tone, 'neutral'>;
  children: ReactNode;
  live?: boolean;
}) {
  return (
    <div
      className={`alert alert-${tone}`}
      role={tone === 'danger' || tone === 'warning' || live ? 'alert' : 'status'}
    >
      {/* one box for the message, so bold words, links and amounts stay inside the sentence */}
      <div className="alert-text">{children}</div>
    </div>
  );
}

export function Badge({ tone = 'neutral', children }: { tone?: Tone; children: ReactNode }) {
  return <span className={`badge badge-${tone}`}>{children}</span>;
}

export { StatusBadge } from './status-badge';

export { buttonClass, READ_ONLY_REASON } from './button-class';
export { Button, ReadOnlyProvider, useReadOnly } from './button';

export function PageHead({
  title,
  sub,
  actions,
}: {
  title: string;
  sub?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div className="page-head">
      <div>
        <h1>{title}</h1>
        {sub && <p className="sub">{sub}</p>}
      </div>
      {actions && <div className="actions">{actions}</div>}
    </div>
  );
}

export function Card({
  title,
  children,
  ...rest
}: { title?: string; children: ReactNode } & HTMLAttributes<HTMLElement>) {
  return (
    <section {...rest} className={`card${rest.className ? ` ${rest.className}` : ''}`}>
      {title && <h2>{title}</h2>}
      {children}
    </section>
  );
}

export function EmptyState({
  icon = 'receipt',
  title,
  children,
  action,
}: {
  icon?: string;
  title: string;
  children?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="empty">
      <Icon name={icon} size="lg" />
      <h2>{title}</h2>
      {children && <p>{children}</p>}
      {action}
    </div>
  );
}

export function Skeleton({ lines = 3 }: { lines?: number }) {
  return (
    <div aria-busy="true" aria-live="polite">
      <span className="visually-hidden">Loading</span>
      {Array.from({ length: lines }, (_, i) => (
        <div
          key={i}
          className="skeleton"
          style={{ blockSize: 16, marginBlock: 10, inlineSize: `${90 - i * 12}%` }}
        />
      ))}
    </div>
  );
}

export function Stat({
  label,
  value,
  hint,
  icon,
  chip,
  tone,
}: {
  label: string;
  value: ReactNode;
  hint?: ReactNode;
  /** what the figure is about; required so no card falls back to a meaningless default (WEB-05) */
  icon: string;
  chip?: 'gold' | 'red' | 'blue';
  tone?: 'danger';
}) {
  return (
    <div className="card stat lift">
      <div className="top">
        <span className="label">{label}</span>
        <span className={`chip${chip ? ` ${chip}` : ''}`}>
          <Icon name={icon} />
        </span>
      </div>
      <div
        className="value money"
        style={tone === 'danger' ? { color: 'var(--danger-text)' } : undefined}
      >
        {value}
      </div>
      {hint && <span className="muted small">{hint}</span>}
    </div>
  );
}

/**
 * Money lives with the display currency it reads, in a client module, so a server-rendered page (the
 * public invoice, waybill and appeal pages) can still render <Money> as a component.
 */
export { Money } from './display-currency';
