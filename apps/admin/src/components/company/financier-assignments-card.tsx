'use client';
import { Alert, Badge, Button, Card, useToast } from '@barakah/ui';
import { useCallback, useEffect, useState } from 'react';
import { act, get, post } from '@/lib/api';
import { when } from '@/lib/companies';

interface FinancierUser {
  id: string;
  name: string;
  email: string;
  activeAssignments: number;
}

interface Assignment {
  id: string;
  financierStaffId: string;
  financierName: string;
  financierEmail: string;
  assignedByName: string | null;
  assignedAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
  notes: string | null;
  active: boolean;
}

export function FinancierAssignmentsCard({ companyId }: { companyId: string }) {
  const toast = useToast();
  const [financiers, setFinanciers] = useState<FinancierUser[]>([]);
  const [assignments, setAssignments] = useState<Assignment[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [selectedId, setSelectedId] = useState('');
  const [expiresDate, setExpiresDate] = useState('');
  const [notes, setNotes] = useState('');

  const load = useCallback(() => {
    setLoading(true);
    setError(null);
    void Promise.all([
      get<{ financiers: FinancierUser[] }>('/admin/financiers'),
      get<{ assignments: Assignment[] }>(`/admin/companies/${companyId}/financiers`),
    ])
      .then(([fRes, aRes]) => {
        setFinanciers(fRes.financiers);
        setAssignments(aRes.assignments);
      })
      .catch((e) => setError(e instanceof Error ? e.message : 'Could not load financiers'))
      .finally(() => setLoading(false));
  }, [companyId]);

  useEffect(() => {
    load();
  }, [load]);

  const assign = async () => {
    if (!selectedId) return;
    setBusy(true);
    setError(null);
    try {
      await post(`/admin/companies/${companyId}/financiers`, {
        financierStaffId: selectedId,
        expiresAt: expiresDate ? `${expiresDate}T23:59:59.000Z` : undefined,
        notes: notes.trim() || undefined,
      });
      toast('Financier assigned to this business');
      setSelectedId('');
      setExpiresDate('');
      setNotes('');
      load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not assign financier');
    } finally {
      setBusy(false);
    }
  };

  const revoke = async (assignmentId: string) => {
    setBusy(true);
    setError(null);
    try {
      await act('DELETE', `/admin/companies/${companyId}/financiers/${assignmentId}`);
      toast('Financier access revoked');
      load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not revoke assignment');
    } finally {
      setBusy(false);
    }
  };

  const active = assignments.filter((a) => a.active);

  return (
    <Card title="Assigned financiers">
      <p className="muted small" style={{ marginTop: 0 }}>
        Assign a Financier account so they can review this business&apos;s financial records,
        funding application, and profile. Financiers cannot see any business not assigned to them.
      </p>

      {error && <Alert tone="danger">{error}</Alert>}

      {loading ? (
        <p className="muted small">Loading financier assignments…</p>
      ) : (
        <>
          {active.length === 0 ? (
            <p className="muted small">No financier is currently assigned to this business.</p>
          ) : (
            <ul
              style={{ listStyle: 'none', padding: 0, margin: '0 0 12px', display: 'grid', gap: 8 }}
            >
              {active.map((a) => (
                <li
                  key={a.id}
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: 12,
                    padding: '8px 10px',
                    border: '1px solid var(--border)',
                    borderRadius: 'var(--r-md)',
                  }}
                >
                  <div>
                    <strong>{a.financierName}</strong> <Badge tone="success">Active</Badge>
                    <div className="muted small">
                      {a.financierEmail} · Assigned {when(a.assignedAt)}
                      {a.expiresAt ? ` · Expires ${when(a.expiresAt)}` : ''}
                    </div>
                    {a.notes && <div className="muted small">{a.notes}</div>}
                  </div>
                  <Button
                    type="button"
                    small
                    variant="secondary"
                    disabled={busy}
                    onClick={() => void revoke(a.id)}
                  >
                    Revoke
                  </Button>
                </li>
              ))}
            </ul>
          )}

          {financiers.length === 0 ? (
            <p className="muted small">
              No active staff accounts have the <strong>Financier</strong> role yet. Create or
              invite one under <strong>Settings and staff</strong> with role{' '}
              <strong>Financier</strong>.
            </p>
          ) : (
            <div style={{ display: 'grid', gap: 8 }}>
              <label className="field" style={{ margin: 0 }}>
                <span>Financier</span>
                <select
                  className="input"
                  value={selectedId}
                  onChange={(e) => setSelectedId(e.target.value)}
                >
                  <option value="">Choose a financier…</option>
                  {financiers.map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.name} ({f.email})
                    </option>
                  ))}
                </select>
              </label>
              <div className="form-grid">
                <label className="field" style={{ margin: 0 }}>
                  <span>Access expires (optional)</span>
                  <input
                    className="input"
                    type="date"
                    value={expiresDate}
                    onChange={(e) => setExpiresDate(e.target.value)}
                  />
                </label>
                <label className="field" style={{ margin: 0 }}>
                  <span>Note (optional)</span>
                  <input
                    className="input"
                    placeholder="e.g. Murabaha facility review"
                    value={notes}
                    onChange={(e) => setNotes(e.target.value)}
                  />
                </label>
              </div>
              <div>
                <Button
                  type="button"
                  small
                  variant="primary"
                  loading={busy}
                  disabled={!selectedId}
                  onClick={() => void assign()}
                >
                  Assign financier
                </Button>
              </div>
            </div>
          )}
        </>
      )}
    </Card>
  );
}
