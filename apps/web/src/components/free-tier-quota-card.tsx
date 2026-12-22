'use client';

import { Alert, Badge, Button, Card, Modal, useToast } from '@barakah/ui';
import { useState } from 'react';
import { api, apiFile, saveFile } from '@/lib/api';
import { showDate } from '@/lib/invoice-form';
import type { Subscription } from '@/lib/types';

type FreeQuota = NonNullable<Subscription['usage']['freeTierQuota']>;

export function FreeTierQuotaCard({
  quota,
  canEdit,
  onChanged,
}: {
  quota: FreeQuota;
  canEdit: boolean;
  onChanged: () => Promise<void>;
}) {
  const toast = useToast();
  const [downloading, setDownloading] = useState(false);
  const [resetOpen, setResetOpen] = useState(false);
  const [confirmText, setConfirmText] = useState('');
  const [resetting, setResetting] = useState(false);

  async function downloadBackup() {
    setDownloading(true);
    try {
      const { blob, fileName } = await apiFile('/privacy/business-export');
      saveFile(blob, fileName);
      toast('Backup downloaded! You can now reset your Free Bookkeeping cycle if needed.');
      await onChanged();
    } catch (e) {
      toast((e as Error).message || 'Could not download business backup', 'danger');
    } finally {
      setDownloading(false);
    }
  }

  async function confirmReset() {
    if (confirmText.trim().toUpperCase() !== 'RESET') {
      toast('Type RESET to confirm.', 'danger');
      return;
    }
    setResetting(true);
    try {
      const res = await api<{ documentsWiped: number }>('/billing/free-tier/reset', {
        method: 'POST',
        body: { confirm: 'RESET' },
      });
      toast(
        `Free Bookkeeping cycle reset (${res.documentsWiped.toLocaleString()} documents cleared).`,
      );
      setResetOpen(false);
      setConfirmText('');
      await onChanged();
    } catch (e) {
      toast((e as Error).message || 'Could not reset Free tier cycle', 'danger');
    } finally {
      setResetting(false);
    }
  }

  const tone =
    quota.limitReached || quota.cycleEnded
      ? 'danger'
      : quota.percentUsed >= 95
        ? 'warning'
        : quota.percentUsed >= 80
          ? 'info'
          : 'success';

  const breakdownItems = [
    ['Invoices', quota.breakdown.invoices],
    ['Receipts', quota.breakdown.receipts],
    ['Credit notes', quota.breakdown.creditNotes],
    ['Bills', quota.breakdown.bills],
    ['Expenses', quota.breakdown.expenses],
    ['Journals', quota.breakdown.journals],
    ['Waybills', quota.breakdown.waybills],
  ] as const;

  return (
    <Card>
      <div className="card-head">
        <div>
          <h2>Free Bookkeeping monthly document quota</h2>
          <p className="small muted" style={{ margin: 0 }}>
            Month: {showDate(quota.cycleStartedAt)} – {showDate(quota.cycleEndsAt)} · Resets
            automatically on {showDate(quota.cycleEndsAt)}
          </p>
        </div>
        <Badge tone={tone}>
          {quota.used.toLocaleString()} / {quota.limit.toLocaleString()} ({quota.percentUsed}%)
        </Badge>
      </div>

      <div style={{ marginBlock: '12px 16px' }}>
        <div className="progress" aria-label="Monthly document usage">
          <i style={{ inlineSize: `${quota.percentUsed}%` }} />
        </div>
        <div
          className="small muted"
          style={{ display: 'flex', justifyContent: 'space-between', marginTop: 6 }}
        >
          <span>{quota.remaining.toLocaleString()} documents remaining this month</span>
          <span>Resets automatically on {showDate(quota.cycleEndsAt)}</span>
        </div>
      </div>

      {quota.limitReached && (
        <Alert tone="danger">
          <strong>Monthly Free limit reached.</strong> You have used all{' '}
          {quota.limit.toLocaleString()} sales documents for this month. Existing records stay
          viewable, and new sales documents are paused until you either{' '}
          <strong>upgrade to a paid plan</strong> or wait until{' '}
          <strong>{showDate(quota.cycleEndsAt)}</strong> when your monthly allowance resets.
        </Alert>
      )}

      {!quota.limitReached && quota.percentUsed >= 80 && (
        <Alert tone="warning">
          You have used <strong>{quota.percentUsed}%</strong> of your {quota.limit.toLocaleString()}
          -document monthly Free limit. Upgrade anytime for unlimited records, or your allowance
          resets automatically on <strong>{showDate(quota.cycleEndsAt)}</strong>.
        </Alert>
      )}

      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))',
          gap: 10,
          marginBlock: 14,
          fontSize: 12,
        }}
      >
        {[
          { label: 'Sales documents / mo', used: quota.used, limit: quota.limit },
          ...(quota.supplierBills
            ? [
                {
                  label: 'Supplier bills / mo',
                  used: quota.supplierBills.used,
                  limit: quota.supplierBills.limit,
                },
              ]
            : []),
          ...(quota.customers
            ? [
                {
                  label: 'Active customers',
                  used: quota.customers.used,
                  limit: quota.customers.limit,
                },
              ]
            : []),
          ...(quota.suppliers
            ? [
                {
                  label: 'Active suppliers',
                  used: quota.suppliers.used,
                  limit: quota.suppliers.limit,
                },
              ]
            : []),
        ].map((m) => {
          const pct = Math.min(100, Math.round((m.used / Math.max(1, m.limit)) * 100));
          return (
            <div
              key={m.label}
              style={{
                padding: '10px 12px',
                borderRadius: 10,
                background: 'var(--surface-subtle)',
                border: '1px solid var(--border)',
              }}
            >
              <div className="muted" style={{ marginBottom: 4 }}>
                {m.label}
              </div>
              <div style={{ fontWeight: 700, fontSize: 14, color: 'var(--ink)', marginBottom: 6 }}>
                {m.used.toLocaleString()} / {m.limit.toLocaleString()}
              </div>
              <div className="progress" style={{ blockSize: 5 }}>
                <i style={{ inlineSize: `${pct}%` }} />
              </div>
            </div>
          );
        })}
        <div
          style={{
            padding: '10px 12px',
            borderRadius: 10,
            background: 'var(--surface-subtle)',
            border: '1px solid var(--border)',
          }}
        >
          <div className="muted" style={{ marginBottom: 4 }}>
            Items &amp; services
          </div>
          <div style={{ fontWeight: 700, fontSize: 14, color: 'var(--primary)' }}>Unlimited</div>
        </div>
      </div>

      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          gap: 8,
          marginBlock: '0 14px',
          fontSize: 12,
        }}
      >
        {breakdownItems.map(([label, count]) => (
          <span
            key={label}
            style={{
              padding: '4px 10px',
              borderRadius: 999,
              background: 'var(--surface-subtle)',
              border: '1px solid var(--border)',
              color: 'var(--ink)',
            }}
          >
            {label}: <strong>{count}</strong>
          </span>
        ))}
      </div>

      {canEdit && (
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
            paddingTop: 12,
            borderTop: '1px solid var(--border, #e5ece8)',
          }}
        >
          <div className="small">
            <strong>2-step annual reset:</strong> 1) Download your full ZIP backup, then 2) Reset to
            wipe transactional records and start a fresh {quota.limit.toLocaleString()}-document
            year.
            {quota.exportDownloadedAt && (
              <div className="muted" style={{ marginTop: 2 }}>
                Backup downloaded on {showDate(quota.exportDownloadedAt)}
                {quota.canResetNow ? ' — reset unlocked.' : ' — download a fresh backup to reset.'}
              </div>
            )}
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <Button
              variant="secondary"
              small
              loading={downloading}
              onClick={() => void downloadBackup()}
            >
              1. Download full backup (ZIP)
            </Button>
            <Button
              variant="danger"
              small
              disabled={!quota.canResetNow}
              onClick={() => setResetOpen(true)}
            >
              2. Reset &amp; start new year
            </Button>
          </div>
        </div>
      )}

      <Modal
        open={resetOpen}
        onClose={() => setResetOpen(false)}
        title="Reset Free Bookkeeping cycle?"
      >
        <div className="stack-md">
          <Alert tone="warning">
            This permanently deletes your Free Bookkeeping transactional records (invoices,
            receipts, credit notes, bills, expenses, manual journals, waybills, and bank statement
            imports) and resets your counter to <strong>0 / {quota.limit.toLocaleString()}</strong>.
          </Alert>
          <p className="small muted">
            <strong>Kept intact:</strong> your company profile, login account, chart of accounts,
            customers, suppliers, items, bank account definitions, and subscription. Make sure you
            have opened and verified the ZIP backup you just downloaded.
          </p>
          <label className="field">
            <span>Type RESET to confirm</span>
            <input
              className="input"
              value={confirmText}
              onChange={(e) => setConfirmText(e.target.value)}
              placeholder="RESET"
            />
          </label>
          <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
            <Button variant="ghost" onClick={() => setResetOpen(false)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              loading={resetting}
              disabled={confirmText.trim().toUpperCase() !== 'RESET'}
              onClick={() => void confirmReset()}
            >
              Wipe records &amp; start new year
            </Button>
          </div>
        </div>
      </Modal>
    </Card>
  );
}
