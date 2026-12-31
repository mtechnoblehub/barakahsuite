'use client';
import {
  JOURNAL_CURRENCIES,
  MEMORANDUM_REGISTER_CODES,
  MEMORANDUM_REGISTERS,
  type MemorandumRegisterCode,
  type MemorandumStatus,
} from '@barakah/contracts';
import {
  Alert,
  Badge,
  Button,
  Card,
  EmptyState,
  Modal,
  Money,
  PageHead,
  Skeleton,
  useToast,
  plainLabel,
} from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api } from '@/lib/api';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';
import { useSubmit } from '@/lib/use-submit';
import { lagosToday } from '@/lib/invoice-form';

interface MemorandumRecord {
  id: string;
  registerCode: MemorandumRegisterCode;
  registerLabel: string;
  reference: string;
  title: string;
  counterparty: string | null;
  recordDate: string;
  maturityDate: string | null;
  currency: string;
  amountMinor: string;
  status: MemorandumStatus;
  notes: string | null;
  closeReason: string | null;
}

interface MemorandumResponse {
  registers: Array<{
    code: MemorandumRegisterCode;
    label: string;
    openCount: number;
    openNgnMinor: string;
  }>;
  records: MemorandumRecord[];
}

const today = () => lagosToday();

export default function MemorandumRegistersPage() {
  const { can } = useSession();
  const toast = useToast();
  const qc = useQueryClient();
  const submit = useSubmit();

  const allowed = can('accounting:journal:read');
  const canCreate = can('accounting:journal:create');
  const canApprove = can('accounting:journal:approve');

  const [filterCode, setFilterCode] = useState<string>('');
  const [filterStatus, setFilterStatus] = useState<string>('open');
  const [showAdd, setShowAdd] = useState(false);
  const [closing, setClosing] = useState<MemorandumRecord | null>(null);
  const [closeStatus, setCloseStatus] = useState<
    'cleared' | 'expired' | 'cancelled' | 'recognised'
  >('cleared');
  const [closeReason, setCloseReason] = useState('');

  const [regCode, setRegCode] = useState<MemorandumRegisterCode>('M05');
  const [title, setTitle] = useState('');
  const [counterparty, setCounterparty] = useState('');
  const [recordDate, setRecordDate] = useState(today());
  const [maturityDate, setMaturityDate] = useState('');
  const [currency, setCurrency] = useState('NGN');
  const [amountMajor, setAmountMajor] = useState('0');
  const [notes, setNotes] = useState('');

  const params = new URLSearchParams();
  if (filterCode) params.set('registerCode', filterCode);
  if (filterStatus) params.set('status', filterStatus);
  const path = `/accounting/memorandum${params.toString() ? `?${params.toString()}` : ''}`;

  const q = useApi<MemorandumResponse>(path, undefined, { enabled: allowed });

  if (!allowed) {
    return <Alert tone="warning">You do not have permission to view off-ledger records.</Alert>;
  }

  return (
    <>
      <PageHead
        title="Off-ledger records"
        sub="Things to keep an eye on that are not in your books yet, such as promises, guarantees, collateral and post-dated cheques. Nothing here changes your books."
        actions={
          canCreate ? (
            <Button variant="primary" onClick={() => setShowAdd(true)}>
              New record
            </Button>
          ) : undefined
        }
      />

      {q.data && (
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))',
            gap: '0.75rem',
            marginBottom: '1rem',
          }}
        >
          {q.data.registers.map((r) => (
            <Card key={r.code} title={`${r.openCount} open`}>
              <p className="muted small" style={{ marginBottom: '0.5rem' }}>
                {r.label}
              </p>
              <strong className="small">
                <Money kobo={r.openNgnMinor} />
              </strong>
            </Card>
          ))}
        </div>
      )}

      <div className="row stack" style={{ gap: '0.75rem', flexWrap: 'wrap', marginBottom: '1rem' }}>
        <select
          className="input"
          aria-label="Filter by register"
          value={filterCode}
          onChange={(e) => setFilterCode(e.target.value)}
        >
          <option value="">All records</option>
          {MEMORANDUM_REGISTER_CODES.map((c) => (
            <option key={c} value={c}>
              {MEMORANDUM_REGISTERS[c]}
            </option>
          ))}
        </select>
        <select
          className="input"
          aria-label="Filter by status"
          value={filterStatus}
          onChange={(e) => setFilterStatus(e.target.value)}
        >
          <option value="">All statuses</option>
          <option value="open">Open</option>
          <option value="cleared">Cleared</option>
          <option value="recognised">Added to the books</option>
          <option value="expired">Expired</option>
          <option value="cancelled">Cancelled</option>
        </select>
      </div>

      {q.isPending ? (
        <Skeleton lines={5} />
      ) : q.isError ? (
        <Alert tone="danger">{q.error.message}</Alert>
      ) : q.data.records.length === 0 ? (
        <EmptyState title="No records found">
          Record commitments, post-dated instruments, collateral or disclosure items without
          touching the general ledger.
        </EmptyState>
      ) : (
        <div
          className="table-wrap stack"
          tabIndex={0}
          role="region"
          aria-label="Off-ledger records"
        >
          <table className="table">
            <thead>
              <tr>
                <th>Kind</th>
                <th>Reference &amp; title</th>
                <th>Counterparty</th>
                <th>Dates</th>
                <th className="num-col">Amount</th>
                <th>Status</th>
                <th>
                  <span className="visually-hidden">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {q.data.records.map((r) => (
                <tr key={r.id}>
                  <td>
                    <span className="small">
                      {MEMORANDUM_REGISTERS[r.registerCode as MemorandumRegisterCode]}
                    </span>
                  </td>
                  <td>
                    <strong>{r.reference}</strong>
                    <div className="small">{r.title}</div>
                    {r.notes && <div className="muted small">{r.notes}</div>}
                  </td>
                  <td>{r.counterparty ?? '—'}</td>
                  <td className="small">
                    <div>Recorded: {r.recordDate}</div>
                    {r.maturityDate && <div className="muted">Maturity: {r.maturityDate}</div>}
                  </td>
                  <td className="num-col">
                    {r.currency === 'NGN' ? (
                      <Money kobo={r.amountMinor} />
                    ) : (
                      `${r.currency} ${(Number(r.amountMinor) / 100).toFixed(2)}`
                    )}
                  </td>
                  <td>
                    <Badge tone={r.status === 'open' ? 'warning' : 'success'}>
                      {plainLabel(r.status)}
                    </Badge>
                    {r.closeReason && <div className="muted small">{r.closeReason}</div>}
                  </td>
                  <td>
                    {r.status === 'open' && canApprove && (
                      <Button
                        small
                        variant="secondary"
                        onClick={() => {
                          setClosing(r);
                          setCloseStatus('cleared');
                          setCloseReason('');
                        }}
                      >
                        Close
                      </Button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {showAdd && (
        <Modal open title="New record" onClose={() => setShowAdd(false)}>
          <form
            className="stack"
            onSubmit={(e) => {
              e.preventDefault();
              void submit.run(async () => {
                const minor = String(Math.round((Number(amountMajor) || 0) * 100));
                await api('/accounting/memorandum', {
                  method: 'POST',
                  body: {
                    registerCode: regCode,
                    title: title.trim(),
                    counterparty: counterparty.trim() || undefined,
                    recordDate,
                    maturityDate: maturityDate || undefined,
                    currency,
                    amountMinor: minor,
                    notes: notes.trim() || undefined,
                  },
                });
                await qc.invalidateQueries();
                setShowAdd(false);
                setTitle('');
                setCounterparty('');
                setAmountMajor('0');
                setNotes('');
                toast('Record saved', 'success');
              });
            }}
          >
            {submit.message && <Alert tone="danger">{submit.message}</Alert>}
            <label className="field" htmlFor="mem-reg">
              <span>Kind</span>
              <select
                id="mem-reg"
                className="input"
                value={regCode}
                onChange={(e) => setRegCode(e.target.value as MemorandumRegisterCode)}
              >
                {MEMORANDUM_REGISTER_CODES.map((c) => (
                  <option key={c} value={c}>
                    {MEMORANDUM_REGISTERS[c]}
                  </option>
                ))}
              </select>
            </label>
            <label className="field" htmlFor="mem-title">
              <span>Title</span>
              <input
                id="mem-title"
                className="input"
                required
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="e.g. Post-dated cheque #4401 from Kano Trading"
              />
            </label>
            <label className="field" htmlFor="mem-party">
              <span>Counterparty (optional)</span>
              <input
                id="mem-party"
                className="input"
                value={counterparty}
                onChange={(e) => setCounterparty(e.target.value)}
              />
            </label>
            <div className="row" style={{ gap: '0.75rem' }}>
              <label className="field" htmlFor="mem-date">
                <span>Record date</span>
                <input
                  id="mem-date"
                  className="input"
                  type="date"
                  required
                  value={recordDate}
                  onChange={(e) => setRecordDate(e.target.value)}
                />
              </label>
              <label className="field" htmlFor="mem-mat">
                <span>Maturity date (optional)</span>
                <input
                  id="mem-mat"
                  className="input"
                  type="date"
                  value={maturityDate}
                  onChange={(e) => setMaturityDate(e.target.value)}
                />
              </label>
            </div>
            <div className="row" style={{ gap: '0.75rem' }}>
              <label className="field" htmlFor="mem-cur">
                <span>Currency</span>
                <select
                  id="mem-cur"
                  className="input"
                  value={currency}
                  onChange={(e) => setCurrency(e.target.value)}
                >
                  {JOURNAL_CURRENCIES.map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field" htmlFor="mem-amt">
                <span>Amount</span>
                <input
                  id="mem-amt"
                  className="input"
                  type="number"
                  step="0.01"
                  min="0"
                  value={amountMajor}
                  onChange={(e) => setAmountMajor(e.target.value)}
                />
              </label>
            </div>
            <label className="field" htmlFor="mem-notes">
              <span>Notes (optional)</span>
              <input
                id="mem-notes"
                className="input"
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
              />
            </label>
            <div className="actions">
              <Button type="button" variant="secondary" onClick={() => setShowAdd(false)}>
                Cancel
              </Button>
              <Button type="submit" variant="primary" loading={submit.pending}>
                Save record
              </Button>
            </div>
          </form>
        </Modal>
      )}

      {closing && (
        <Modal open title={`Close ${closing.reference}`} onClose={() => setClosing(null)}>
          <form
            className="stack"
            onSubmit={(e) => {
              e.preventDefault();
              void submit.run(async () => {
                await api(`/accounting/memorandum/${closing.id}/status`, {
                  method: 'POST',
                  body: { status: closeStatus, reason: closeReason.trim() },
                });
                await qc.invalidateQueries();
                setClosing(null);
                toast('Record updated', 'success');
              });
            }}
          >
            {submit.message && <Alert tone="danger">{submit.message}</Alert>}
            <label className="field" htmlFor="mem-close-status">
              <span>Outcome</span>
              <select
                id="mem-close-status"
                className="input"
                value={closeStatus}
                onChange={(e) =>
                  setCloseStatus(
                    e.target.value as 'cleared' | 'expired' | 'cancelled' | 'recognised',
                  )
                }
              >
                <option value="cleared">Cleared</option>
                <option value="recognised">Added to the books</option>
                <option value="expired">Expired</option>
                <option value="cancelled">Cancelled</option>
              </select>
            </label>
            <label className="field" htmlFor="mem-close-reason">
              <span>Reason</span>
              <input
                id="mem-close-reason"
                className="input"
                required
                minLength={3}
                value={closeReason}
                onChange={(e) => setCloseReason(e.target.value)}
                placeholder="Why it is being closed"
              />
            </label>
            <div className="actions">
              <Button type="button" variant="secondary" onClick={() => setClosing(null)}>
                Cancel
              </Button>
              <Button type="submit" variant="primary" loading={submit.pending}>
                Confirm
              </Button>
            </div>
          </form>
        </Modal>
      )}
    </>
  );
}
