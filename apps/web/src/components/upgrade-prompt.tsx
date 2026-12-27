'use client';

import { Button, Modal } from '@barakah/ui';
import { useTranslations } from 'next-intl';
import Link from 'next/link';
import { useEffect } from 'react';
import { api } from '@/lib/api';
import { useSession } from '@/lib/session';

export type UpgradeArea =
  | 'quick_sales'
  | 'customers'
  | 'suppliers'
  | 'bills_payouts'
  | 'financial_reports'
  | 'inventory'
  | 'invoicing'
  | 'staff_management'
  | 'branch_management'
  | 'bank_reconciliation'
  | 'hr_payroll'
  | 'automated_reminders'
  | 'sidebar_card';

export const UPGRADE_PROMPTS: Record<
  UpgradeArea,
  { title: string; message: string; badge: string }
> = {
  quick_sales: {
    title: 'Quick Sales',
    message: 'Your business is growing. Upgrade to record more sales.',
    badge: 'Higher Limits',
  },
  customers: {
    title: 'Customers',
    message: 'Upgrade to accommodate more customers.',
    badge: 'Grow Sales',
  },
  suppliers: {
    title: 'Suppliers',
    message: 'Upgrade to expand your supplier network.',
    badge: 'Scale Purchases',
  },
  bills_payouts: {
    title: 'Bills & Payouts',
    message: 'Unlock higher transaction limits.',
    badge: 'Higher Limits',
  },
  financial_reports: {
    title: 'Financial Reports',
    message: 'Unlock deeper insights into your business performance.',
    badge: 'Advanced Analytics',
  },
  inventory: {
    title: 'Inventory Management',
    message: 'Upgrade to take full control of your inventory.',
    badge: 'Starter & Above',
  },
  invoicing: {
    title: 'Branded Invoicing',
    message: 'Give your business a professional identity with branded invoices.',
    badge: 'Pro Branding',
  },
  staff_management: {
    title: 'Staff Management',
    message: 'Growing your team? Upgrade to accommodate more employees.',
    badge: 'Multi-User',
  },
  branch_management: {
    title: 'Branch Management',
    message: 'Upgrade to manage multiple business locations.',
    badge: 'Multi-Branch',
  },
  bank_reconciliation: {
    title: 'Bank Reconciliation',
    message: 'Unlock advanced bank reconciliation.',
    badge: 'Auto-Match',
  },
  hr_payroll: {
    title: 'HR & Payroll',
    message: 'Upgrade to simplify employee and payroll management.',
    badge: 'Starter & Above',
  },
  automated_reminders: {
    title: 'Automated Reminders',
    message: 'Save time by automating your payment reminders.',
    badge: 'Automation',
  },
  sidebar_card: {
    title: 'Upgrade Your Plan',
    message: 'Unlock unlimited documents, Inventory, HR, Payroll, and multi-user access.',
    badge: 'Go Pro',
  },
};

const trackedImpressions = new Set<string>();

export function trackUpgradeEvent(area: UpgradeArea, eventType: 'impression' | 'click') {
  if (eventType === 'impression') {
    if (trackedImpressions.has(area)) return;
    trackedImpressions.add(area);
  }
  void api('/billing/upgrade-prompts/track', {
    method: 'POST',
    body: { area, eventType },
  }).catch(() => undefined);
}

/** True when the current business is on Free Bookkeeping. */
export function useIsFreeBookkeeping(): boolean {
  const { hasModule, can } = useSession();
  return can('billing:subscription:read') && !hasModule('foundation') && !hasModule('hr');
}

/**
 * Branded Barakah Suite Green & Gold contextual upgrade banner.
 * Automatically hides on paid plans and logs impression + click analytics.
 */
export function UpgradeBanner({
  area,
  compact = false,
  onNavigate,
}: {
  area: UpgradeArea;
  compact?: boolean;
  onNavigate?: () => void;
}) {
  const isFree = useIsFreeBookkeeping();
  const tu = useTranslations('upgrade');
  const copy = UPGRADE_PROMPTS[area];

  useEffect(() => {
    if (isFree) trackUpgradeEvent(area, 'impression');
  }, [isFree, area]);

  if (!isFree) return null;

  return (
    <aside
      aria-label={`${copy.title} upgrade prompt`}
      style={{
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 12,
        padding: compact ? '10px 14px' : '12px 16px',
        marginBlock: compact ? '0 12px' : '0 16px',
        borderRadius: 12,
        background: 'linear-gradient(135deg, #123828 0%, #1b543b 100%)',
        border: '1px solid rgba(216, 168, 46, 0.55)',
        color: '#f5faf7',
        boxShadow: '0 4px 14px rgba(18, 56, 40, 0.12)',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <span
          style={{
            fontSize: 10,
            fontWeight: 800,
            letterSpacing: '0.07em',
            textTransform: 'uppercase',
            padding: '3px 8px',
            borderRadius: 999,
            background: '#d8a82e',
            color: '#123828',
          }}
        >
          {copy.badge}
        </span>
        <span style={{ fontSize: 13, fontWeight: 500, lineHeight: 1.4 }}>
          {tu(`areas.${area}`)}
        </span>
      </div>
      <Link
        href="/billing"
        onClick={() => {
          trackUpgradeEvent(area, 'click');
          onNavigate?.();
        }}
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 6,
          padding: '7px 14px',
          borderRadius: 8,
          background: '#d8a82e',
          color: '#123828',
          fontWeight: 700,
          fontSize: 12,
          textDecoration: 'none',
          whiteSpace: 'nowrap',
        }}
      >
        {tu('upgradeNow')}
      </Link>
    </aside>
  );
}

/**
 * Branded Green & Gold modal triggered when a Free Bookkeeping user clicks a locked
 * sidebar module (Inventory, HR, Payroll) or restricted Pro feature.
 */
export function UpgradePromptModal({
  area,
  open,
  onClose,
}: {
  area: UpgradeArea | null;
  open: boolean;
  onClose: () => void;
}) {
  const tu = useTranslations('upgrade');
  useEffect(() => {
    if (open && area) trackUpgradeEvent(area, 'impression');
  }, [open, area]);

  if (!area) return null;
  const copy = UPGRADE_PROMPTS[area];

  return (
    <Modal open={open} onClose={onClose} title={copy.title}>
      <div className="stack-md">
        <div
          style={{
            padding: 18,
            borderRadius: 12,
            background: 'linear-gradient(135deg, #123828 0%, #1f6b45 100%)',
            border: '1px solid rgba(216, 168, 46, 0.65)',
            color: '#ffffff',
          }}
        >
          <span
            style={{
              display: 'inline-block',
              fontSize: 10,
              fontWeight: 800,
              letterSpacing: '0.08em',
              textTransform: 'uppercase',
              padding: '3px 9px',
              borderRadius: 999,
              background: '#d8a82e',
              color: '#123828',
              marginBottom: 10,
            }}
          >
            {copy.badge}
          </span>
          <p style={{ margin: 0, fontSize: 16, fontWeight: 600, lineHeight: 1.45 }}>
            {tu(`areas.${area}`)}
          </p>
          <p style={{ margin: '8px 0 0', fontSize: 13, color: '#d4e8dd', lineHeight: 1.5 }}>
            {tu('modalSubtext')}
          </p>
        </div>

        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
          <Button type="button" variant="ghost" onClick={onClose}>
            {tu('maybeLater')}
          </Button>
          <Link
            href="/billing"
            onClick={() => {
              trackUpgradeEvent(area, 'click');
              onClose();
            }}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              padding: '9px 18px',
              borderRadius: 8,
              background: '#1f6b45',
              border: '1px solid #d8a82e',
              color: '#ffffff',
              fontWeight: 700,
              fontSize: 13,
              textDecoration: 'none',
            }}
          >
            {tu('upgradeNow')}
          </Link>
        </div>
      </div>
    </Modal>
  );
}
