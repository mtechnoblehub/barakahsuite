'use client';
import {
  Alert,
  Button,
  Card,
  EmptyState,
  formatNaira,
  Modal,
  MoneyField,
  parseNairaToKobo,
  RowActions,
  SelectField,
  Skeleton,
  TextField,
} from '@barakah/ui';
import { type FormEvent, useState } from 'react';
import { PaidFromFields } from '@/components/foundation/fund-fields';
import { Actions, formStyle, useSave } from '@/components/foundation/forms';
import { ExportRows, nairaCell } from '@/components/list-export';
import { api } from '@/lib/api';
import type { PartyRow } from '@/lib/financing';
import { today } from '@/lib/foundation';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';

export interface LoanLite {
  id: string;
  loan_no: string;
  beneficiary_name: string;
  principal_kobo: string;
  repaid_kobo: string;
  waived_kobo: string;
  allowance_kobo: string;
  monthly_repayment_kobo: string | null;
}
export type LoanAction = 'waive' | 'allowance' | 'reschedule' | 'into-books' | 'history';

export const stillOwed = (l: LoanLite) =>
  BigInt(l.principal_kobo) - BigInt(l.repaid_kobo) - BigInt(l.waived_kobo);
const kobo = (v: string) => (parseNairaToKobo(v || '0') ?? 0n).toString();
export const plain = (v: string | bigint) => {
  const k = BigInt(v);
  const rest = k % 100n;
  return `${k / 100n}${rest ? `.${String(rest).padStart(2, '0')}` : ''}`;
};

const TITLE: Record<LoanAction, string> = {
  waive: 'Forgive',
  allowance: 'Set aside for',
  reschedule: 'Change repayments of',
  'into-books': 'Bring into the books:',
  history: 'History of',
};
const DONE: Record<Exclude<LoanAction, 'history'>, string> = {
  waive: 'Recorded as forgiven',
  allowance: 'Saved in your books',
  reschedule: 'New repayment plan saved',
  'into-books': 'The loan is now in your books',
};

export function LoanDialog({
  loan,
  action,
  onClose,
}: {
  loan: LoanLite;
  action: LoanAction;
  onClose: () => void;
}) {
  const owed = stillOwed(loan);
  const [amount, setAmount] = useState(
    action === 'waive'
      ? plain(owed)
      : action === 'allowance'
        ? plain(loan.allowance_kobo)
        : action === 'reschedule'
          ? plain(loan.monthly_repayment_kobo ?? '0')
          : '',
  );
  const [date, setDate] = useState(today());
  const [reason, setReason] = useState('');
  const { busy, run } = useSave();
  if (action === 'history')
    return (
      <Modal open onClose={onClose} title={`History of ${loan.loan_no}`}>
        <LoanHistory id={loan.id} />
      </Modal>
    );
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const body =
      action === 'waive'
        ? { amountKobo: kobo(amount), date, reason }
        : action === 'allowance'
          ? { allowanceKobo: kobo(amount), date, reason }
          : action === 'reschedule'
            ? { monthlyRepaymentKobo: kobo(amount), firstDueDate: date, reason }
            : { date };
    if (
      await run(
        () => api(`/islamic/qard-hasan/${loan.id}/${action}`, { method: 'POST', body }),
        DONE[action],
      )
    )
      onClose();
  };
  return (
    <Modal open onClose={onClose} title={`${TITLE[action]} ${loan.loan_no}`}>
      <form onSubmit={submit} style={formStyle}>
        <p className="small muted">
          {loan.beneficiary_name} still owes {formatNaira(owed)}.
        </p>
        {action === 'into-books' ? (
          <Alert tone="info">
            What is still owed is added to your books, against capital. Do this once, and only if it
            was never entered in your books another way.
          </Alert>
        ) : (
          <MoneyField
            label={
              action === 'waive'
                ? 'Amount forgiven'
                : action === 'allowance'
                  ? 'Amount you do not expect back'
                  : 'New monthly repayment'
            }
            required
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            hint={
              action === 'allowance'
                ? 'The loan is still owed. Enter 0 to take the estimate away.'
                : undefined
            }
          />
        )}
        <TextField
          label={action === 'reschedule' ? 'Next repayment due' : 'Date'}
          type="date"
          required
          value={date}
          onChange={(e) => setDate(e.target.value)}
        />
        {action !== 'into-books' && (
          <TextField
            label="Reason"
            required
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
        )}
        <Actions onCancel={onClose} busy={busy} label="Save" />
      </form>
    </Modal>
  );
}

const EVENT: Record<string, string> = {
  repayment: 'Repaid',
  waiver: 'Forgiven',
  allowance: 'Set aside changed',
  reschedule: 'Repayments changed',
  into_books: 'Brought into the books',
};
function LoanHistory({ id }: { id: string }) {
  const q = useApi<{
    history: Array<{
      date: string;
      kind: string;
      amount: string | null;
      note: string | null;
      by: string | null;
    }>;
  }>(`/islamic/qard-hasan/${id}/history`);
  if (q.isPending) return <Skeleton lines={3} />;
  if (q.isError) return <Alert tone="danger">{q.error.message}</Alert>;
  if (!q.data.history.length)
    return <EmptyState icon="hand-coins" title="Nothing since it was given" />;
  return (
    <dl className="kv">
      {q.data.history.map((h, i) => (
        <HistoryLine key={i} h={h} />
      ))}
    </dl>
  );
}
function HistoryLine({
  h,
}: {
  h: { date: string; kind: string; amount: string | null; note: string | null; by: string | null };
}) {
  return (
    <>
      <dt>{h.date}</dt>
      <dd>
        {EVENT[h.kind] ?? h.kind.replace(/_/g, ' ')}
        {h.amount && h.amount !== '0' ? ` ${formatNaira(h.amount)}` : ''}
        <div className="small muted">{[h.note, h.by].filter(Boolean).join(', ')}</div>
      </dd>
    </>
  );
}

interface Received {
  id: string;
  loan_no: string;
  lender_name: string;
  principal_kobo: string;
  repaid_kobo: string;
  waived_kobo: string;
  owed_kobo: string;
  received_date: string;
  due_date: string | null;
  purpose: string;
}

/** Interest-free loans other people have given the business. */
export function QardReceived() {
  const { can } = useSession();
  const q = useApi<{ loans: Received[] }>('/islamic/qard-received');
  const [adding, setAdding] = useState(false);
  const [settling, setSettling] = useState<Received | null>(null);
  return (
    <Card>
      <div className="card-head">
        <div>
          <h2>Qard Hasan you received</h2>
          <p className="small muted">
            Interest-free loans others gave you. They show in your books as money you owe.
          </p>
        </div>
        <div className="actions">
          <ExportRows
            fileName="qard-hasan-received"
            rows={q.data?.loans}
            columns={[
              { title: 'Loan', value: (r) => r.loan_no },
              { title: 'Lender', value: (r) => r.lender_name },
              { title: 'Received', value: (r) => r.received_date },
              { title: 'Due', value: (r) => r.due_date ?? '' },
              { title: 'Amount', value: (r) => nairaCell(r.principal_kobo) },
              { title: 'Repaid', value: (r) => nairaCell(r.repaid_kobo) },
              { title: 'Forgiven', value: (r) => nairaCell(r.waived_kobo) },
              { title: 'Still owed', value: (r) => nairaCell(r.owed_kobo) },
            ]}
          />
          {can('islamic:qard_hasan:create') && (
            <Button variant="secondary" onClick={() => setAdding(true)}>
              Record loan received
            </Button>
          )}
        </div>
      </div>
      {q.isPending ? (
        <Skeleton lines={3} />
      ) : q.isError ? (
        <Alert tone="danger">{q.error.message}</Alert>
      ) : q.data.loans.length === 0 ? (
        <EmptyState icon="hand-coins" title="No loans received" />
      ) : (
        <div className="table-wrap stack">
          <table className="table">
            <thead>
              <tr>
                <th>Lender</th>
                <th>Due</th>
                <th className="num-col">Amount</th>
                <th className="num-col">Still owed</th>
                <th className="num-col">Action</th>
              </tr>
            </thead>
            <tbody>
              {q.data.loans.map((l) => (
                <tr key={l.id}>
                  <td>
                    {l.lender_name}
                    <div className="small muted">
                      <span className="num">{l.loan_no}</span>, {l.purpose}
                    </div>
                  </td>
                  <td>{l.due_date ?? 'No date set'}</td>
                  <td className="num num-col">{formatNaira(l.principal_kobo)}</td>
                  <td className="num num-col">{formatNaira(l.owed_kobo)}</td>
                  <td className="num-col">
                    <RowActions
                      title={l.loan_no}
                      sub={l.lender_name}
                      actions={[
                        {
                          label: 'Record repayment',
                          hidden: l.owed_kobo === '0' || !can('islamic:qard_hasan:approve'),
                          onSelect: () => setSettling(l),
                        },
                      ]}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {adding && <ReceiveModal onClose={() => setAdding(false)} />}
      {settling && <SettleModal loan={settling} onClose={() => setSettling(null)} />}
    </Card>
  );
}

function ReceiveModal({ onClose }: { onClose: () => void }) {
  const { can } = useSession();
  const parties = useApi<{ parties: PartyRow[] }>('/islamic/financing/parties', undefined, {
    enabled: can('islamic:financing:read'),
  });
  const [party, setParty] = useState('');
  const [lender, setLender] = useState('');
  const [amount, setAmount] = useState('');
  const [date, setDate] = useState(today());
  const [due, setDue] = useState('');
  const [purpose, setPurpose] = useState('');
  const [method, setMethod] = useState<'cash' | 'bank_transfer'>('bank_transfer');
  const [bank, setBank] = useState('');
  const { busy, run } = useSave();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const ok = await run(
      () =>
        api('/islamic/qard-received', {
          method: 'POST',
          body: {
            lenderName: lender,
            partyId: party || undefined,
            amountKobo: kobo(amount),
            receivedDate: date,
            dueDate: due || undefined,
            purpose,
            method,
            bankAccountId: method === 'bank_transfer' && bank ? bank : undefined,
          },
        }),
      'Loan recorded in your books',
    );
    if (ok) onClose();
  };
  return (
    <Modal open onClose={onClose} title="Record loan received">
      <form onSubmit={submit} style={formStyle}>
        {(parties.data?.parties ?? []).length > 0 && (
          <SelectField
            label="From your financiers"
            value={party}
            onChange={(e) => {
              setParty(e.target.value);
              const known = parties.data!.parties.find((p) => p.id === e.target.value);
              if (known) setLender(known.name);
            }}
          >
            <option value="">Someone else</option>
            {parties.data!.parties.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </SelectField>
        )}
        {!party && (
          <TextField
            label="Who lent it"
            required
            value={lender}
            onChange={(e) => setLender(e.target.value)}
          />
        )}
        <MoneyField
          label="Amount"
          required
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
          hint="Only what you received is repaid. Nothing is added."
        />
        <div className="form-row">
          <TextField
            label="Received on"
            type="date"
            required
            value={date}
            onChange={(e) => setDate(e.target.value)}
          />
          <TextField
            label="Due by (optional)"
            type="date"
            min={date}
            value={due}
            onChange={(e) => setDue(e.target.value)}
          />
        </div>
        <PaidFromFields
          label="Received by"
          method={method}
          onMethod={setMethod}
          bankAccountId={bank}
          onBank={setBank}
        />
        <TextField
          label="What it is for"
          required
          value={purpose}
          onChange={(e) => setPurpose(e.target.value)}
        />
        <Actions onCancel={onClose} busy={busy} label="Record loan" />
      </form>
    </Modal>
  );
}

function SettleModal({ loan, onClose }: { loan: Received; onClose: () => void }) {
  const [kind, setKind] = useState<'repayment' | 'waiver'>('repayment');
  const [amount, setAmount] = useState(plain(loan.owed_kobo));
  const [date, setDate] = useState(today());
  const [method, setMethod] = useState<'cash' | 'bank_transfer'>('bank_transfer');
  const [bank, setBank] = useState('');
  const [note, setNote] = useState('');
  const { busy, run } = useSave();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const ok = await run(
      () =>
        api(`/islamic/qard-received/${loan.id}/settle`, {
          method: 'POST',
          body: {
            kind,
            amountKobo: kobo(amount),
            date,
            method,
            bankAccountId:
              kind === 'repayment' && method === 'bank_transfer' && bank ? bank : undefined,
            note: note.trim() || undefined,
          },
        }),
      kind === 'repayment' ? 'Repayment recorded' : 'Recorded as forgiven',
    );
    if (ok) onClose();
  };
  return (
    <Modal open onClose={onClose} title={`Repay ${loan.lender_name}`}>
      <form onSubmit={submit} style={formStyle}>
        <SelectField
          label="What happened"
          value={kind}
          onChange={(e) => setKind(e.target.value as typeof kind)}
        >
          <option value="repayment">You repaid it</option>
          <option value="waiver">The lender forgave it</option>
        </SelectField>
        <div className="form-row">
          <MoneyField
            label="Amount"
            required
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
          />
          <TextField
            label="Date"
            type="date"
            required
            value={date}
            onChange={(e) => setDate(e.target.value)}
          />
        </div>
        {kind === 'repayment' && (
          <PaidFromFields
            label="Paid by"
            method={method}
            onMethod={setMethod}
            bankAccountId={bank}
            onBank={setBank}
          />
        )}
        <TextField
          label={kind === 'waiver' ? 'How they agreed' : 'Note (optional)'}
          required={kind === 'waiver'}
          value={note}
          onChange={(e) => setNote(e.target.value)}
        />
        <Actions onCancel={onClose} busy={busy} label="Save" />
      </form>
    </Modal>
  );
}
