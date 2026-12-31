'use client';
import {
  Alert,
  Badge,
  Button,
  Card,
  Modal,
  PageHead,
  SelectField,
  Skeleton,
  TextField,
  useToast,
} from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useState } from 'react';
import { api } from '@/lib/api';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';
import { useSubmit } from '@/lib/use-submit';

interface MarketplaceIntegration {
  id: string;
  provider: 'jumia' | 'jiji' | 'konga' | 'shopify' | 'woocommerce';
  storeName: string;
  apiKeyHint: string | null;
  webhookSecret: string;
  syncInventory: boolean;
  autoInvoice: boolean;
  autoReceipt: boolean;
  isActive: boolean;
  lastSyncedAt: string | null;
}

const PROVIDERS = [
  { key: 'jumia', label: 'Jumia' },
  { key: 'jiji', label: 'Jiji' },
  { key: 'konga', label: 'Konga' },
  { key: 'shopify', label: 'Shopify' },
  { key: 'woocommerce', label: 'WooCommerce' },
] as const;

export default function MarketplaceIntegrationsPage() {
  const { can } = useSession();
  const toast = useToast();
  const qc = useQueryClient();
  const submit = useSubmit();

  const canRead = can('org:settings:read');
  const canEdit = can('org:settings:edit');

  const q = useApi<{ integrations: MarketplaceIntegration[] }>(
    '/accounting/marketplace-integrations',
    undefined,
    { enabled: canRead },
  );

  const [open, setOpen] = useState(false);
  const [provider, setProvider] = useState<MarketplaceIntegration['provider']>('jumia');
  const [storeName, setStoreName] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [syncInventory, setSyncInventory] = useState(true);
  const [autoInvoice, setAutoInvoice] = useState(true);
  const [autoReceipt, setAutoReceipt] = useState(true);

  if (!canRead) {
    return <Alert tone="warning">You do not have permission to view integrations.</Alert>;
  }

  const connect = (e: FormEvent) => {
    e.preventDefault();
    if (!storeName.trim()) return;
    void submit.run(async () => {
      await api('/accounting/marketplace-integrations', {
        method: 'POST',
        body: {
          provider,
          storeName: storeName.trim(),
          apiKey: apiKey.trim() || undefined,
          syncInventory,
          autoInvoice,
          autoReceipt,
        },
      });
      toast('Marketplace integration connected');
      setOpen(false);
      setStoreName('');
      setApiKey('');
      await qc.invalidateQueries({ queryKey: ['/accounting/marketplace-integrations'] });
    });
  };

  const toggleActive = (m: MarketplaceIntegration) => {
    void submit.run(async () => {
      await api(`/accounting/marketplace-integrations/${m.id}`, {
        method: 'PATCH',
        body: { isActive: !m.isActive },
      });
      toast(m.isActive ? 'Integration paused' : 'Integration activated');
      await qc.invalidateQueries({ queryKey: ['/accounting/marketplace-integrations'] });
    });
  };

  return (
    <>
      <PageHead
        title="Marketplace integrations"
        sub="Connect external marketplaces such as Jumia and Jiji. Incoming orders automatically update Inventory, issue an Invoice, and record the Receipt."
        actions={
          canEdit ? (
            <Button variant="primary" onClick={() => setOpen(true)}>
              Connect marketplace
            </Button>
          ) : undefined
        }
      />

      {q.isPending ? (
        <Skeleton lines={4} />
      ) : q.isError ? (
        <Alert tone="danger">Could not load marketplace integrations.</Alert>
      ) : q.data.integrations.length === 0 ? (
        <Card>
          <p className="muted" style={{ margin: 0 }}>
            No marketplaces connected yet. Connect Jumia, Jiji, Konga, Shopify, or WooCommerce to
            automatically sync orders into Invoices, Inventory, and Receipts.
          </p>
        </Card>
      ) : (
        <div style={{ display: 'grid', gap: 12 }}>
          {q.data.integrations.map((m) => (
            <Card key={m.id}>
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  flexWrap: 'wrap',
                  gap: 12,
                }}
              >
                <div>
                  <strong>
                    {PROVIDERS.find((p) => p.key === m.provider)?.label ?? m.provider} —{' '}
                    {m.storeName}
                  </strong>{' '}
                  <Badge tone={m.isActive ? 'success' : 'neutral'}>
                    {m.isActive ? 'Connected' : 'Paused'}
                  </Badge>
                  <div className="muted small" style={{ marginTop: 4 }}>
                    Webhook endpoint:{' '}
                    <code>/accounting/marketplace-integrations/{m.id}/sync-order</code>
                  </div>
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 8 }}>
                    {m.syncInventory && <Badge tone="neutral">Inventory sync</Badge>}
                    {m.autoInvoice && <Badge tone="neutral">Auto-invoice</Badge>}
                    {m.autoReceipt && <Badge tone="neutral">Auto-receipt</Badge>}
                  </div>
                </div>
                {canEdit && (
                  <Button
                    small
                    variant="secondary"
                    loading={submit.pending}
                    onClick={() => toggleActive(m)}
                  >
                    {m.isActive ? 'Pause' : 'Resume'}
                  </Button>
                )}
              </div>
            </Card>
          ))}
        </div>
      )}

      <Modal open={open} onClose={() => setOpen(false)} title="Connect marketplace integration">
        {submit.message && <Alert tone="danger">{submit.message}</Alert>}
        <form onSubmit={connect}>
          <div className="form-grid">
            <SelectField
              label="Marketplace"
              value={provider}
              onChange={(e) => setProvider(e.target.value as MarketplaceIntegration['provider'])}
            >
              {PROVIDERS.map((p) => (
                <option key={p.key} value={p.key}>
                  {p.label}
                </option>
              ))}
            </SelectField>
            <TextField
              label="Store name"
              placeholder="e.g. Barakah Jumia Official Store"
              value={storeName}
              onChange={(e) => setStoreName(e.target.value)}
              required
            />
            <div className="full">
              <TextField
                label="API key / Seller token (optional)"
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                hint="Stored securely; used to authenticate outbound inventory and order sync."
              />
            </div>
          </div>
          <div style={{ display: 'grid', gap: 8, marginBlock: 12 }}>
            <label style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              <input
                type="checkbox"
                checked={syncInventory}
                onChange={(e) => setSyncInventory(e.target.checked)}
              />
              <span>Automatically deduct Inventory on incoming orders</span>
            </label>
            <label style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              <input
                type="checkbox"
                checked={autoInvoice}
                onChange={(e) => setAutoInvoice(e.target.checked)}
              />
              <span>Automatically create and issue Sales Invoice</span>
            </label>
            <label style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              <input
                type="checkbox"
                checked={autoReceipt}
                onChange={(e) => setAutoReceipt(e.target.checked)}
              />
              <span>Automatically record Receipt for settled marketplace orders</span>
            </label>
          </div>
          <div className="modal-actions">
            <Button type="button" variant="secondary" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" loading={submit.pending}>
              Connect
            </Button>
          </div>
        </form>
      </Modal>
    </>
  );
}
