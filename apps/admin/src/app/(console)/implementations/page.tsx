'use client';

import {
  Alert,
  Badge,
  Button,
  Card,
  EmptyState,
  formatNaira,
  Modal,
  PageHead,
  SelectField,
  Skeleton,
  StatusBadge,
  TextField,
  useToast,
} from '@barakah/ui';
import Link from 'next/link';
import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { CompanySelect } from '@/components/company-select';
import { act, ApiError, get } from '@/lib/api';

type ImplStatus = 'pending' | 'in_progress' | 'completed' | 'on_hold';

interface MyImplRow {
  id: string;
  tenant_id: string;
  company_name: string;
  status: ImplStatus;
  sessions_conducted: number;
  assigned_at: string;
  started_at: string | null;
  completed_at: string | null;
  notes: string | null;
  updated_at: string;
}

interface ReferredCustomerRow {
  id: string;
  name: string;
  ownerEmail: string | null;
  ownerPhone: string | null;
  createdAt: string;
  planName: string | null;
  subscriptionStatus: string;
  totalPaidKobo: string;
  paymentCount: number;
  isPaying: boolean;
}

interface MyImplResponse {
  profile: {
    department: string;
    salesCode: string | null;
    commissionBps: number;
  };
  demosCompleted: number;
  teamDemosCompleted?: number;
  implementations: MyImplRow[];
  referredCustomers?: ReferredCustomerRow[];
}

const APP_BASE = (process.env.NEXT_PUBLIC_APP_URL ?? 'https://app.barakahsuite.com').replace(
  /\/$/,
  '',
);

export default function MyImplementationsPage() {
  const toast = useToast();
  const [data, setData] = useState<MyImplResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [open, setOpen] = useState(false);
  const [tenantId, setTenantId] = useState('');
  const [status, setStatus] = useState<ImplStatus>('in_progress');
  const [sessions, setSessions] = useState('1');
  const [notes, setNotes] = useState('');

  const load = useCallback(async () => {
    try {
      const res = await get<MyImplResponse>('/admin/staff-performance/my-implementations');
      setData(res);
      setError(null);
    } catch (err) {
      setError((err as ApiError).message);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (!tenantId) {
      toast('Select a company first.', 'danger');
      return;
    }
    setBusy(true);
    try {
      await act('POST', '/admin/staff-performance/my-implementations', {
        tenantId,
        status,
        sessionsConducted: Math.max(0, Number(sessions) || 0),
        notes: notes.trim() || undefined,
      });
      toast('Implementation activity saved — your KPI count has been updated.', 'success');
      setOpen(false);
      setTenantId('');
      setStatus('in_progress');
      setSessions('1');
      setNotes('');
      await load();
    } catch (err) {
      toast((err as ApiError).message, 'danger');
    } finally {
      setBusy(false);
    }
  }

  async function markCompleted(row: MyImplRow) {
    setBusy(true);
    try {
      await act('POST', '/admin/staff-performance/my-implementations', {
        tenantId: row.tenant_id,
        status: 'completed',
        sessionsConducted: Math.max(1, row.sessions_conducted),
        notes: row.notes || undefined,
      });
      toast(`Marked ${row.company_name} implementation as completed.`, 'success');
      await load();
    } catch (err) {
      toast((err as ApiError).message, 'danger');
    } finally {
      setBusy(false);
    }
  }

  function editRow(row: MyImplRow) {
    setTenantId(row.tenant_id);
    setStatus(row.status);
    setSessions(String(row.sessions_conducted));
    setNotes(row.notes ?? '');
    setOpen(true);
  }

  const completedCount = data?.implementations.filter((r) => r.status === 'completed').length ?? 0;
  const activeCount = data?.implementations.filter((r) => r.status !== 'completed').length ?? 0;

  return (
    <>
      <PageHead
        title="My Implementations"
        sub="Log and update the company implementations you are handling. Completed implementations and demos automatically count toward your performance KPIs."
        actions={
          <div className="actions">
            <Link className="btn btn-secondary" href="/requests">
              Demo requests
            </Link>
            <Button
              onClick={() => {
                setTenantId('');
                setStatus('in_progress');
                setSessions('1');
                setNotes('');
                setOpen(true);
              }}
            >
              Log implementation
            </Button>
          </div>
        }
      />

      {error && <Alert tone="danger">{error}</Alert>}

      {!data && !error ? (
        <Skeleton lines={5} />
      ) : data ? (
        <>
          <div className="stats" style={{ marginBottom: 16 }}>
            <div className="stat">
              <div className="stat-label">Implementations Completed</div>
              <div className="stat-value">{completedCount}</div>
              <div className="stat-hint">{activeCount} in progress / pending</div>
            </div>
            <div className="stat">
              <div className="stat-label">My Demos Completed</div>
              <div className="stat-value">{data.demosCompleted}</div>
              <div className="stat-hint">
                {typeof data.teamDemosCompleted === 'number'
                  ? `Team total: ${data.teamDemosCompleted} · `
                  : 'Logged from '}
                <Link className="link" href="/requests">
                  Demo requests
                </Link>
              </div>
            </div>
            {data.profile.salesCode && (
              <div className="stat">
                <div className="stat-label">Your Sales Referral Code</div>
                <div className="stat-value" style={{ fontSize: '1.25rem' }}>
                  <code>{data.profile.salesCode}</code>
                </div>
                <div className="stat-hint">
                  <button
                    type="button"
                    className="link"
                    style={{ background: 'none', border: 0, padding: 0, cursor: 'pointer' }}
                    onClick={() => {
                      const url = `${APP_BASE}/signup?ref=${encodeURIComponent(data.profile.salesCode!)}`;
                      void navigator.clipboard?.writeText(url);
                      toast('Sign-up referral link copied', 'success');
                    }}
                  >
                    Copy customer sign-up link
                  </button>
                </div>
              </div>
            )}
          </div>

          {(data.profile.salesCode ||
            (data.referredCustomers && data.referredCustomers.length > 0)) && (
            <div style={{ marginBottom: 16 }}>
              <Card title={`My Referred Customers (${data.referredCustomers?.length ?? 0})`}>
                <p className="small muted" style={{ marginTop: 0 }}>
                  Businesses that registered using your sales referral link or code.
                </p>
                {!data.referredCustomers || data.referredCustomers.length === 0 ? (
                  <EmptyState icon="users" title="No customers signed up with your link yet">
                    Share your sign-up referral link above — anyone who registers through it will
                    appear here automatically.
                  </EmptyState>
                ) : (
                  <div className="table-wrap">
                    <table className="table">
                      <thead>
                        <tr>
                          <th>Company</th>
                          <th>Signed up</th>
                          <th>Plan &amp; Status</th>
                          <th>Payment</th>
                          <th className="num">Total Paid</th>
                        </tr>
                      </thead>
                      <tbody>
                        {data.referredCustomers.map((c) => (
                          <tr key={c.id}>
                            <td>
                              <Link className="link" href={`/companies/${c.id}`}>
                                <strong>{c.name}</strong>
                              </Link>
                              <div className="small muted">
                                {c.ownerEmail ?? c.ownerPhone ?? '—'}
                              </div>
                            </td>
                            <td className="small muted">
                              {new Date(c.createdAt).toLocaleDateString('en-NG', {
                                dateStyle: 'medium',
                              })}
                            </td>
                            <td>
                              <div>{c.planName ?? 'No plan'}</div>
                              <StatusBadge status={c.subscriptionStatus} />
                            </td>
                            <td>
                              <Badge tone={c.isPaying ? 'success' : 'warning'}>
                                {c.isPaying ? `Paid (${c.paymentCount})` : 'Not paid yet'}
                              </Badge>
                            </td>
                            <td className="num">
                              <strong>{formatNaira(c.totalPaidKobo)}</strong>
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

          <Card title="Assigned & Logged Implementations">
            {data.implementations.length === 0 ? (
              <EmptyState icon="briefcase" title="No implementations logged yet">
                Click <strong>Log implementation</strong> to record a company you are onboarding or
                training.
              </EmptyState>
            ) : (
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Company</th>
                      <th>Status</th>
                      <th className="num">Sessions</th>
                      <th>Completed</th>
                      <th>Notes</th>
                      <th className="num">Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.implementations.map((row) => (
                      <tr key={row.id}>
                        <td>
                          <Link className="link" href={`/companies/${row.tenant_id}`}>
                            <strong>{row.company_name}</strong>
                          </Link>
                        </td>
                        <td>
                          <StatusBadge status={row.status} />
                        </td>
                        <td className="num">{row.sessions_conducted}</td>
                        <td className="small muted">
                          {row.completed_at
                            ? new Date(row.completed_at).toLocaleDateString('en-NG', {
                                dateStyle: 'medium',
                              })
                            : '—'}
                        </td>
                        <td className="small">{row.notes || '—'}</td>
                        <td className="num">
                          <div className="actions" style={{ justifyContent: 'flex-end' }}>
                            <Button small variant="secondary" onClick={() => editRow(row)}>
                              Update
                            </Button>
                            {row.status !== 'completed' && (
                              <Button small loading={busy} onClick={() => void markCompleted(row)}>
                                Mark completed
                              </Button>
                            )}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        </>
      ) : null}

      <Modal open={open} title="Log / Update Implementation" onClose={() => setOpen(false)}>
        <form onSubmit={onSubmit} className="stack-form">
          <CompanySelect
            label="Company"
            value={tenantId}
            onChange={(id) => setTenantId(id)}
            required
          />
          <div className="form-row">
            <SelectField
              label="Status"
              value={status}
              onChange={(e) => setStatus(e.target.value as ImplStatus)}
            >
              <option value="pending">Pending</option>
              <option value="in_progress">In Progress</option>
              <option value="completed">Completed</option>
              <option value="on_hold">On Hold</option>
            </SelectField>
            <TextField
              label="Training / onboarding sessions"
              type="number"
              min="0"
              value={sessions}
              onChange={(e) => setSessions(e.target.value)}
            />
          </div>
          <TextField
            label="Notes"
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            placeholder="Modules configured, training completed, or blockers"
          />
          <div className="actions" style={{ justifyContent: 'flex-end' }}>
            <Button type="button" variant="secondary" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" loading={busy}>
              Save implementation
            </Button>
          </div>
        </form>
      </Modal>
    </>
  );
}
