'use client';
import type { CloseCheck } from '@barakah/contracts';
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
  TextAreaField,
  TextField,
  useToast,
} from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { type FormEvent, useState } from 'react';
import { ReasonModal } from '@/components/credit-refund';
import { api } from '@/lib/api';
import { showDate } from '@/lib/invoice-form';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';
import { useSubmit } from '@/lib/use-submit';

interface Period {
  id: string;
  name: string;
  start_date: string;
  end_date: string;
  status: 'open' | 'closed';
  closed_at: string | null;
  closed_by_name: string | null;
}
interface Closing {
  year_end: string;
  status: 'closed' | 'reopened';
  result: string;
  entry_id: string | null;
  note: string | null;
  closed_at: string;
  closed_by: string | null;
  reopened_at: string | null;
  reopened_by: string | null;
  reopen_reason: string | null;
}
interface Year {
  start: string;
  end: string;
  open: number;
  periods: number;
  closing: Closing | null;
  history: Closing[];
}
interface Checklist {
  period: { id: string; name: string; status: string };
  checks: CloseCheck[];
  blocked: boolean;
  needsReason: boolean;
}
interface PeriodEvent {
  id: string;
  action: string;
  note: string | null;
  at: string;
  by: string | null;
}
const STATUS = {
  ok: { tone: 'success', label: 'Fine' },
  info: { tone: 'info', label: 'For information' },
  attention: { tone: 'warning', label: 'Look at this' },
  blocked: { tone: 'danger', label: 'Must be fixed' },
} as const;
const when = (at: string) =>
  new Date(at).toLocaleString('en-GB', {
    timeZone: 'Africa/Lagos',
    dateStyle: 'medium',
    timeStyle: 'short',
  });

function CloseModal({ period, onClose }: { period: Period; onClose: () => void }) {
  const toast = useToast();
  const qc = useQueryClient();
  const s = useSubmit();
  const [note, setNote] = useState('');
  const q = useApi<Checklist>(`/accounting/fiscal-years/${period.id}/checklist`);
  const reasonMissing = Boolean(q.data?.needsReason) && note.trim().length < 3;
  return (
    <Modal open onClose={onClose} title={`Close ${period.name}`}>
      <div className="stack">
        {q.isPending ? (
          <Skeleton lines={6} />
        ) : q.isError ? (
          <Alert tone="danger">{q.error.message}</Alert>
        ) : (
          <>
            <ul className="list" aria-label="Checks before closing">
              {q.data.checks.map((c) => (
                <li key={c.key}>
                  <span>
                    <strong>{c.label}</strong>
                    <br />
                    <span className="muted small">{c.detail}</span>{' '}
                    {c.href && c.status !== 'ok' && (
                      <Link className="link small" href={c.href}>
                        Open
                      </Link>
                    )}
                  </span>
                  <Badge tone={STATUS[c.status].tone}>{STATUS[c.status].label}</Badge>
                </li>
              ))}
            </ul>
            {q.data.blocked ? (
              <Alert tone="danger">This period cannot be closed until its statements agree.</Alert>
            ) : (
              <>
                <p className="small muted">
                  After closing, nothing can be recorded with a date in this period unless it is
                  reopened.
                </p>
                <TextAreaField
                  label={q.data.needsReason ? 'Why is it fine to close with these left?' : 'Note'}
                  value={note}
                  rows={3}
                  maxLength={500}
                  required={q.data.needsReason}
                  hint={q.data.needsReason ? undefined : 'Optional.'}
                  onChange={(e) => setNote(e.target.value)}
                />
              </>
            )}
          </>
        )}
        <div className="actions" style={{ justifyContent: 'flex-end' }}>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            loading={s.pending}
            disabled={!q.data || q.data.blocked || reasonMissing}
            onClick={() =>
              void s.run(async () => {
                const text = note.trim();
                await api(`/accounting/fiscal-years/${period.id}/close`, {
                  method: 'POST',
                  body: {
                    ...(text.length >= 3 ? { note: text } : {}),
                    ...(q.data!.needsReason ? { acceptIssues: true } : {}),
                  },
                });
                await qc.invalidateQueries();
                toast(`${period.name} closed`);
                onClose();
              })
            }
          >
            {q.data?.needsReason ? 'Accept and close' : 'Close period'}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

function HistoryModal({ period, onClose }: { period: Period; onClose: () => void }) {
  const q = useApi<{ events: PeriodEvent[] }>(`/accounting/fiscal-years/${period.id}/history`);
  return (
    <Modal open onClose={onClose} title={`History of ${period.name}`}>
      {q.isPending ? (
        <Skeleton lines={3} />
      ) : q.isError ? (
        <Alert tone="danger">{q.error.message}</Alert>
      ) : q.data.events.length === 0 ? (
        <p className="muted">It has not been closed or reopened yet.</p>
      ) : (
        <ul className="list" aria-label="Closed and reopened">
          {q.data.events.map((e) => (
            <li key={e.id}>
              <span>
                <strong>{e.action === 'closed' ? 'Closed' : 'Reopened'}</strong> {when(e.at)}
                {e.by && ` by ${e.by}`}
                {e.note && (
                  <>
                    <br />
                    <span className="muted small">{e.note}</span>
                  </>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}
    </Modal>
  );
}

function NewPeriodModal({ onClose }: { onClose: () => void }) {
  const toast = useToast();
  const qc = useQueryClient();
  const s = useSubmit();
  const [name, setName] = useState('');
  const [startDate, setStart] = useState('');
  const [endDate, setEnd] = useState('');
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void s.run(async () => {
      await api('/accounting/fiscal-years', {
        method: 'POST',
        body: { name: name.trim(), startDate, endDate },
      });
      await qc.invalidateQueries();
      toast('Period opened');
      onClose();
    });
  };
  return (
    <Modal open onClose={onClose} title="New period">
      <form onSubmit={submit} className="stack">
        <TextField
          label="Name"
          required
          placeholder="e.g. January 2027"
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        <TextField
          label="First day"
          type="date"
          required
          value={startDate}
          onChange={(e) => setStart(e.target.value)}
        />
        <TextField
          label="Last day"
          type="date"
          required
          value={endDate}
          onChange={(e) => setEnd(e.target.value)}
        />
        <div className="actions" style={{ justifyContent: 'flex-end' }}>
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" loading={s.pending}>
            Create period
          </Button>
        </div>
      </form>
    </Modal>
  );
}

export default function FiscalYearsPage() {
  const { can } = useSession();
  const toast = useToast();
  const qc = useQueryClient();
  const s = useSubmit();
  const allowed = can('accounting:period:read');
  const canClose = can('accounting:period:approve');
  const q = useApi<{ periods: Period[]; years: Year[] }>('/accounting/fiscal-years', undefined, {
    enabled: allowed,
  });
  const [creating, setCreating] = useState(false);
  const [closing, setClosing] = useState<Period | null>(null);
  const [history, setHistory] = useState<Period | null>(null);
  const [reopening, setReopening] = useState<Period | Year | null>(null);
  const [closingYear, setClosingYear] = useState<Year | null>(null);
  const [reason, setReason] = useState('');
  if (!allowed)
    return <Alert tone="warning">You do not have permission to see fiscal periods.</Alert>;

  const yearName = (y: Year) => `${showDate(y.start)} to ${showDate(y.end)}`;
  const act = (path: string, body: object, done: string, after: () => void) =>
    void s.run(async () => {
      await api(path, { method: 'POST', body });
      await qc.invalidateQueries();
      toast(done);
      after();
    });
  const reopen = () => {
    if (!reopening) return;
    const text = reason.trim();
    const done = () => setReopening(null);
    if ('id' in reopening)
      act(
        `/accounting/fiscal-years/${reopening.id}/reopen`,
        { reason: text },
        `${reopening.name} reopened`,
        done,
      );
    else
      act(
        '/accounting/year-end/reopen',
        { yearEnd: reopening.end, reason: text },
        'Year reopened',
        done,
      );
  };
  const askReopen = (x: Period | Year) => {
    setReason('');
    setReopening(x);
  };
  return (
    <>
      <PageHead
        title="Fiscal years"
        sub="Close each month when it is finished, then the year. Nothing can be recorded in a closed period."
        actions={
          can('accounting:period:create') ? (
            <Button onClick={() => setCreating(true)}>New period</Button>
          ) : undefined
        }
      />
      {q.isPending ? (
        <Skeleton lines={6} />
      ) : q.isError ? (
        <Alert tone="danger">{q.error.message}</Alert>
      ) : q.data.periods.length === 0 ? (
        <EmptyState title="No periods yet">
          Open your first period to start recording entries.
        </EmptyState>
      ) : (
        <>
          <Card title="Years">
            <div className="table-wrap" tabIndex={0} role="region" aria-label="Years">
              <table className="table">
                <caption className="visually-hidden">Financial years</caption>
                <thead>
                  <tr>
                    <th>Year</th>
                    <th>Periods still open</th>
                    <th>Status</th>
                    <th className="num-col">Profit moved</th>
                    <th>
                      <span className="visually-hidden">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {q.data.years.map((y) => {
                    const last = y.history.find((h) => h.status === 'reopened');
                    return (
                      <tr key={y.end}>
                        <td>{yearName(y)}</td>
                        <td>
                          {y.open} of {y.periods}
                        </td>
                        <td>
                          <Badge tone={y.closing ? 'neutral' : 'success'}>
                            {y.closing ? 'Closed' : 'Open'}
                          </Badge>
                          {y.closing ? (
                            <div className="muted small">
                              {when(y.closing.closed_at)}
                              {y.closing.closed_by && ` by ${y.closing.closed_by}`}
                            </div>
                          ) : (
                            last?.reopened_at && (
                              <div className="muted small">
                                Reopened {when(last.reopened_at)}: {last.reopen_reason}
                              </div>
                            )
                          )}
                        </td>
                        <td className="num-col">
                          {y.closing &&
                            (y.closing.entry_id ? (
                              <Link
                                className="link"
                                href={`/accounting/journal-entries/${y.closing.entry_id}`}
                              >
                                <Money kobo={y.closing.result} />
                              </Link>
                            ) : (
                              <Money kobo={y.closing.result} />
                            ))}
                        </td>
                        <td>
                          {canClose &&
                            (y.closing ? (
                              <Button small variant="secondary" onClick={() => askReopen(y)}>
                                Reopen year
                              </Button>
                            ) : (
                              <Button
                                small
                                variant="secondary"
                                disabled={y.open > 0}
                                onClick={() => {
                                  setReason('');
                                  setClosingYear(y);
                                }}
                              >
                                Close year
                              </Button>
                            ))}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <p className="muted small">A year can be closed once all its periods are closed.</p>
          </Card>
          <Card title="Periods">
            <div className="table-wrap" tabIndex={0} role="region" aria-label="Periods">
              <table className="table">
                <caption className="visually-hidden">Fiscal periods</caption>
                <thead>
                  <tr>
                    <th>Period</th>
                    <th>First day</th>
                    <th>Last day</th>
                    <th>Status</th>
                    <th>
                      <span className="visually-hidden">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {q.data.periods.map((p) => (
                    <tr key={p.id}>
                      <td>
                        <strong>{p.name}</strong>
                      </td>
                      <td>{showDate(p.start_date)}</td>
                      <td>{showDate(p.end_date)}</td>
                      <td>
                        <Badge tone={p.status === 'open' ? 'success' : 'neutral'}>
                          {p.status === 'open' ? 'Open' : 'Closed'}
                        </Badge>
                        {p.closed_at && (
                          <div className="muted small">
                            {when(p.closed_at)}
                            {p.closed_by_name && ` by ${p.closed_by_name}`}
                          </div>
                        )}
                      </td>
                      <td>
                        <div className="actions">
                          {canClose && (
                            <Button
                              small
                              variant="secondary"
                              onClick={() => (p.status === 'open' ? setClosing(p) : askReopen(p))}
                            >
                              {p.status === 'open' ? 'Close period' : 'Reopen'}
                            </Button>
                          )}
                          <Button
                            allowReadOnly
                            small
                            variant="ghost"
                            aria-label={`History of ${p.name}`}
                            onClick={() => setHistory(p)}
                          >
                            History
                          </Button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
        </>
      )}
      {creating && <NewPeriodModal onClose={() => setCreating(false)} />}
      {closing && <CloseModal period={closing} onClose={() => setClosing(null)} />}
      {history && <HistoryModal period={history} onClose={() => setHistory(null)} />}
      <ReasonModal
        open={reopening !== null}
        title={
          reopening === null
            ? 'Reopen'
            : 'id' in reopening
              ? `Reopen ${reopening.name}`
              : `Reopen the year ${yearName(reopening)}`
        }
        text={
          reopening !== null && !('id' in reopening)
            ? 'The year-end transfer is reversed, so its income and expenses are back in their accounts. Its periods stay closed until you reopen them.'
            : 'Entries can be recorded in it again. The reason is kept in its history.'
        }
        reason={reason}
        onReason={setReason}
        onClose={() => setReopening(null)}
        onConfirm={reopen}
        pending={s.pending}
        confirmLabel="Reopen"
        minLength={3}
      />
      <Modal
        open={closingYear !== null}
        onClose={() => setClosingYear(null)}
        title={closingYear ? `Close the year ${yearName(closingYear)}` : 'Close the year'}
      >
        <div className="stack">
          <p>
            The profit or loss of the year moves to retained earnings, and every income and expense
            account starts the new year at zero. Your reports for the year still show its figures.
          </p>
          <TextField
            label="Note"
            value={reason}
            maxLength={500}
            onChange={(e) => setReason(e.target.value)}
            hint="Optional."
          />
          <div className="actions" style={{ justifyContent: 'flex-end' }}>
            <Button variant="ghost" onClick={() => setClosingYear(null)}>
              Cancel
            </Button>
            <Button
              loading={s.pending}
              onClick={() =>
                act(
                  '/accounting/year-end/close',
                  {
                    yearEnd: closingYear!.end,
                    ...(reason.trim().length >= 3 ? { note: reason.trim() } : {}),
                  },
                  'Year closed',
                  () => setClosingYear(null),
                )
              }
            >
              Close year
            </Button>
          </div>
        </div>
      </Modal>
    </>
  );
}
