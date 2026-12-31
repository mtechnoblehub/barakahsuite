'use client';
import { ADJUSTMENTS, type AdjustmentKind } from '@barakah/contracts';
import {
  Alert,
  Badge,
  Button,
  Card,
  EmptyState,
  formatNaira,
  Modal,
  Money,
  parseNairaToKobo,
  Skeleton,
  TextField,
  useToast,
} from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { type FormEvent, type ReactNode, useState } from 'react';
import { BankSelect } from '@/components/bank-select';
import { ReasonModal } from '@/components/credit-refund';
import { api } from '@/lib/api';
import { lagosToday, showDate } from '@/lib/invoice-form';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';
import { useSubmit } from '@/lib/use-submit';

interface Doc {
  id: string;
  number: string;
}
export interface Adjustment {
  id: string;
  number: string;
  kind: AdjustmentKind;
  label: string;
  contact: { id: string; name: string } | null;
  invoice: Doc | null;
  bill: Doc | null;
  receipt: Doc | null;
  parent: Doc | null;
  date: string;
  dueDate: string | null;
  amount: string;
  /** what a write-off, retention or dispute still has open */
  left: string;
  fromAllowance: string;
  reason: string;
  status: 'requested' | 'posted' | 'rejected' | 'reversed';
  requestedBy: string | null;
  decidedBy: string | null;
  decisionNote: string | null;
  reversalReason: string | null;
}
export type AdjustmentGroup = 'bad_debt' | 'retention' | 'chargeback';
interface Filter {
  group?: AdjustmentGroup;
  invoiceId?: string;
  billId?: string;
  receiptId?: string;
}

export const useAdjustments = (filter: Filter, enabled = true) => {
  const { can } = useSession();
  return useApi<{ adjustments: Adjustment[]; allowance: string }>(
    '/accounting/adjustments',
    { ...filter },
    { enabled: enabled && can('accounting:payment:read') },
  );
};

/** What each one does, said to the person before they record it. */
const EXPLAIN: Record<AdjustmentKind, string> = {
  bad_debt_allowance:
    'Sets money aside now for customers who may never pay. No invoice changes until a debt is written off.',
  bad_debt_release: 'Use this when less needs to be set aside than before.',
  bad_debt_write_off:
    'The customer no longer shows as owing this. What was set aside is used first, and the rest is an expense.',
  bad_debt_recovery: 'Money received after the debt was written off.',
  retention_held:
    'This part is not due until the work is accepted. It moves out of what is owed now, until you release it.',
  retention_released: 'This part becomes owed again, so it can be paid.',
  chargeback_opened:
    'The bank has taken this money back while it looks into the customer’s complaint.',
  chargeback_won: 'The bank has given the money back to you.',
  chargeback_lost: 'The money is gone and becomes an expense. The customer does not owe it.',
  chargeback_returned: 'The money is gone, and the customer owes you for it again.',
};
const TAKES_METHOD = new Set<AdjustmentKind>(['bad_debt_recovery']);
const TAKES_BANK = new Set<AdjustmentKind>(['chargeback_opened', 'chargeback_won']);

export interface NewAdjustment {
  kind: AdjustmentKind;
  /** kobo; the most it can be */
  max?: string;
  /** ids the record is about: invoiceId, billId, receiptId or parentId */
  about?: Record<string, string>;
}

/** The form for every kind. Mount it with a `key`, so each opening starts fresh. */
export function AdjustmentModal({ of, onClose }: { of: NewAdjustment; onClose: () => void }) {
  const toast = useToast();
  const qc = useQueryClient();
  const s = useSubmit();
  const { kind, max, about } = of;
  const { label, approval } = ADJUSTMENTS[kind];
  const [amount, setAmount] = useState(
    max && kind !== 'retention_held' ? formatNaira(max, { symbol: false }) : '',
  );
  const [date, setDate] = useState(lagosToday());
  const [dueDate, setDueDate] = useState('');
  const [reason, setReason] = useState('');
  const [method, setMethod] = useState('bank_transfer');
  const [bankId, setBankId] = useState('');
  const [tried, setTried] = useState(false);
  const kobo = parseNairaToKobo(amount);
  const amountProblem =
    kobo === null || kobo <= 0n
      ? 'Enter an amount, for example 1,500.00.'
      : max && kobo > BigInt(max)
        ? `Not more than ${formatNaira(max)}.`
        : undefined;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setTried(true);
    if (amountProblem || !date || reason.trim().length < 3) return;
    void s.run(async () => {
      const done = await api<Adjustment>('/accounting/adjustments', {
        method: 'POST',
        body: {
          kind,
          ...about,
          date,
          amount: kobo!.toString(),
          reason: reason.trim(),
          ...(TAKES_METHOD.has(kind) ? { method } : {}),
          ...((TAKES_BANK.has(kind) || (TAKES_METHOD.has(kind) && method !== 'cash')) && bankId
            ? { bankAccountId: bankId }
            : {}),
          ...(kind === 'retention_held' && dueDate ? { dueDate } : {}),
        },
      });
      await qc.invalidateQueries();
      toast(
        done.status === 'requested'
          ? `${done.number} is waiting for approval`
          : `${label}: ${done.number}`,
        'success',
      );
      onClose();
    });
  };
  return (
    <Modal open onClose={onClose} title={label}>
      <form className="stack" onSubmit={submit} noValidate>
        <p className="small muted">{EXPLAIN[kind]}</p>
        <TextField
          label="Amount (₦)"
          inputMode="decimal"
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
          hint={max ? `Up to ${formatNaira(max)}.` : undefined}
          error={tried || (kobo !== null && max && kobo > BigInt(max)) ? amountProblem : undefined}
          required
        />
        {TAKES_METHOD.has(kind) && (
          <BankSelect
            label="Paid into"
            method={method}
            value={bankId}
            onChange={setBankId}
            onMethod={setMethod}
          />
        )}
        {TAKES_BANK.has(kind) && (
          <BankSelect
            label={kind === 'chargeback_won' ? 'Paid back into' : 'Taken from'}
            method="bank_transfer"
            value={bankId}
            onChange={setBankId}
          />
        )}
        <TextField
          label="Date"
          type="date"
          value={date}
          onChange={(e) => setDate(e.target.value)}
          required
        />
        {kind === 'retention_held' && (
          <TextField
            label="Release on"
            type="date"
            value={dueDate}
            onChange={(e) => setDueDate(e.target.value)}
            hint="Optional: when this part should be paid."
          />
        )}
        <TextField
          label="Reason"
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          maxLength={500}
          error={tried && reason.trim().length < 3 ? 'Say why, in a few words.' : undefined}
          required
        />
        {approval && (
          <p className="small muted">Someone else approves this before it reaches the books.</p>
        )}
        <div className="actions" style={{ justifyContent: 'flex-end' }}>
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" loading={s.pending}>
            {approval ? 'Send for approval' : 'Record'}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

const NEXT: Partial<Record<AdjustmentKind, Array<[AdjustmentKind, string]>>> = {
  bad_debt_write_off: [['bad_debt_recovery', 'Record money recovered']],
  retention_held: [['retention_released', 'Release']],
  chargeback_opened: [
    ['chargeback_won', 'Won'],
    ['chargeback_lost', 'Lost'],
    ['chargeback_returned', 'Customer owes again'],
  ],
};

function State({ a }: { a: Adjustment }) {
  if (a.status === 'requested') return <Badge tone="warning">Waiting for approval</Badge>;
  if (a.status === 'rejected') return <Badge tone="danger">Turned down</Badge>;
  if (a.status === 'reversed') return <Badge tone="neutral">Reversed</Badge>;
  if (a.kind === 'retention_held' || a.kind === 'chargeback_opened')
    return a.left === '0' ? (
      <Badge tone="success">Finished</Badge>
    ) : (
      <Badge tone="info">Open</Badge>
    );
  return <Badge tone="success">Recorded</Badge>;
}

/** Bad debts, retention or disputes, with the next step for each. */
export function AdjustmentsTable({
  rows,
  caption,
  showDocument = true,
}: {
  rows: Adjustment[];
  caption: string;
  showDocument?: boolean;
}) {
  const { can } = useSession();
  const toast = useToast();
  const qc = useQueryClient();
  const s = useSubmit();
  const [next, setNext] = useState<NewAdjustment | null>(null);
  const [asking, setAsking] = useState<{ a: Adjustment; what: 'reject' | 'reverse' } | null>(null);
  const [reason, setReason] = useState('');
  const mayApprove = can('accounting:payment:approve');
  const mayAdd = can('accounting:payment:create');
  const ask = (a: Adjustment, what: 'reject' | 'reverse') => {
    setReason('');
    setAsking({ a, what });
  };
  const send = (path: string, body: object, done: string) =>
    void s.run(async () => {
      await api(`/accounting/adjustments/${path}`, { method: 'POST', body });
      await qc.invalidateQueries();
      setAsking(null);
      toast(done, 'success');
    });
  const about = (a: Adjustment): ReactNode => {
    const links = [
      a.invoice && ['invoices', 'Invoice', a.invoice],
      a.bill && ['bills', 'Bill', a.bill],
      a.receipt && ['receipts', 'Receipt', a.receipt],
    ].filter(Boolean) as Array<[string, string, Doc]>;
    return (
      <div>
        {a.contact?.name ?? (links.length ? null : 'All customers')}
        {links.map(([path, noun, d]) => (
          <span key={path} style={{ display: 'block' }}>
            <Link className="link small" href={`/accounting/${path}/${d.id}`}>
              {noun} {d.number}
            </Link>
          </span>
        ))}
      </div>
    );
  };
  return (
    <>
      <div className="table-wrap stack" tabIndex={0} role="region" aria-label={caption}>
        <table className="table">
          <caption className="visually-hidden">{caption}</caption>
          <thead>
            <tr>
              <th>Record</th>
              <th>Date</th>
              {showDocument && <th>For</th>}
              <th>State</th>
              <th className="num-col">Amount</th>
              <th className="num-col">Still open</th>
              <th>
                <span className="visually-hidden">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((a) => (
              <tr key={a.id}>
                <td>
                  <strong>{a.label}</strong>
                  <span className="muted small" style={{ display: 'block' }}>
                    {a.number}
                    {a.parent ? `, on ${a.parent.number}` : ''}. {a.reason}
                  </span>
                  {a.dueDate && a.left !== '0' && (
                    <span className="muted small" style={{ display: 'block' }}>
                      Release on {showDate(a.dueDate)}
                    </span>
                  )}
                  {BigInt(a.fromAllowance) > 0n && (
                    <span className="muted small" style={{ display: 'block' }}>
                      {formatNaira(a.fromAllowance)} came from what was set aside
                    </span>
                  )}
                </td>
                <td>{showDate(a.date)}</td>
                {showDocument && <td>{about(a)}</td>}
                <td>
                  <div>
                    <State a={a} />
                    <span className="muted small" style={{ display: 'block' }}>
                      {a.status === 'requested' && a.requestedBy
                        ? `Asked by ${a.requestedBy}`
                        : a.status === 'rejected'
                          ? a.decisionNote
                          : a.status === 'reversed'
                            ? a.reversalReason
                            : a.decidedBy
                              ? `Approved by ${a.decidedBy}`
                              : null}
                    </span>
                  </div>
                </td>
                <td className="num-col">
                  <Money kobo={a.amount} />
                </td>
                <td className="num-col">
                  {NEXT[a.kind] && a.status === 'posted' ? <Money kobo={a.left} /> : '—'}
                </td>
                <td>
                  <div className="actions">
                    {a.status === 'requested' && mayApprove && (
                      <>
                        <Button
                          small
                          aria-label={`Approve ${a.number}`}
                          disabled={s.pending}
                          onClick={() =>
                            send(`${a.id}/decide`, { decision: 'approved' }, `${a.number} approved`)
                          }
                        >
                          Approve
                        </Button>
                        <Button
                          small
                          variant="secondary"
                          aria-label={`Turn down ${a.number}`}
                          onClick={() => ask(a, 'reject')}
                        >
                          Turn down
                        </Button>
                      </>
                    )}
                    {a.left !== '0' &&
                      mayAdd &&
                      NEXT[a.kind]?.map(([kind, text]) => (
                        <Button
                          key={kind}
                          small
                          variant="secondary"
                          aria-label={`${text}: ${a.number}`}
                          onClick={() => setNext({ kind, max: a.left, about: { parentId: a.id } })}
                        >
                          {text}
                        </Button>
                      ))}
                    {a.status === 'posted' && mayApprove && (
                      <Button
                        small
                        variant="ghost"
                        aria-label={`Reverse ${a.number}`}
                        onClick={() => ask(a, 'reverse')}
                      >
                        Reverse
                      </Button>
                    )}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {next && (
        <AdjustmentModal
          key={`${next.kind}-${next.about?.parentId}`}
          of={next}
          onClose={() => setNext(null)}
        />
      )}
      <ReasonModal
        open={asking !== null}
        title={
          asking ? `${asking.what === 'reject' ? 'Turn down' : 'Reverse'} ${asking.a.number}` : ''
        }
        text={
          asking?.what === 'reject'
            ? 'Nothing is recorded in the books. The person who asked sees your reason.'
            : 'Use this when it was recorded by mistake. The books and the balance go back to how they were.'
        }
        confirmLabel={asking?.what === 'reject' ? 'Turn down' : 'Confirm reversal'}
        minLength={3}
        reason={reason}
        onReason={setReason}
        onClose={() => setAsking(null)}
        pending={s.pending}
        onConfirm={() =>
          asking!.what === 'reject'
            ? send(
                `${asking!.a.id}/decide`,
                { decision: 'rejected', note: reason.trim() },
                `${asking!.a.number} turned down`,
              )
            : send(
                `${asking!.a.id}/reverse`,
                { reason: reason.trim() },
                `${asking!.a.number} reversed`,
              )
        }
      />
    </>
  );
}

/** The whole list for one group, for its own page or a card on another. */
export function AdjustmentList({
  group,
  caption,
  empty,
  filterFn,
  children,
}: {
  group: AdjustmentGroup;
  caption: string;
  empty: { title: string; text: string };
  filterFn?: (a: Adjustment) => boolean;
  children?: (d: { adjustments: Adjustment[]; allowance: string }) => ReactNode;
}) {
  const { can } = useSession();
  const q = useAdjustments({ group });
  if (!can('accounting:payment:read'))
    return <Alert tone="warning">You do not have permission to see these records.</Alert>;
  if (q.isPending) return <Skeleton lines={5} />;
  if (q.isError) return <Alert tone="danger">{q.error.message}</Alert>;
  const adjustments = filterFn ? q.data.adjustments.filter(filterFn) : q.data.adjustments;
  const data = { ...q.data, adjustments };
  return (
    <>
      {children?.(data)}
      {adjustments.length === 0 ? (
        <EmptyState title={empty.title}>{empty.text}</EmptyState>
      ) : (
        <AdjustmentsTable rows={adjustments} caption={caption} />
      )}
    </>
  );
}

/** On an invoice, bill or receipt: what was held back, written off or disputed. Nothing when there is none. */
export function DocumentAdjustments({ rows }: { rows: Adjustment[] }) {
  if (rows.length === 0) return null;
  return (
    <Card title="Held back, written off or disputed">
      <AdjustmentsTable
        rows={rows}
        caption="Held back, written off or disputed"
        showDocument={false}
      />
    </Card>
  );
}
