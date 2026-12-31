'use client';
import {
  Badge,
  Button,
  Card,
  EmptyState,
  formatNaira,
  Modal,
  MoneyField,
  PageHead,
  parseNairaToKobo,
  SelectField,
  Skeleton,
  StatusBadge,
  TextAreaField,
  TextField,
  useToast,
} from '@barakah/ui';
import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { ProductTermsAccept } from '@/components/product-terms';
import { api } from '@/lib/api';
import { COVERAGE_TYPES, coverageLabel } from '@/lib/takaful';
import { lagosToday } from '@/lib/invoice-form';

interface TakafulProvider {
  id: string;
  name: string;
  license_no: string | null;
  contact_email: string | null;
  website: string | null;
}

interface TakafulPolicy {
  id: string;
  provider_id: string;
  provider_name: string;
  policy_no: string;
  programme_name: string;
  coverage_type: 'general' | 'family' | 'motor' | 'marine' | 'fire' | 'cargo' | 'micro';
  contribution_kobo: string;
  coverage_amount_kobo: string;
  start_date: string;
  end_date: string;
  status: 'draft' | 'active' | 'expired' | 'cancelled';
  notes: string | null;
}

const today = () => lagosToday();

function addOneYear(iso: string): string {
  const [y, m, d] = iso.split('-').map(Number);
  if (!y || !m || !d) return iso;
  const dt = new Date(Date.UTC(y + 1, m - 1, d));
  return dt.toISOString().slice(0, 10);
}

export default function TakafulPage() {
  const toast = useToast();
  const [providers, setProviders] = useState<TakafulProvider[]>([]);
  const [policies, setPolicies] = useState<TakafulPolicy[]>([]);
  const [loading, setLoading] = useState(true);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  const [providerId, setProviderId] = useState('');
  const [coverageType, setCoverageType] = useState<TakafulPolicy['coverage_type']>('general');
  const [programmeName, setProgrammeName] = useState('');
  const [coverageAmt, setCoverageAmt] = useState('');
  const [annualDate, setAnnualDate] = useState(today());
  const [notes, setNotes] = useState('');
  const [terms, setTerms] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api<{ providers: TakafulProvider[]; policies: TakafulPolicy[] }>(
        '/islamic/takaful',
      );
      setProviders(res.providers);
      setPolicies(res.policies);
      if (res.providers.length > 0 && !providerId) setProviderId(res.providers[0]!.id);
    } catch (err) {
      toast((err as Error).message, 'danger');
    } finally {
      setLoading(false);
    }
  }, [providerId]);

  useEffect(() => {
    void load();
  }, [load]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const covKobo = parseNairaToKobo(coverageAmt);
    if (covKobo === null) {
      toast('Enter a valid asset cost', 'danger');
      return;
    }
    if (coverageType === 'family' && !notes.trim()) {
      toast('Describe the family cover you want', 'danger');
      return;
    }
    setBusy(true);
    try {
      await api('/islamic/takaful/policies', {
        method: 'POST',
        body: {
          providerId,
          programmeName: programmeName.trim(),
          coverageType,
          contributionKobo: '0',
          coverageAmountKobo: covKobo.toString(),
          startDate: annualDate,
          endDate: addOneYear(annualDate),
          notes: notes.trim() || undefined,
          termsVersion: terms,
        },
      });
      toast('Takaful policy enrolled', 'success');
      setOpen(false);
      setProgrammeName('');
      setCoverageAmt('');
      setNotes('');
      await load();
    } catch (err) {
      toast((err as Error).message, 'danger');
    } finally {
      setBusy(false);
    }
  }

  async function setStatus(id: string, status: TakafulPolicy['status']) {
    setBusy(true);
    try {
      await api(`/islamic/takaful/policies/${id}`, { method: 'PATCH', body: { status } });
      toast(`Policy updated to ${status}`, 'info');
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
        title="Takaful Coverage"
        sub="Browse approved NAICOM-licensed Takaful operators and manage your Shari'ah-compliant risk protection policies."
        actions={<Button onClick={() => setOpen(true)}>Enroll Takaful policy</Button>}
      />

      {loading && <Skeleton lines={5} />}

      {!loading && (
        <div style={{ display: 'grid', gap: 16 }}>
          <Card title="Recognised Takaful Providers">
            <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
              {providers.map((p) => (
                <div
                  key={p.id}
                  style={{
                    border: '1px solid var(--border)',
                    borderRadius: 8,
                    padding: '10px 14px',
                    minWidth: 220,
                  }}
                >
                  <strong>{p.name}</strong>
                  <div className="small muted">{p.license_no ?? 'Licensed Operator'}</div>
                  {p.contact_email && <div className="small muted">{p.contact_email}</div>}
                </div>
              ))}
            </div>
          </Card>

          <Card title="Company Policies">
            {policies.length === 0 ? (
              <EmptyState title="No Takaful policies enrolled">
                Enroll a general, cargo, motor, or family Takaful policy above.
              </EmptyState>
            ) : (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Policy No</th>
                      <th>What is covered</th>
                      <th>Provider</th>
                      <th>Type</th>
                      <th className="num">Contribution</th>
                      <th className="num">Asset cost</th>
                      <th>Term</th>
                      <th>Status</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {policies.map((p) => (
                      <tr key={p.id}>
                        <td>
                          <code>{p.policy_no}</code>
                        </td>
                        <td>
                          <strong>{p.programme_name}</strong>
                          {p.coverage_type === 'family' && p.notes && (
                            <div className="small muted">{p.notes}</div>
                          )}
                        </td>
                        <td>{p.provider_name}</td>
                        <td>
                          <Badge tone="info">{coverageLabel(p.coverage_type)}</Badge>
                        </td>
                        <td className="num num-col">{formatNaira(p.contribution_kobo)}</td>
                        <td className="num num-col">{formatNaira(p.coverage_amount_kobo)}</td>
                        <td>
                          {p.start_date} → {p.end_date}
                        </td>
                        <td>
                          <StatusBadge status={p.status} />
                        </td>
                        <td>
                          {p.status === 'active' && (
                            <Button
                              small
                              variant="danger"
                              disabled={busy}
                              onClick={() => void setStatus(p.id, 'cancelled')}
                            >
                              Cancel
                            </Button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        </div>
      )}

      <Modal open={open} onClose={() => setOpen(false)} title="Enroll Takaful policy">
        <form onSubmit={submit} style={{ display: 'grid', gap: 12 }}>
          <SelectField
            label="Takaful Provider"
            required
            value={providerId}
            onChange={(e) => setProviderId(e.target.value)}
          >
            {providers.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </SelectField>
          <SelectField
            label="Coverage type"
            value={coverageType}
            onChange={(e) => setCoverageType(e.target.value as TakafulPolicy['coverage_type'])}
          >
            {COVERAGE_TYPES.map((c) => (
              <option key={c.value} value={c.value}>
                {c.label}
              </option>
            ))}
          </SelectField>
          <TextField
            label="What do you want to cover?"
            required
            placeholder={
              coverageType === 'family'
                ? 'e.g. Staff group life cover'
                : 'e.g. Lagos warehouse and delivery van'
            }
            value={programmeName}
            onChange={(e) => setProgrammeName(e.target.value)}
          />
          <MoneyField
            label="Asset cost"
            hint="What the asset cost you, or what it would cost to replace."
            required
            value={coverageAmt}
            onChange={(e) => setCoverageAmt(e.target.value)}
          />
          <TextField
            label="Annual date"
            type="date"
            required
            value={annualDate}
            onChange={(e) => setAnnualDate(e.target.value)}
          />
          {coverageType === 'family' ? (
            <TextAreaField
              label="Describe the cover you want"
              required
              hint="For example: life cover for 12 staff, plus spouses and children."
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
            />
          ) : (
            <TextField
              label="Note (optional)"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
            />
          )}
          <ProductTermsAccept scope="takaful" open={open} accepted={terms} onChange={setTerms} />
          <div className="actions" style={{ justifyContent: 'flex-end' }}>
            <Button type="button" variant="secondary" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" loading={busy} disabled={!terms}>
              Enroll policy
            </Button>
          </div>
        </form>
      </Modal>
    </>
  );
}
