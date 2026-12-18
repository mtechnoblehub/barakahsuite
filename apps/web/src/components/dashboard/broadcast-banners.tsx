'use client';

import { Icon } from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { api } from '@/lib/api';
import { showDate } from '@/lib/invoice-form';
import { useApi } from '@/lib/queries';

interface BroadcastItem {
  id: string;
  title: string;
  body: string | null;
  createdAt: string;
}

/**
 * Displays unread platform-wide broadcast announcements at the top of the dashboard.
 * Dismissing a banner marks the underlying system notification as read.
 */
export function BroadcastBanners() {
  const t = useTranslations('dashboard');
  const qc = useQueryClient();
  const { data } = useApi<{ data: BroadcastItem[] }>('/notifications/broadcasts');
  const [dismissed, setDismissed] = useState<string[]>([]);

  const items = (data?.data ?? []).filter((b) => !dismissed.includes(b.id));
  if (items.length === 0) return null;

  const dismiss = async (id: string) => {
    setDismissed((prev) => [...prev, id]);
    try {
      await api('/notifications/read', { method: 'POST', body: { ids: [id] } });
      await qc.invalidateQueries({ queryKey: ['/notifications/broadcasts'] });
      await qc.invalidateQueries({ queryKey: ['/notifications/unread-count'] });
      await qc.invalidateQueries({ queryKey: ['/notifications'] });
    } catch {
      // keep dismissed locally even if network flickers
    }
  };

  return (
    <div
      style={{ display: 'flex', flexDirection: 'column', gap: '0.625rem', marginBottom: '1rem' }}
      aria-label={t('announcement')}
    >
      {items.map((item) => (
        <div
          key={item.id}
          role="region"
          aria-label={item.title}
          style={{
            display: 'flex',
            alignItems: 'flex-start',
            justifyContent: 'space-between',
            gap: '0.875rem',
            padding: '0.875rem 1.125rem',
            borderRadius: '12px',
            border: '1px solid rgba(13, 92, 58, 0.22)',
            background:
              'linear-gradient(135deg, rgba(13, 92, 58, 0.08) 0%, rgba(212, 163, 43, 0.1) 100%)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'flex-start', gap: '0.75rem', minWidth: 0 }}>
            <span
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                width: '2rem',
                height: '2rem',
                borderRadius: '999px',
                background: 'var(--brand, #0D5C3A)',
                color: '#fff',
                flexShrink: 0,
                marginTop: '0.125rem',
              }}
              aria-hidden="true"
            >
              <Icon name="bell" size="sm" />
            </span>
            <div style={{ minWidth: 0 }}>
              <div
                style={{
                  display: 'flex',
                  flexWrap: 'wrap',
                  alignItems: 'center',
                  gap: '0.5rem',
                  marginBottom: '0.2rem',
                }}
              >
                <span
                  style={{
                    fontSize: '0.6875rem',
                    fontWeight: 700,
                    letterSpacing: '0.04em',
                    textTransform: 'uppercase',
                    padding: '0.125rem 0.5rem',
                    borderRadius: '999px',
                    background: 'rgba(13, 92, 58, 0.14)',
                    color: 'var(--brand, #0D5C3A)',
                  }}
                >
                  {t('announcement')}
                </span>
                <strong style={{ fontSize: '0.9375rem', color: 'var(--ink, #111827)' }}>
                  {item.title}
                </strong>
                <span className="muted small">{showDate(item.createdAt.slice(0, 10))}</span>
              </div>
              {item.body && (
                <p
                  style={{
                    margin: 0,
                    fontSize: '0.875rem',
                    lineHeight: 1.45,
                    color: 'var(--ink-2, #374151)',
                    whiteSpace: 'pre-wrap',
                  }}
                >
                  {item.body}
                </p>
              )}
            </div>
          </div>
          <button
            type="button"
            onClick={() => void dismiss(item.id)}
            aria-label={t('dismiss')}
            title={t('dismiss')}
            style={{
              background: 'transparent',
              border: 'none',
              padding: '0.25rem',
              borderRadius: '6px',
              cursor: 'pointer',
              color: 'var(--muted, #6b7280)',
              flexShrink: 0,
            }}
          >
            <Icon name="x" size="sm" />
          </button>
        </div>
      ))}
    </div>
  );
}
