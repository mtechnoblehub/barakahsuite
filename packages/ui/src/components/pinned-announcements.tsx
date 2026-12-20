'use client';
import { Icon } from './icon';

export interface PinnedAnnouncementItem {
  id: string;
  style: 'news' | 'warning' | 'update';
  title: string;
  body: string;
  linkUrl: string | null;
  linkLabel: string | null;
}

const ICON: Record<PinnedAnnouncementItem['style'], string> = {
  news: 'sparkles',
  warning: 'triangle-alert',
  update: 'refresh-cw',
};

/**
 * Banners staff pin from the Admin Console: shown at the top of every page until staff end them, and never mixed
 * with everyday notifications. They cannot be dismissed. An 'update' banner offers to reload the page, so people
 * pick up a new version.
 */
export function PinnedAnnouncements({
  items,
  label,
  refreshLabel,
}: {
  items: PinnedAnnouncementItem[];
  /** names the region for screen readers, e.g. "Announcements" */
  label: string;
  refreshLabel: string;
}) {
  if (!items.length) return null;
  return (
    <section className="pinned-announcements" aria-label={label}>
      {items.map((a) => (
        <div
          key={a.id}
          className={`pinned-announcement pinned-${a.style}`}
          role={a.style === 'warning' ? 'alert' : 'status'}
        >
          <span className="pinned-icon" aria-hidden="true">
            <Icon name={ICON[a.style]} size="sm" />
          </span>
          <div className="pinned-text">
            <strong>{a.title}</strong>
            <span>{a.body}</span>
          </div>
          <div className="pinned-actions">
            {a.linkUrl && a.linkLabel && (
              <a
                className="btn btn-sm btn-secondary"
                href={a.linkUrl}
                {...(a.linkUrl.startsWith('https://')
                  ? { target: '_blank', rel: 'noopener noreferrer' }
                  : {})}
              >
                {a.linkLabel}
              </a>
            )}
            {a.style === 'update' && (
              <button
                type="button"
                className="btn btn-sm btn-primary"
                onClick={() => window.location.reload()}
              >
                {refreshLabel}
              </button>
            )}
          </div>
        </div>
      ))}
    </section>
  );
}
