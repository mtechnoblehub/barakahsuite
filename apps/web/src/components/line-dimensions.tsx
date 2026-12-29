'use client';
import type { Dimensions } from '@/lib/journal-ui';

/** What a ledger line belongs to, in small text under its account or description. */
export function LineDimensions({ d, contact = true }: { d: Dimensions; contact?: boolean }) {
  const parts = [contact && d.contact, d.project, d.fund, d.department, d.branch].filter(Boolean);
  return parts.length ? <div className="muted small">{parts.join(' · ')}</div> : null;
}
