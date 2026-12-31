'use client';

import { Alert, Badge, Button, Card, EmptyState, PageHead, Skeleton, useToast } from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { type FormEvent, useState } from 'react';
import { api } from '@/lib/api';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';
import { lagosToday } from '@/lib/invoice-form';

interface CurrencyInfo {
  code: string;
  name: string;
  symbol: string;
  isBase: boolean;
}

interface CurrencyRateRow {
  id: string;
  currencyCode: string;
  rateToNgn: number;
  effectiveDate: string;
  notes: string | null;
  updatedAt: string;
}

interface CurrenciesResponse {
  enabled: boolean;
  baseCurrency: string;
  supported: CurrencyInfo[];
  rates: CurrencyRateRow[];
  latestByCode: Record<string, number>;
  liveRates: Record<string, number> | null;
  liveUpdatedAt: string | null;
  liveSource: string | null;
}

export default function CurrenciesSettingsPage() {
  const { can } = useSession();
  const toast = useToast();
  const qc = useQueryClient();
  const q = useApi<CurrenciesResponse>('/accounting/currencies');

  const [currencyCode, setCurrencyCode] = useState('USD');
  const [rateToNgn, setRateToNgn] = useState('');
  const [effectiveDate, setEffectiveDate] = useState(() => lagosToday());
  const [notes, setNotes] = useState('');
  const [saving, setSaving] = useState(false);
  const [syncing, setSyncing] = useState(false);

  // Quick FX Converter state
  const [convAmount, setConvAmount] = useState('1000');
  const [convCode, setConvCode] = useState('USD');

  if (!can('org:settings:read')) {
    return <Alert tone="warning">You do not have permission to view currency settings.</Alert>;
  }
  if (q.isPending) return <Skeleton lines={5} />;
  if (q.isError) return <Alert tone="danger">{q.error.message}</Alert>;

  const data = q.data;
  const foreignCurrencies = data.supported.filter((c) => !c.isBase);
  const canEdit = can('org:settings:edit');

  async function syncLiveRates() {
    setSyncing(true);
    try {
      const res = await api<{ synced: number; source: string }>(
        '/accounting/currencies/sync-live',
        {
          method: 'POST',
          body: {},
        },
      );
      toast(`Synced ${res.synced} real-time exchange rates (${res.source})`);
      await qc.invalidateQueries();
    } catch (err) {
      toast((err as Error).message || 'Could not sync live exchange rates', 'danger');
    } finally {
      setSyncing(false);
    }
  }

  async function saveRate(e: FormEvent) {
    e.preventDefault();
    const parsed = Number(rateToNgn);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      toast('Enter a valid exchange rate greater than 0.', 'danger');
      return;
    }
    setSaving(true);
    try {
      await api('/accounting/currencies/rates', {
        method: 'POST',
        body: {
          currencyCode,
          rateToNgn: parsed,
          effectiveDate,
          notes: notes.trim() || undefined,
        },
      });
      toast(`Saved ${currencyCode} rate (1 ${currencyCode} = ₦${parsed.toLocaleString()})`);
      setRateToNgn('');
      setNotes('');
      await qc.invalidateQueries();
    } catch (err) {
      toast((err as Error).message || 'Could not save exchange rate', 'danger');
    } finally {
      setSaving(false);
    }
  }

  async function removeRate(id: string) {
    try {
      await api(`/accounting/currencies/rates/${id}`, { method: 'DELETE' });
      toast('Exchange rate removed');
      await qc.invalidateQueries();
    } catch (err) {
      toast((err as Error).message || 'Could not delete rate', 'danger');
    }
  }

  const activeRate = data.latestByCode[convCode];
  const convertedNgn = activeRate ? (Number(convAmount) || 0) * activeRate : null;

  return (
    <div className="stack-md">
      <PageHead
        title="Currencies & Real-Time Exchange Rates"
        sub="Manage your base currency (NGN) with live market FX rates and optional custom overrides."
        actions={
          data.enabled && canEdit ? (
            <Button onClick={() => void syncLiveRates()} loading={syncing}>
              Sync live rates now
            </Button>
          ) : undefined
        }
      />

      {!data.enabled ? (
        <div
          style={{
            padding: 24,
            borderRadius: 16,
            background: 'linear-gradient(135deg, #123828 0%, #1f6b45 100%)',
            border: '1px solid rgba(216, 168, 46, 0.65)',
            color: '#ffffff',
          }}
        >
          <span
            style={{
              display: 'inline-block',
              fontSize: 11,
              fontWeight: 800,
              letterSpacing: '0.08em',
              textTransform: 'uppercase',
              padding: '3px 10px',
              borderRadius: 999,
              background: '#d8a82e',
              color: '#123828',
              marginBottom: 10,
            }}
          >
            Growth &amp; Enterprise Feature
          </span>
          <h2 style={{ margin: '0 0 8px', fontSize: 22, color: '#fff' }}>
            Real-Time Multi-Currency Support
          </h2>
          <p style={{ margin: '0 0 18px', fontSize: 14, color: '#dcece3', maxWidth: 660 }}>
            Bill international clients and pay foreign suppliers in USD, GBP, EUR, SAR, AED, and
            regional African currencies with automatic real-time exchange rates and NGN ledger
            conversion. Available on <strong>Growth Standard</strong>,{' '}
            <strong>Growth Premium</strong>, and all <strong>Enterprise</strong> plans.
          </p>
          <Link
            href="/billing"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              padding: '10px 18px',
              borderRadius: 8,
              background: '#d8a82e',
              color: '#123828',
              fontWeight: 700,
              fontSize: 13,
              textDecoration: 'none',
            }}
          >
            Upgrade Now →
          </Link>
        </div>
      ) : (
        <>
          <div className="cols-2">
            <Card title="Real-Time Market Rates (to NGN)">
              <p className="small muted" style={{ marginTop: 0 }}>
                Base currency: <strong>NGN (₦)</strong>.{' '}
                {data.liveUpdatedAt ? (
                  <>
                    Live rates fetched from <strong>{data.liveSource}</strong> (updated{' '}
                    {new Date(data.liveUpdatedAt).toLocaleString()}).
                  </>
                ) : (
                  'Showing saved company exchange rates.'
                )}
              </p>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                <Badge tone="success">NGN (₦) · Base</Badge>
                {Object.entries(data.latestByCode)
                  .filter(([code]) => code !== 'NGN')
                  .map(([code, rate]) => (
                    <Badge key={code} tone="info">
                      1 {code} = ₦{rate.toLocaleString('en-NG', { maximumFractionDigits: 2 })}
                    </Badge>
                  ))}
              </div>
            </Card>

            <Card title="Live FX Converter">
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 120px', gap: 8 }}>
                <label className="field">
                  <span>Foreign amount</span>
                  <input
                    className="input"
                    type="number"
                    min={0}
                    step="any"
                    value={convAmount}
                    onChange={(e) => setConvAmount(e.target.value)}
                  />
                </label>
                <label className="field">
                  <span>Currency</span>
                  <select
                    className="input"
                    value={convCode}
                    onChange={(e) => setConvCode(e.target.value)}
                  >
                    {foreignCurrencies.map((c) => (
                      <option key={c.code} value={c.code}>
                        {c.code}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              <div style={{ marginTop: 10, fontSize: 14 }}>
                {convertedNgn !== null ? (
                  <>
                    Equivalent in NGN:{' '}
                    <strong style={{ color: '#1f6b45', fontSize: 16 }}>
                      ₦{convertedNgn.toLocaleString('en-NG', { maximumFractionDigits: 2 })}
                    </strong>
                    <span className="muted small" style={{ marginInlineStart: 8 }}>
                      (1 {convCode} = ₦
                      {activeRate?.toLocaleString('en-NG', { maximumFractionDigits: 2 })})
                    </span>
                  </>
                ) : (
                  <span className="muted small">
                    Set or sync an exchange rate for {convCode} to convert.
                  </span>
                )}
              </div>
            </Card>
          </div>

          {canEdit && (
            <Card title="Manual Exchange Rate Override">
              <form
                onSubmit={(e) => void saveRate(e)}
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
                  gap: 12,
                  alignItems: 'end',
                }}
              >
                <label className="field">
                  <span>Foreign currency</span>
                  <select
                    className="input"
                    value={currencyCode}
                    onChange={(e) => setCurrencyCode(e.target.value)}
                  >
                    {foreignCurrencies.map((c) => (
                      <option key={c.code} value={c.code}>
                        {c.code} — {c.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="field">
                  <span>Rate (₦ per 1 {currencyCode})</span>
                  <input
                    className="input"
                    type="number"
                    min="0.0001"
                    step="any"
                    required
                    placeholder={
                      data.liveRates?.[currencyCode]
                        ? `Live: ${data.liveRates[currencyCode]}`
                        : 'e.g. 1550'
                    }
                    value={rateToNgn}
                    onChange={(e) => setRateToNgn(e.target.value)}
                  />
                </label>
                <label className="field">
                  <span>Effective date</span>
                  <input
                    className="input"
                    type="date"
                    value={effectiveDate}
                    onChange={(e) => setEffectiveDate(e.target.value)}
                  />
                </label>
                <label className="field">
                  <span>Source / note (optional)</span>
                  <input
                    className="input"
                    placeholder="e.g. CBN / agreed bank rate"
                    value={notes}
                    onChange={(e) => setNotes(e.target.value)}
                  />
                </label>
                <Button type="submit" loading={saving}>
                  Save override
                </Button>
              </form>
            </Card>
          )}

          <Card title="Saved Rate History">
            {data.rates.length === 0 ? (
              <EmptyState title="Using live market rates automatically">
                Click <strong>Sync live rates now</strong> above to snapshot today&apos;s live rates
                into your audit log, or add a custom override rate.
              </EmptyState>
            ) : (
              <div className="table-wrap">
                <table className="table table-cards">
                  <thead>
                    <tr>
                      <th>Currency</th>
                      <th>Rate (to NGN)</th>
                      <th>Effective Date</th>
                      <th>Notes</th>
                      {canEdit && <th style={{ textAlign: 'end' }}>Action</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {data.rates.map((r) => (
                      <tr key={r.id}>
                        <td data-label="Currency">
                          <strong>{r.currencyCode}</strong>
                        </td>
                        <td data-label="Rate (to NGN)">
                          1 {r.currencyCode} = ₦{r.rateToNgn.toLocaleString('en-NG')}
                        </td>
                        <td data-label="Effective Date">{r.effectiveDate}</td>
                        <td data-label="Notes">{r.notes || '—'}</td>
                        {canEdit && (
                          <td data-label="Action" style={{ textAlign: 'end' }}>
                            <Button small variant="ghost" onClick={() => void removeRate(r.id)}>
                              Remove
                            </Button>
                          </td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        </>
      )}
    </div>
  );
}
