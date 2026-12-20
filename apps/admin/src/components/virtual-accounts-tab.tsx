'use client';
import {
  Alert,
  Badge,
  Button,
  Card,
  EmptyState,
  SelectField,
  Skeleton,
  Stat,
  TextField,
  formatNaira,
  useToast,
} from '@barakah/ui';
import { useCallback, useEffect, useState } from 'react';
import { act, ApiError, get, qs } from '@/lib/api';

interface PartnerBank {
  key: string;
  name: string;
  enabled: boolean;
  sortOrder: number;
  accounts: number;
  connected: boolean;
}
interface VirtualAccountRow {
  tenantId: string;
  business: string;
  bankKey: string;
  bankName: string;
  status: 'pending' | 'active' | 'failed' | 'suspended' | 'closed';
  accountNumber: string | null;
  attempts: number;
  lastError: string | null;
  openedAt: string | null;
  requestedAt: string;
  received: string;
  payments: number;
}

const STATUS_TONE: Record<
  VirtualAccountRow['status'],
  'success' | 'info' | 'danger' | 'warning' | 'neutral'
> = {
  active: 'success',
  pending: 'info',
  failed: 'danger',
  suspended: 'warning',
  closed: 'neutral',
};
const STATUS_LABEL: Record<VirtualAccountRow['status'], string> = {
  active: 'Active',
  pending: 'Being opened',
  failed: 'Failed',
  suspended: 'Suspended',
  closed: 'Closed',
};

const message = (e: unknown, fallback: string) => (e instanceof ApiError ? e.message : fallback);

/** Partner banks offered at sign-up, and the virtual accounts businesses hold with them. */
export function VirtualAccountsTab() {
  const toast = useToast();
  const [banks, setBanks] = useState<{ provider: string | null; banks: PartnerBank[] } | null>(
    null,
  );
  const [list, setList] = useState<{
    counts: Record<string, number>;
    accounts: VirtualAccountRow[];
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState('');
  const [bank, setBank] = useState('');
  const [q, setQ] = useState('');
  const [busy, setBusy] = useState<string | null>(null);

  const loadBanks = useCallback(async () => {
    try {
      setBanks(await get('/admin/virtual-accounts/banks'));
    } catch (e) {
      setError(message(e, 'Could not load the partner banks'));
    }
  }, []);
  const loadList = useCallback(async () => {
    try {
      setList(
        await get(
          `/admin/virtual-accounts${qs({ status: status || undefined, bank: bank || undefined, q: q.trim() || undefined })}`,
        ),
      );
    } catch (e) {
      setError(message(e, 'Could not load the virtual accounts'));
    }
  }, [status, bank, q]);

  useEffect(() => {
    void loadBanks();
  }, [loadBanks]);
  useEffect(() => {
    const t = setTimeout(() => void loadList(), 250);
    return () => clearTimeout(t);
  }, [loadList]);

  const toggle = async (b: PartnerBank) => {
    setBusy(b.key);
    try {
      setBanks(
        await act('PATCH', `/admin/virtual-accounts/banks/${b.key}`, { enabled: !b.enabled }),
      );
      toast(
        `${b.name} ${b.enabled ? 'switched off' : 'switched on'} for new businesses`,
        'success',
      );
    } catch (e) {
      toast(message(e, 'Could not change the bank'), 'danger');
    } finally {
      setBusy(null);
    }
  };
  const retry = async (a: VirtualAccountRow) => {
    setBusy(a.tenantId);
    try {
      const r = await act<{ outcome: string }>(
        'POST',
        `/admin/virtual-accounts/${a.tenantId}/retry`,
      );
      toast(
        r.outcome === 'active'
          ? `Opened ${a.business}'s account`
          : `Still not opened (${r.outcome}). Try again later`,
        r.outcome === 'active' ? 'success' : 'danger',
      );
      await loadList();
    } catch (e) {
      toast(message(e, 'Could not retry'), 'danger');
    } finally {
      setBusy(null);
    }
  };

  return (
    <div style={{ display: 'grid', gap: 16 }}>
      {error && <Alert tone="danger">{error}</Alert>}
      {banks && !banks.provider && (
        <Alert tone="warning">
          No virtual account provider is configured on this server (VIRTUAL_ACCOUNT_PROVIDER is
          off), so sign-up does not offer a bank.
        </Alert>
      )}

      <Card title="Partner banks">
        <p className="small muted">
          A bank is offered at sign-up only when it is switched on here and the server holds its
          Mtech credentials.
        </p>
        {!banks ? (
          <Skeleton lines={3} />
        ) : (
          <div className="table-wrap" tabIndex={0} role="region" aria-label="Partner banks">
            <table className="table">
              <thead>
                <tr>
                  <th>Bank</th>
                  <th>Connection</th>
                  <th>Offered at sign-up</th>
                  <th className="num-col">Accounts</th>
                  <th>
                    <span className="visually-hidden">Action</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {banks.banks.map((b) => (
                  <tr key={b.key}>
                    <td>
                      <strong>{b.name}</strong>
                    </td>
                    <td>
                      {b.connected ? (
                        <Badge tone="success">Connected</Badge>
                      ) : (
                        <Badge tone="warning">No credentials</Badge>
                      )}
                    </td>
                    <td>
                      {b.enabled && b.connected ? (
                        <Badge tone="success">Yes</Badge>
                      ) : (
                        <Badge tone="neutral">{b.enabled ? 'On, not connected' : 'Off'}</Badge>
                      )}
                    </td>
                    <td className="num-col">{b.accounts}</td>
                    <td>
                      <Button
                        variant={b.enabled ? 'secondary' : 'primary'}
                        small
                        loading={busy === b.key}
                        onClick={() => void toggle(b)}
                      >
                        {b.enabled ? 'Switch off' : 'Switch on'}
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <div className="stats">
        <Stat label="Active" icon="circle-check" value={list?.counts.active ?? 0} />
        <Stat label="Being opened" icon="hourglass" chip="blue" value={list?.counts.pending ?? 0} />
        <Stat label="Failed" icon="circle-alert" chip="red" value={list?.counts.failed ?? 0} />
      </div>

      <Card title="Businesses' virtual accounts">
        <div
          className="toolbar"
          style={{ display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'flex-end' }}
        >
          <TextField
            label="Search"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Name or account no."
          />
          <SelectField label="Status" value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="">All</option>
            {Object.entries(STATUS_LABEL).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </SelectField>
          <SelectField label="Bank" value={bank} onChange={(e) => setBank(e.target.value)}>
            <option value="">All banks</option>
            {banks?.banks.map((b) => (
              <option key={b.key} value={b.key}>
                {b.name}
              </option>
            ))}
          </SelectField>
        </div>
        {!list ? (
          <Skeleton lines={4} />
        ) : list.accounts.length === 0 ? (
          <EmptyState icon="landmark" title="No virtual accounts match" />
        ) : (
          <div className="table-wrap" tabIndex={0} role="region" aria-label="Virtual accounts">
            <table className="table">
              <thead>
                <tr>
                  <th>Business</th>
                  <th>Bank</th>
                  <th>Account number</th>
                  <th>Status</th>
                  <th className="num-col">Received</th>
                  <th>
                    <span className="visually-hidden">Action</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {list.accounts.map((a) => (
                  <tr key={a.tenantId}>
                    <td>
                      <strong>{a.business}</strong>
                      <span className="cell-sub">Requested {a.requestedAt.slice(0, 10)}</span>
                    </td>
                    <td>{a.bankName}</td>
                    <td className="mono">{a.accountNumber ?? '—'}</td>
                    <td>
                      <Badge tone={STATUS_TONE[a.status]}>{STATUS_LABEL[a.status]}</Badge>
                      {a.lastError && a.status !== 'active' && (
                        <span className="cell-sub" title={a.lastError}>
                          {a.attempts} attempt{a.attempts === 1 ? '' : 's'}:{' '}
                          {a.lastError.slice(0, 80)}
                        </span>
                      )}
                    </td>
                    <td className="num-col">
                      {formatNaira(a.received)}
                      <span className="cell-sub">
                        {a.payments} payment{a.payments === 1 ? '' : 's'}
                      </span>
                    </td>
                    <td>
                      {(a.status === 'failed' || a.status === 'pending') && (
                        <Button
                          variant="secondary"
                          small
                          loading={busy === a.tenantId}
                          onClick={() => void retry(a)}
                        >
                          Retry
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
  );
}
