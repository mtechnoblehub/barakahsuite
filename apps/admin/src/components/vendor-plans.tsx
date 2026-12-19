'use client';

import {
  Alert,
  Badge,
  Button,
  Card,
  formatNaira,
  Icon,
  Modal,
  MoneyField,
  parseNairaToKobo,
  Skeleton,
  TextField,
  useToast,
} from '@barakah/ui';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { act, ApiError, get } from '@/lib/api';

interface VendorPlan {
  tier: 'basic' | 'standard' | 'premium';
  name: string;
  monthlyPriceKobo: string;
  maxProducts: number;
  erpDiscountBps: number;
  gracePeriodDays: number;
  activeVendors: number;
  updatedAt: string;
}

interface Form {
  name: string;
  monthlyNaira: string;
  maxProducts: string;
  erpDiscountPercent: string;
  gracePeriodDays: string;
}

const toForm = (p: VendorPlan): Form => ({
  name: p.name,
  monthlyNaira: (Number(p.monthlyPriceKobo) / 100).toString(),
  maxProducts: String(p.maxProducts),
  erpDiscountPercent: String(p.erpDiscountBps / 100),
  gracePeriodDays: String(p.gracePeriodDays),
});

/** The Vendor Network plans (basic, standard, premium): monthly price, product limit, ERP discount and grace period. */
export function VendorPlans() {
  const toast = useToast();
  const [plans, setPlans] = useState<VendorPlan[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<VendorPlan | null>(null);
  const [form, setForm] = useState<Form | null>(null);
  const [saving, setSaving] = useState(false);

  const load = useCallback(
    () =>
      get<{ plans: VendorPlan[] }>('/admin/vendor-plans')
        .then((r) => {
          setPlans(r.plans);
          setError(null);
        })
        .catch((e) =>
          setError(e instanceof ApiError ? e.message : 'The vendor plans could not be loaded.'),
        ),
    [],
  );
  useEffect(() => void load(), [load]);

  const open = (p: VendorPlan) => {
    setEditing(p);
    setForm(toForm(p));
  };

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!editing || !form) return;
    const kobo = parseNairaToKobo(form.monthlyNaira || '0');
    const discount = Number(form.erpDiscountPercent);
    if (kobo === null || kobo < 0n) return toast('Enter a valid monthly price.', 'danger');
    if (!Number.isFinite(discount) || discount < 0 || discount > 50)
      return toast('The ERP discount must be between 0% and 50%.', 'danger');
    setSaving(true);
    try {
      await act('PATCH', `/admin/vendor-plans/${editing.tier}`, {
        name: form.name.trim(),
        monthlyPriceKobo: kobo.toString(),
        maxProducts: Number(form.maxProducts),
        erpDiscountBps: Math.round(discount * 100),
        gracePeriodDays: Number(form.gracePeriodDays),
      });
      toast(`Saved ${form.name.trim()}`, 'success');
      setEditing(null);
      await load();
    } catch (err) {
      toast((err as Error).message, 'danger');
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="stack" style={{ marginBlockStart: 32 }}>
      <div>
        <h2 className="h3" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <Icon name="store" size="sm" /> Vendor plans
        </h2>
        <p className="muted small">
          What businesses pay each month to list on the Vendor Network. A new price applies from a
          vendor&apos;s next payment; the period they already paid for is kept.
        </p>
      </div>
      {error && <Alert tone="danger">{error}</Alert>}
      {!plans && !error && <Skeleton lines={4} />}
      {plans && (
        <Card>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Plan</th>
                  <th className="num-col">Monthly</th>
                  <th className="num-col">Products</th>
                  <th className="num-col">ERP discount</th>
                  <th className="num-col">Grace</th>
                  <th className="num-col">Active vendors</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {plans.map((p) => (
                  <tr key={p.tier}>
                    <td>
                      <strong>{p.name}</strong> <Badge tone="neutral">{p.tier}</Badge>
                    </td>
                    <td className="num-col money">{formatNaira(p.monthlyPriceKobo)}</td>
                    <td className="num-col">{p.maxProducts.toLocaleString()}</td>
                    <td className="num-col">{p.erpDiscountBps / 100}%</td>
                    <td className="num-col">{p.gracePeriodDays} days</td>
                    <td className="num-col">{p.activeVendors}</td>
                    <td className="num-col">
                      <Button small variant="ghost" onClick={() => open(p)}>
                        <Icon name="pencil" size="sm" /> Edit
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      <Modal
        open={Boolean(editing)}
        onClose={() => setEditing(null)}
        title={editing ? `Edit ${editing.name}` : 'Edit vendor plan'}
      >
        {form && (
          <form onSubmit={save} style={{ display: 'grid', gap: 14 }}>
            <TextField
              label="Plan name"
              name="name"
              required
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
            />
            <MoneyField
              label="Monthly price (₦)"
              name="monthlyNaira"
              required
              value={form.monthlyNaira}
              onChange={(e) => setForm({ ...form, monthlyNaira: e.target.value })}
            />
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 12 }}>
              <TextField
                label="Product limit"
                name="maxProducts"
                type="number"
                min={1}
                required
                value={form.maxProducts}
                onChange={(e) => setForm({ ...form, maxProducts: e.target.value })}
              />
              <TextField
                label="ERP discount (%)"
                name="erpDiscountPercent"
                type="number"
                min={0}
                max={50}
                step="0.01"
                required
                value={form.erpDiscountPercent}
                onChange={(e) => setForm({ ...form, erpDiscountPercent: e.target.value })}
              />
              <TextField
                label="Grace period (days)"
                name="gracePeriodDays"
                type="number"
                min={0}
                max={30}
                required
                value={form.gracePeriodDays}
                onChange={(e) => setForm({ ...form, gracePeriodDays: e.target.value })}
              />
            </div>
            <p className="muted small">
              The ERP discount is taken off the price when the business also has an active or trial
              Barakah Suite subscription.
            </p>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <Button type="button" variant="ghost" onClick={() => setEditing(null)}>
                Cancel
              </Button>
              <Button type="submit" disabled={saving}>
                {saving ? 'Saving…' : 'Save'}
              </Button>
            </div>
          </form>
        )}
      </Modal>
    </section>
  );
}
