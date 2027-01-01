'use client';
import {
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
import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { showDate } from '@/lib/invoice-form';
import { useSession } from '@/lib/session';
import { ExportRows } from '@/components/list-export';
import { TaxCalendar } from '@/components/tax-calendar';
import { TaxToPay } from '@/components/tax-to-pay';

interface TaxRate {
  id: string;
  code: string;
  name: string;
  tax_type: 'vat' | 'wht' | 'wht_vat' | 'cit' | 'edt' | 'other';
  rate_bps: number;
  is_default: boolean;
  is_active: boolean;
  effective_from: string | null;
  effective_to: string | null;
}
const period = (r: TaxRate) =>
  r.effective_from && r.effective_to
    ? `${showDate(r.effective_from)} to ${showDate(r.effective_to)}`
    : r.effective_from
      ? `From ${showDate(r.effective_from)}`
      : r.effective_to
        ? `Until ${showDate(r.effective_to)}`
        : 'Always';

export default function TaxSettingsPage() {
  const toast = useToast();
  const { can } = useSession();
  const [rates, setRates] = useState<TaxRate[]>([]);
  const [loading, setLoading] = useState(true);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [taxType, setTaxType] = useState<'vat' | 'wht' | 'wht_vat' | 'cit' | 'edt' | 'other'>(
    'vat',
  );
  const [ratePct, setRatePct] = useState('7.5');
  const [isDefault, setIsDefault] = useState(false);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [dating, setDating] = useState<TaxRate | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api<{ taxRates: TaxRate[] }>('/accounting/tax-rates');
      setRates(res.taxRates);
    } catch (err) {
      toast((err as Error).message, 'danger');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      const bps = Math.round(Number(ratePct) * 100);
      await api('/accounting/tax-rates', {
        method: 'POST',
        body: {
          code: code.trim(),
          name: name.trim(),
          taxType,
          rateBps: bps,
          isDefault,
          effectiveFrom: from || null,
          effectiveTo: to || null,
        },
      });
      toast('Tax rate added', 'success');
      setOpen(false);
      setCode('');
      setName('');
      await load();
    } catch (err) {
      toast((err as Error).message, 'danger');
    } finally {
      setBusy(false);
    }
  }

  async function saveDates(e: FormEvent) {
    e.preventDefault();
    if (!dating) return;
    setBusy(true);
    try {
      await api(`/accounting/tax-rates/${dating.id}`, {
        method: 'PATCH',
        body: { effectiveFrom: from || null, effectiveTo: to || null },
      });
      toast(`Dates saved for ${dating.code}`, 'success');
      setDating(null);
      await load();
    } catch (err) {
      toast((err as Error).message, 'danger');
    } finally {
      setBusy(false);
    }
  }
  const openWith = (r: TaxRate | null) => {
    setFrom(r?.effective_from ?? '');
    setTo(r?.effective_to ?? '');
    if (r) setDating(r);
    else setOpen(true);
  };
  const dates = (
    <div className="form-row">
      <TextField
        label="First day"
        type="date"
        value={from}
        onChange={(e) => setFrom(e.target.value)}
        hint="Blank: no start."
      />
      <TextField
        label="Last day"
        type="date"
        value={to}
        onChange={(e) => setTo(e.target.value)}
        hint="Blank: no end."
      />
    </div>
  );

  async function toggleActive(r: TaxRate) {
    setBusy(true);
    try {
      await api(`/accounting/tax-rates/${r.id}`, {
        method: 'PATCH',
        body: { isActive: !r.is_active },
      });
      toast(`Updated ${r.code}`, 'info');
      await load();
    } catch (err) {
      toast((err as Error).message, 'danger');
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <PageHead
        title="Tax rates & payments"
        sub="Record tax you have paid or got back, and set the rates used on invoices and bills."
        actions={
          <div className="actions">
            <ExportRows
              fileName="tax-rates"
              rows={rates}
              columns={[
                { title: 'Code', value: (r) => r.code },
                { title: 'Name', value: (r) => r.name },
                { title: 'Type', value: (r) => r.tax_type.toUpperCase() },
                { title: 'Rate %', value: (r) => r.rate_bps / 100 },
                { title: 'First day', value: (r) => r.effective_from ?? '' },
                { title: 'Last day', value: (r) => r.effective_to ?? '' },
                { title: 'Default', value: (r) => (r.is_default ? 'Yes' : 'No') },
                { title: 'Active', value: (r) => (r.is_active ? 'Yes' : 'No') },
              ]}
            />
            {can('accounting:account:create') && (
              <Button onClick={() => openWith(null)}>Add tax rate</Button>
            )}
          </div>
        }
      />

      <TaxToPay />
      <TaxCalendar />

      {loading && <Skeleton lines={5} />}

      {!loading && (
        <Card>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Code</th>
                  <th>Name</th>
                  <th>Type</th>
                  <th className="num">Rate</th>
                  <th>In force</th>
                  <th>Flags</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {rates.map((r) => (
                  <tr key={r.id}>
                    <td>
                      <code>{r.code}</code>
                    </td>
                    <td>
                      <strong>{r.name}</strong>
                    </td>
                    <td>{r.tax_type.toUpperCase()}</td>
                    <td className="num">{(r.rate_bps / 100).toFixed(2)}%</td>
                    <td>{period(r)}</td>
                    <td>
                      <div style={{ display: 'flex', gap: 6 }}>
                        <Badge tone={r.is_active ? 'success' : 'neutral'}>
                          {r.is_active ? 'Active' : 'Inactive'}
                        </Badge>
                        {r.is_default && <Badge tone="info">Default</Badge>}
                      </div>
                    </td>
                    <td>
                      {can('accounting:account:edit') && (
                        <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }}>
                          <Button
                            small
                            variant="ghost"
                            disabled={busy}
                            aria-label={`Dates of ${r.code}`}
                            onClick={() => openWith(r)}
                          >
                            Dates
                          </Button>
                          <Button
                            small
                            variant="secondary"
                            disabled={busy}
                            onClick={() => void toggleActive(r)}
                          >
                            {r.is_active ? 'Disable' : 'Enable'}
                          </Button>
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      <Modal open={open} onClose={() => setOpen(false)} title="Create tax rate">
        <form onSubmit={submit} style={{ display: 'grid', gap: 12 }}>
          <TextField
            label="Tax code"
            required
            placeholder="e.g. WHT-NG-02"
            value={code}
            onChange={(e) => setCode(e.target.value)}
          />
          <TextField
            label="Display name"
            required
            placeholder="WHT Construction (2%)"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <SelectField
            label="Tax type"
            value={taxType}
            onChange={(e) => setTaxType(e.target.value as TaxRate['tax_type'])}
          >
            <option value="vat">VAT</option>
            <option value="wht">WHT (Withholding Tax)</option>
            <option value="wht_vat">Withholding VAT (at source)</option>
            <option value="cit">CIT</option>
            <option value="edt">EDT</option>
            <option value="other">Other</option>
          </SelectField>
          <TextField
            label="Rate (%)"
            type="number"
            step="0.01"
            min="0"
            max="100"
            required
            value={ratePct}
            onChange={(e) => setRatePct(e.target.value)}
          />
          {dates}
          <label style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 13 }}>
            <input
              type="checkbox"
              checked={isDefault}
              onChange={(e) => setIsDefault(e.target.checked)}
            />
            Set as default for this tax type
          </label>
          <div className="actions" style={{ justifyContent: 'flex-end' }}>
            <Button type="button" variant="secondary" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" loading={busy}>
              Save tax rate
            </Button>
          </div>
        </form>
      </Modal>
      <Modal
        open={dating !== null}
        onClose={() => setDating(null)}
        title={`When ${dating?.name ?? ''} applies`}
      >
        <form onSubmit={saveDates} style={{ display: 'grid', gap: 12 }}>
          <p className="small muted">
            New invoices dated outside these days do not offer this rate. When a rate changes, end
            this one and add the new rate from the next day.
          </p>
          {dates}
          <div className="actions" style={{ justifyContent: 'flex-end' }}>
            <Button type="button" variant="secondary" onClick={() => setDating(null)}>
              Cancel
            </Button>
            <Button type="submit" loading={busy}>
              Save dates
            </Button>
          </div>
        </form>
      </Modal>
    </>
  );
}
