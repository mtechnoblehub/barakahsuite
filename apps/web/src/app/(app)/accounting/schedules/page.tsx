'use client';
import {
  PROVISION_KIND_KEYS,
  PROVISION_KINDS,
  SCHEDULE_KIND_KEYS,
  SCHEDULE_KINDS,
  type ProvisionKind,
  type ProvisionMovementKind,
  type ScheduleKind,
} from '@barakah/contracts';
import {
  Alert,
  Badge,
  Button,
  Card,
  EmptyState,
  formatNaira,
  Modal,
  Money,
  PageHead,
  Skeleton,
  useToast,
  plainLabel,
} from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { PostingRequests, savedMessage, type MaybeRequested } from '@/components/posting-requests';
import { ActionForm, type FormAction, reverseAction } from '@/components/action-form';
import { api } from '@/lib/api';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';
import { useSubmit } from '@/lib/use-submit';
import { lagosToday } from '@/lib/invoice-form';

interface ScheduleLine {
  id: string;
  periodIndex: number;
  dueDate: string;
  amountKobo: string;
  status: 'pending' | 'posted' | 'reversed' | 'cancelled';
}

interface Schedule {
  id: string;
  number: string;
  kind: ScheduleKind;
  kindLabel: string;
  title: string;
  balanceAccountCode: string;
  balanceAccountName: string;
  recognitionAccountCode: string;
  recognitionAccountName: string;
  totalKobo: string;
  recognisedKobo: string;
  remainingKobo: string;
  startDate: string;
  endDate: string;
  periods: number;
  status: 'active' | 'completed' | 'cancelled';
  initialEntryId: string | null;
  postsItself: boolean;
  allowedBy: string | null;
  cancelledOn: string | null;
  cancelReason: string | null;
  mayRefund: boolean;
  lines: ScheduleLine[];
}

interface Provision {
  id: string;
  number: string;
  kind: ProvisionKind;
  kindLabel: string;
  title: string;
  provisionAccountCode: string;
  provisionAccountName: string;
  expenseAccountCode: string;
  expenseAccountName: string;
  initialKobo: string;
  carryingKobo: string;
  recognitionDate: string;
  status: 'open' | 'settled' | 'released';
  movements: Array<{
    id: string;
    kind: string;
    date: string;
    amountKobo: string;
    description: string;
  }>;
}

interface AccountOption {
  id: string;
  code: string;
  name: string;
  type: string;
  isGroup?: boolean;
  isActive?: boolean;
}

const today = () => lagosToday();

export default function AccountingSchedulesPage() {
  const { can } = useSession();
  const toast = useToast();
  const qc = useQueryClient();
  const submit = useSubmit();

  const allowed = can('accounting:journal:read');
  const canCreate = can('accounting:journal:create');
  const canApprove = can('accounting:journal:approve');

  const q = useApi<{ schedules: Schedule[]; provisions: Provision[] }>(
    '/accounting/schedules',
    undefined,
    { enabled: allowed },
  );
  const accQ = useApi<{ accounts: AccountOption[] }>('/accounting/chart', undefined, {
    enabled: canCreate || canApprove,
  });

  const [action, setAction] = useState<FormAction | null>(null);
  const [showNewSchedule, setShowNewSchedule] = useState(false);
  const [schedKind, setSchedKind] = useState<ScheduleKind>('prepayment');
  const [schedTitle, setSchedTitle] = useState('');
  const [balAccId, setBalAccId] = useState('');
  const [recAccId, setRecAccId] = useState('');
  const [schedAmount, setSchedAmount] = useState('');
  const [schedStart, setSchedStart] = useState(today());
  const [schedPeriods, setSchedPeriods] = useState('12');
  const [postInitial, setPostInitial] = useState(true);
  const [byItself, setByItself] = useState(false);
  const [allLines, setAllLines] = useState<string | null>(null);

  const [showNewProv, setShowNewProv] = useState(false);
  const [provKind, setProvKind] = useState<ProvisionKind>('warranty');
  const [provTitle, setProvTitle] = useState('');
  const [provAccId, setProvAccId] = useState('');
  const [provExpId, setProvExpId] = useState('');
  const [provAmount, setProvAmount] = useState('');
  const [provDate, setProvDate] = useState(today());

  const [moveProv, setMoveProv] = useState<Provision | null>(null);
  const [moveKind, setMoveKind] = useState<ProvisionMovementKind>('utilise');
  const [moveDate, setMoveDate] = useState(today());
  const [moveAmount, setMoveAmount] = useState('');
  const [moveDesc, setMoveDesc] = useState('');

  if (!allowed) {
    return <Alert tone="warning">You do not have permission to view accounting schedules.</Alert>;
  }

  const activeAccounts = (accQ.data?.accounts ?? []).filter(
    (a) => !a.isGroup && a.isActive !== false,
  );

  return (
    <>
      <PageHead
        title="Schedules & provisions"
        sub="Spread income and costs over the months they belong to, and set money aside for likely costs such as warranties."
        actions={
          <div className="actions">
            {canApprove && (
              <Button
                variant="secondary"
                loading={submit.pending}
                onClick={() =>
                  void submit.run(async () => {
                    const res = await api<{ count: number }>('/accounting/schedules/run-due', {
                      method: 'POST',
                      body: {},
                    });
                    await qc.invalidateQueries();
                    toast(`Posted ${res.count} due schedule line(s)`, 'success');
                  })
                }
              >
                Run due postings
              </Button>
            )}
            {canCreate && (
              <Button variant="primary" onClick={() => setShowNewSchedule(true)}>
                New schedule
              </Button>
            )}
            {canApprove && (
              <Button variant="secondary" onClick={() => setShowNewProv(true)}>
                New provision
              </Button>
            )}
          </div>
        }
      />
      <PostingRequests kinds={['provision', 'provision_movement']} />

      {q.isPending ? (
        <Skeleton lines={5} />
      ) : q.isError ? (
        <Alert tone="danger">{q.error.message}</Alert>
      ) : (
        <div className="stack">
          <Card title="Schedules">
            {q.data.schedules.length === 0 ? (
              <EmptyState title="No schedules yet">
                Create a prepayment, deferred revenue, accrual, or deferred grant schedule to
                automate periodic recognition.
              </EmptyState>
            ) : (
              <div className="stack">
                {q.data.schedules.map((s) => (
                  <div
                    key={s.id}
                    style={{
                      border: '1px solid var(--border)',
                      borderRadius: '8px',
                      padding: '1rem',
                    }}
                  >
                    <div
                      className="row"
                      style={{ justifyContent: 'space-between', alignItems: 'center' }}
                    >
                      <div>
                        <strong>
                          {s.number} · {s.title}
                        </strong>
                        <div className="muted small">
                          {s.kindLabel} · {s.balanceAccountCode} {s.balanceAccountName} →{' '}
                          {s.recognitionAccountCode} {s.recognitionAccountName}
                        </div>
                      </div>
                      <Badge tone={s.status === 'completed' ? 'success' : 'info'}>
                        {plainLabel(s.status)}
                      </Badge>
                    </div>
                    <div
                      className="row small"
                      style={{ gap: '1.5rem', marginTop: '0.5rem', flexWrap: 'wrap' }}
                    >
                      <span>
                        Total: <Money kobo={s.totalKobo} />
                      </span>
                      <span>
                        Recognised: <Money kobo={s.recognisedKobo} />
                      </span>
                      <span>
                        Remaining: <Money kobo={s.remainingKobo} />
                      </span>
                      <span className="muted">
                        {s.periods} periods ({s.startDate} to {s.endDate})
                      </span>
                    </div>
                    {s.status === 'cancelled' && s.cancelledOn && (
                      <p className="muted small">
                        Ended early on {s.cancelledOn}: {s.cancelReason}
                      </p>
                    )}
                    {s.status === 'active' && (
                      <p className="muted small">
                        {s.postsItself
                          ? `Each period posts by itself on its day${s.allowedBy ? `, allowed by ${s.allowedBy}` : ''}.`
                          : 'Someone has to post each period.'}
                      </p>
                    )}
                    {canApprove && s.status !== 'cancelled' && s.remainingKobo !== '0' && (
                      <div className="actions">
                        <Button
                          small
                          variant="secondary"
                          onClick={() =>
                            void submit.run(async () => {
                              await api(`/accounting/schedules/${s.id}/auto`, {
                                method: 'POST',
                                body: { allow: !s.postsItself },
                              });
                              await qc.invalidateQueries();
                              toast(
                                s.postsItself
                                  ? 'Someone now has to post each period'
                                  : 'Each period will post by itself on its day',
                                'success',
                              );
                            })
                          }
                        >
                          {s.postsItself ? 'Stop posting by itself' : 'Post by itself'}
                        </Button>
                        <Button
                          small
                          variant="secondary"
                          onClick={() =>
                            setAction({
                              title: `Change ${s.number}`,
                              intro: `${formatNaira(s.remainingKobo)} is left. It is spread evenly over the new months. Periods already posted stay as they are.`,
                              path: `/accounting/schedules/${s.id}/change`,
                              submit: 'Change schedule',
                              done: 'Schedule changed',
                              fields: [
                                { name: 'startDate', label: 'First new period', kind: 'date' },
                                { name: 'periods', label: 'Number of months', kind: 'number' },
                                ...(s.initialEntryId
                                  ? []
                                  : [
                                      {
                                        name: 'totalKobo',
                                        label: 'New total, with what is already posted (₦)',
                                        kind: 'money' as const,
                                        optional: true,
                                        hint: 'Leave empty to keep the total.',
                                      },
                                    ]),
                                { name: 'reason', label: 'Reason', min: 3 },
                              ],
                            })
                          }
                        >
                          Change
                        </Button>
                        <Button
                          small
                          variant="ghost"
                          onClick={() =>
                            setAction({
                              title: `End ${s.number} early`,
                              intro: s.mayRefund
                                ? `${formatNaira(s.remainingKobo)} is left. What is not given back becomes ${s.kind === 'prepayment' ? 'a cost' : 'income'} on this day.`
                                : 'The periods left will not be posted. Those already posted stay as they are.',
                              path: `/accounting/schedules/${s.id}/cancel`,
                              submit: 'End schedule',
                              done: 'Schedule ended',
                              danger: true,
                              fields: [
                                { name: 'date', label: 'Date', kind: 'date' },
                                ...(s.mayRefund
                                  ? [
                                      {
                                        name: 'refundKobo',
                                        label:
                                          s.kind === 'prepayment'
                                            ? 'Money you got back (₦)'
                                            : 'Money you gave back (₦)',
                                        kind: 'money' as const,
                                        optional: true,
                                      },
                                      {
                                        name: 'bankAccountId',
                                        label: 'Bank account',
                                        kind: 'bank' as const,
                                      },
                                    ]
                                  : []),
                                { name: 'reason', label: 'Reason', min: 3 },
                              ],
                            })
                          }
                        >
                          End early
                        </Button>
                      </div>
                    )}
                    <div className="table-wrap" style={{ marginTop: '0.75rem' }}>
                      <table className="table">
                        <thead>
                          <tr>
                            <th>Period</th>
                            <th>Due date</th>
                            <th className="num-col">Amount</th>
                            <th>Status</th>
                            <th>
                              <span className="visually-hidden">Action</span>
                            </th>
                          </tr>
                        </thead>
                        <tbody>
                          {(allLines === s.id ? s.lines : s.lines.slice(0, 12)).map((l) => (
                            <tr key={l.id}>
                              <td>#{l.periodIndex}</td>
                              <td>{l.dueDate}</td>
                              <td className="num-col">
                                <Money kobo={l.amountKobo} />
                              </td>
                              <td>
                                <Badge
                                  tone={
                                    l.status === 'posted'
                                      ? 'success'
                                      : l.status === 'pending'
                                        ? 'warning'
                                        : 'neutral'
                                  }
                                >
                                  {plainLabel(l.status)}
                                </Badge>
                              </td>
                              <td>
                                {l.status === 'pending' && canApprove && (
                                  <Button
                                    small
                                    variant="secondary"
                                    loading={submit.pending}
                                    onClick={() =>
                                      void submit.run(async () => {
                                        await api(
                                          `/accounting/schedules/${s.id}/lines/${l.id}/post`,
                                          {
                                            method: 'POST',
                                            body: {},
                                          },
                                        );
                                        await qc.invalidateQueries();
                                        toast(`Period #${l.periodIndex} posted`, 'success');
                                      })
                                    }
                                  >
                                    Post
                                  </Button>
                                )}
                                {l.status === 'posted' && canApprove && (
                                  <Button
                                    small
                                    variant="ghost"
                                    onClick={() =>
                                      setAction(
                                        reverseAction(
                                          `Reverse period #${l.periodIndex}`,
                                          `/accounting/schedules/${s.id}/lines/${l.id}/reverse`,
                                          `${s.title}: an opposite entry is posted in your books.`,
                                          `Period #${l.periodIndex} reversed`,
                                        ),
                                      )
                                    }
                                  >
                                    Reverse
                                  </Button>
                                )}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                    {s.lines.length > 12 && (
                      <Button
                        small
                        variant="ghost"
                        onClick={() => setAllLines(allLines === s.id ? null : s.id)}
                      >
                        {allLines === s.id
                          ? 'Show the first 12 periods'
                          : `Show all ${s.lines.length} periods`}
                      </Button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </Card>

          <Card title="Provisions & warranties">
            {q.data.provisions.length === 0 ? (
              <p className="muted small">No provisions recognised yet.</p>
            ) : (
              <div className="table-wrap" tabIndex={0} role="region" aria-label="Provisions">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Provision</th>
                      <th>Type</th>
                      <th>Accounts</th>
                      <th className="num-col">Initial</th>
                      <th className="num-col">Carrying</th>
                      <th>Status</th>
                      <th>
                        <span className="visually-hidden">Actions</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {q.data.provisions.map((p) => (
                      <tr key={p.id}>
                        <td>
                          <strong>{p.number}</strong>
                          <div className="small">{p.title}</div>
                          <div className="muted small">Recognised: {p.recognitionDate}</div>
                        </td>
                        <td>{p.kindLabel}</td>
                        <td className="small">
                          {p.provisionAccountCode} / {p.expenseAccountCode}
                        </td>
                        <td className="num-col">
                          <Money kobo={p.initialKobo} />
                        </td>
                        <td className="num-col">
                          <strong>
                            <Money kobo={p.carryingKobo} />
                          </strong>
                        </td>
                        <td>
                          <Badge tone={p.status === 'open' ? 'warning' : 'success'}>
                            {plainLabel(p.status)}
                          </Badge>
                        </td>
                        <td>
                          {canApprove && (
                            <Button
                              small
                              variant="secondary"
                              onClick={() => {
                                setMoveProv(p);
                                setMoveKind('utilise');
                                setMoveAmount('');
                                setMoveDesc('');
                              }}
                            >
                              Update / utilise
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

      {showNewSchedule && (
        <Modal open title="New accounting schedule" onClose={() => setShowNewSchedule(false)}>
          <form
            className="stack"
            onSubmit={(e) => {
              e.preventDefault();
              void submit.run(async () => {
                await api('/accounting/schedules', {
                  method: 'POST',
                  body: {
                    kind: schedKind,
                    title: schedTitle.trim(),
                    balanceAccountId: balAccId,
                    recognitionAccountId: recAccId,
                    totalKobo: String(Math.round((Number(schedAmount) || 0) * 100)),
                    startDate: schedStart,
                    periods: Number(schedPeriods) || 12,
                    postInitial:
                      ['prepayment', 'deferred_revenue', 'deferred_grant'].includes(schedKind) &&
                      postInitial,
                    ...(canApprove && byItself ? { postByItself: true } : {}),
                  },
                });
                await qc.invalidateQueries();
                setShowNewSchedule(false);
                setSchedTitle('');
                setSchedAmount('');
                toast('Schedule created', 'success');
              });
            }}
          >
            {submit.message && <Alert tone="danger">{submit.message}</Alert>}
            <label className="field" htmlFor="sch-kind">
              <span>Schedule type</span>
              <select
                id="sch-kind"
                className="input"
                value={schedKind}
                onChange={(e) => setSchedKind(e.target.value as ScheduleKind)}
              >
                {SCHEDULE_KIND_KEYS.map((k) => (
                  <option key={k} value={k}>
                    {SCHEDULE_KINDS[k]}
                  </option>
                ))}
              </select>
            </label>
            <label className="field" htmlFor="sch-title">
              <span>Title</span>
              <input
                id="sch-title"
                className="input"
                required
                value={schedTitle}
                onChange={(e) => setSchedTitle(e.target.value)}
                placeholder="e.g. Annual office rent 2026"
              />
            </label>
            <label className="field" htmlFor="sch-bal">
              <span>Balance sheet account</span>
              <select
                id="sch-bal"
                className="input"
                required
                value={balAccId}
                onChange={(e) => setBalAccId(e.target.value)}
              >
                <option value="">Choose asset or liability account</option>
                {activeAccounts
                  .filter((a) => a.type === 'asset' || a.type === 'liability')
                  .map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.code} — {a.name}
                    </option>
                  ))}
              </select>
            </label>
            <label className="field" htmlFor="sch-rec">
              <span>Income / expense account</span>
              <select
                id="sch-rec"
                className="input"
                required
                value={recAccId}
                onChange={(e) => setRecAccId(e.target.value)}
              >
                <option value="">Choose income or expense account</option>
                {activeAccounts
                  .filter((a) => a.type === 'income' || a.type === 'expense')
                  .map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.code} — {a.name}
                    </option>
                  ))}
              </select>
            </label>
            <div className="row" style={{ gap: '0.75rem' }}>
              <label className="field" htmlFor="sch-amt">
                <span>Total amount (₦)</span>
                <input
                  id="sch-amt"
                  className="input"
                  type="number"
                  required
                  min="0.01"
                  step="0.01"
                  value={schedAmount}
                  onChange={(e) => setSchedAmount(e.target.value)}
                />
              </label>
              <label className="field" htmlFor="sch-per">
                <span>Monthly periods</span>
                <input
                  id="sch-per"
                  className="input"
                  type="number"
                  required
                  min="1"
                  max="120"
                  value={schedPeriods}
                  onChange={(e) => setSchedPeriods(e.target.value)}
                />
              </label>
            </div>
            <label className="field" htmlFor="sch-start">
              <span>First recognition date</span>
              <input
                id="sch-start"
                className="input"
                type="date"
                required
                value={schedStart}
                onChange={(e) => setSchedStart(e.target.value)}
              />
            </label>
            {['prepayment', 'deferred_revenue', 'deferred_grant'].includes(schedKind) && (
              <label className="row" style={{ gap: '0.5rem', alignItems: 'center' }}>
                <input
                  type="checkbox"
                  checked={postInitial}
                  onChange={(e) => setPostInitial(e.target.checked)}
                />
                <span>Also post initial cash/bank receipt or payment now</span>
              </label>
            )}
            {canApprove && (
              <label className="row" style={{ gap: '0.5rem', alignItems: 'center' }}>
                <input
                  type="checkbox"
                  checked={byItself}
                  onChange={(e) => setByItself(e.target.checked)}
                />
                <span>Post each period by itself on its day</span>
              </label>
            )}
            <div className="actions">
              <Button type="button" variant="secondary" onClick={() => setShowNewSchedule(false)}>
                Cancel
              </Button>
              <Button type="submit" variant="primary" loading={submit.pending}>
                Create schedule
              </Button>
            </div>
          </form>
        </Modal>
      )}

      {showNewProv && (
        <Modal open title="Recognise provision" onClose={() => setShowNewProv(false)}>
          <form
            className="stack"
            onSubmit={(e) => {
              e.preventDefault();
              void submit.run(async () => {
                const r = await api<MaybeRequested>('/accounting/provisions', {
                  method: 'POST',
                  body: {
                    kind: provKind,
                    title: provTitle.trim(),
                    provisionAccountId: provAccId,
                    expenseAccountId: provExpId,
                    amountKobo: String(Math.round((Number(provAmount) || 0) * 100)),
                    date: provDate,
                  },
                });
                await qc.invalidateQueries();
                setShowNewProv(false);
                setProvTitle('');
                setProvAmount('');
                toast(savedMessage(r, 'Provision recognised'), 'success');
              });
            }}
          >
            {submit.message && <Alert tone="danger">{submit.message}</Alert>}
            <label className="field" htmlFor="prv-kind">
              <span>Provision type</span>
              <select
                id="prv-kind"
                className="input"
                value={provKind}
                onChange={(e) => setProvKind(e.target.value as ProvisionKind)}
              >
                {PROVISION_KIND_KEYS.map((k) => (
                  <option key={k} value={k}>
                    {PROVISION_KINDS[k]}
                  </option>
                ))}
              </select>
            </label>
            <label className="field" htmlFor="prv-title">
              <span>Title</span>
              <input
                id="prv-title"
                className="input"
                required
                value={provTitle}
                onChange={(e) => setProvTitle(e.target.value)}
              />
            </label>
            <label className="field" htmlFor="prv-liab">
              <span>Provision liability account</span>
              <select
                id="prv-liab"
                className="input"
                required
                value={provAccId}
                onChange={(e) => setProvAccId(e.target.value)}
              >
                <option value="">Choose liability account</option>
                {activeAccounts
                  .filter((a) => a.type === 'liability')
                  .map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.code} — {a.name}
                    </option>
                  ))}
              </select>
            </label>
            <label className="field" htmlFor="prv-exp">
              <span>Expense account</span>
              <select
                id="prv-exp"
                className="input"
                required
                value={provExpId}
                onChange={(e) => setProvExpId(e.target.value)}
              >
                <option value="">Choose expense account</option>
                {activeAccounts
                  .filter((a) => a.type === 'expense')
                  .map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.code} — {a.name}
                    </option>
                  ))}
              </select>
            </label>
            <div className="row" style={{ gap: '0.75rem' }}>
              <label className="field" htmlFor="prv-amt">
                <span>Amount (₦)</span>
                <input
                  id="prv-amt"
                  className="input"
                  type="number"
                  required
                  min="0.01"
                  step="0.01"
                  value={provAmount}
                  onChange={(e) => setProvAmount(e.target.value)}
                />
              </label>
              <label className="field" htmlFor="prv-date">
                <span>Recognition date</span>
                <input
                  id="prv-date"
                  className="input"
                  type="date"
                  required
                  value={provDate}
                  onChange={(e) => setProvDate(e.target.value)}
                />
              </label>
            </div>
            <div className="actions">
              <Button type="button" variant="secondary" onClick={() => setShowNewProv(false)}>
                Cancel
              </Button>
              <Button type="submit" variant="primary" loading={submit.pending}>
                Recognise provision
              </Button>
            </div>
          </form>
        </Modal>
      )}

      {moveProv && (
        <Modal
          open
          title={`${moveProv.number} · ${moveProv.title}`}
          onClose={() => setMoveProv(null)}
        >
          <form
            className="stack"
            onSubmit={(e) => {
              e.preventDefault();
              void submit.run(async () => {
                const r = await api<MaybeRequested>(
                  `/accounting/provisions/${moveProv.id}/movements`,
                  {
                    method: 'POST',
                    body: {
                      kind: moveKind,
                      date: moveDate,
                      amountKobo: String(Math.round((Number(moveAmount) || 0) * 100)),
                      description: moveDesc.trim(),
                    },
                  },
                );
                await qc.invalidateQueries();
                setMoveProv(null);
                toast(savedMessage(r, 'Provision updated'), 'success');
              });
            }}
          >
            {submit.message && <Alert tone="danger">{submit.message}</Alert>}
            <p className="small muted">
              Remaining carrying balance: <Money kobo={moveProv.carryingKobo} />
            </p>
            <label className="field" htmlFor="pm-kind">
              <span>Movement type</span>
              <select
                id="pm-kind"
                className="input"
                value={moveKind}
                onChange={(e) => setMoveKind(e.target.value as ProvisionMovementKind)}
              >
                <option value="utilise">Utilise / pay claim from bank</option>
                <option value="release">Release unused provision</option>
                <option value="increase">Increase provision estimate</option>
              </select>
            </label>
            <div className="row" style={{ gap: '0.75rem' }}>
              <label className="field" htmlFor="pm-amt">
                <span>Amount (₦)</span>
                <input
                  id="pm-amt"
                  className="input"
                  type="number"
                  required
                  min="0.01"
                  step="0.01"
                  value={moveAmount}
                  onChange={(e) => setMoveAmount(e.target.value)}
                />
              </label>
              <label className="field" htmlFor="pm-date">
                <span>Date</span>
                <input
                  id="pm-date"
                  className="input"
                  type="date"
                  required
                  value={moveDate}
                  onChange={(e) => setMoveDate(e.target.value)}
                />
              </label>
            </div>
            <label className="field" htmlFor="pm-desc">
              <span>Description</span>
              <input
                id="pm-desc"
                className="input"
                required
                minLength={3}
                value={moveDesc}
                onChange={(e) => setMoveDesc(e.target.value)}
              />
            </label>
            <div className="actions">
              <Button type="button" variant="secondary" onClick={() => setMoveProv(null)}>
                Cancel
              </Button>
              <Button type="submit" variant="primary" loading={submit.pending}>
                Save change
              </Button>
            </div>
          </form>
        </Modal>
      )}
      {action && <ActionForm key={action.path} action={action} onClose={() => setAction(null)} />}
    </>
  );
}
