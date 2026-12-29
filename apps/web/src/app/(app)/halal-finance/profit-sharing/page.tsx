'use client';
import {
  Alert,
  Button,
  Card,
  EmptyState,
  Modal,
  Money,
  MoneyField,
  PageHead,
  parseNairaToKobo,
  RowActions,
  SelectField,
  Skeleton,
  StatusBadge,
  TextAreaField,
  TextField,
} from '@barakah/ui';
import { type FormEvent, useState } from 'react';
import { Actions, formStyle, useSave } from '@/components/foundation/forms';
import { ReasonModal } from '@/components/islamic/financing-forms';
import { api } from '@/lib/api';
import { type ContractsData, percent } from '@/lib/financing';
import { today } from '@/lib/foundation';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';

interface Share {
  contractId: string;
  contractNo: string;
  partyName: string;
  shareBp: number;
  capitalKobo: string;
  amountKobo: string;
}
interface Basis {
  id: string;
  basis_no: string;
  project_name: string | null;
  from_date: string;
  to_date: string;
  result_kobo: string;
  books_kobo: string;
  business_bears_loss: boolean;
  note: string | null;
  decision_note: string | null;
  status: 'pending' | 'approved' | 'rejected' | 'reversed';
  requested_by_name: string | null;
  decided_by_name: string | null;
  given: Array<{ contract_no: string; party_name: string; kind: string; amount_kobo: string }>;
  expected: Share[];
}

const plain = (v: string) => v.replace('-', '');
const isLoss = (v: string) => v.startsWith('-');

export default function ProfitSharingPage() {
  const { can } = useSession();
  const allowed = can('islamic:financing:read');
  const q = useApi<{ bases: Basis[] }>('/islamic/financing/profit-bases', undefined, {
    enabled: allowed,
  });
  const [adding, setAdding] = useState(false);
  const [approving, setApproving] = useState<Basis | null>(null);
  const [undo, setUndo] = useState<Basis | null>(null);
  const save = useSave();
  if (!allowed)
    return (
      <Alert tone="warning">You do not have permission to see shared profit. Ask the owner.</Alert>
    );
  return (
    <>
      <PageHead
        title="Profit to share"
        sub="Agree what a period earned, then give each Mudarabah and Musharakah partner their share."
        actions={
          can('islamic:financing:create') && (
            <Button onClick={() => setAdding(true)}>Share a profit or loss</Button>
          )
        }
      />
      {q.isPending ? (
        <Skeleton lines={6} />
      ) : q.isError ? (
        <Alert tone="danger">{q.error.message}</Alert>
      ) : q.data.bases.length === 0 ? (
        <Card>
          <EmptyState icon="scale" title="Nothing shared yet">
            Profit is owed to partners only after someone approves the figure it comes from.
          </EmptyState>
        </Card>
      ) : (
        q.data.bases.map((b) => {
          const rows = b.expected.length
            ? b.expected.map((s) => ({
                no: s.contractNo,
                name: s.partyName,
                amount: s.amountKobo,
              }))
            : b.given.map((g) => ({
                no: g.contract_no,
                name: g.party_name,
                amount: g.kind === 'loss_shared' ? `-${g.amount_kobo}` : g.amount_kobo,
              }));
          return (
            <Card key={b.id} title={`${b.from_date} to ${b.to_date}`}>
              <div
                style={{
                  display: 'flex',
                  flexWrap: 'wrap',
                  gap: 12,
                  justifyContent: 'space-between',
                }}
              >
                <div>
                  <StatusBadge status={b.status === 'pending' ? 'pending_approval' : b.status} />{' '}
                  <span className="small muted">
                    <span className="num">{b.basis_no}</span>, {b.project_name ?? 'whole business'}
                    {b.requested_by_name ? `, asked by ${b.requested_by_name}` : ''}
                  </span>
                </div>
                {can('islamic:financing:approve') &&
                  (b.status === 'pending' || b.status === 'approved') && (
                    <RowActions
                      title={b.basis_no}
                      actions={[
                        {
                          label: 'Approve and record',
                          hidden: b.status !== 'pending',
                          onSelect: () => setApproving(b),
                        },
                        {
                          label: 'Reject',
                          danger: true,
                          hidden: b.status !== 'pending',
                          onSelect: () =>
                            save.run(
                              () =>
                                api(`/islamic/financing/profit-bases/${b.id}/decide`, {
                                  method: 'POST',
                                  body: { decision: 'rejected' },
                                }),
                              'Rejected. Nothing was recorded.',
                            ),
                        },
                        {
                          label: 'Reverse the sharing',
                          danger: true,
                          hidden: b.status !== 'approved',
                          onSelect: () => setUndo(b),
                        },
                      ]}
                    />
                  )}
              </div>
              <dl className="kv">
                <dt>{isLoss(b.result_kobo) ? 'Loss to share' : 'Profit to share'}</dt>
                <dd className="num">
                  <Money kobo={plain(b.result_kobo)} />
                </dd>
                <dt>{isLoss(b.books_kobo) ? 'Loss in the books' : 'Profit in the books'}</dt>
                <dd className="num">
                  <Money kobo={plain(b.books_kobo)} />
                </dd>
                {b.note && (
                  <>
                    <dt>Note</dt>
                    <dd>{b.note}</dd>
                  </>
                )}
                {b.decision_note && (
                  <>
                    <dt>Decision</dt>
                    <dd>{b.decision_note}</dd>
                  </>
                )}
              </dl>
              {b.business_bears_loss && isLoss(b.result_kobo) ? (
                <p className="small muted">The business bears this loss alone.</p>
              ) : (
                <ShareTable rows={rows} />
              )}
            </Card>
          );
        })
      )}
      {adding && <ShareModal onClose={() => setAdding(false)} />}
      {approving && <ApproveBasis b={approving} onClose={() => setApproving(null)} />}
      {undo && (
        <ReasonModal
          title={`Reverse ${undo.basis_no}`}
          text="Every partner’s share is taken back with an opposite entry. If some of the profit was already paid, reverse that payment first."
          label="Reverse"
          withDate
          path={`/islamic/financing/profit-bases/${undo.id}/reverse`}
          done="Sharing reversed"
          onClose={() => setUndo(null)}
        />
      )}
    </>
  );
}

function ShareTable({ rows }: { rows: Array<{ no: string; name: string; amount: string }> }) {
  if (!rows.length) return null;
  return (
    <div className="table-wrap stack">
      <table className="table">
        <thead>
          <tr>
            <th>Partner</th>
            <th className="num-col">Their share</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.no}>
              <td>
                {r.name}
                <div className="small muted num">{r.no}</div>
              </td>
              <td className="num num-col">
                {isLoss(r.amount) && 'Loss of '}
                <Money kobo={plain(r.amount)} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ApproveBasis({ b, onClose }: { b: Basis; onClose: () => void }) {
  const [date, setDate] = useState(b.to_date);
  const [note, setNote] = useState('');
  const { busy, run } = useSave();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const ok = await run(
      () =>
        api(`/islamic/financing/profit-bases/${b.id}/decide`, {
          method: 'POST',
          body: { decision: 'approved', date, note: note || undefined },
        }),
      'Shared and recorded in your books',
    );
    if (ok) onClose();
  };
  return (
    <Modal open onClose={onClose} title={`Approve ${b.basis_no}`}>
      <form onSubmit={submit} style={formStyle}>
        <TextField
          label="Record it on"
          type="date"
          required
          value={date}
          onChange={(e) => setDate(e.target.value)}
          hint="Choose a later date if those days are already closed"
        />
        <TextField label="Note (optional)" value={note} onChange={(e) => setNote(e.target.value)} />
        <Actions onCancel={onClose} busy={busy} label="Approve and record" />
      </form>
    </Modal>
  );
}

function ShareModal({ onClose }: { onClose: () => void }) {
  const month = today().slice(0, 8);
  const [from, setFrom] = useState(`${month}01`);
  const [to, setTo] = useState(today());
  const [project, setProject] = useState('');
  const [loss, setLoss] = useState(false);
  const [amount, setAmount] = useState('');
  const [own, setOwn] = useState('');
  const [bears, setBears] = useState(false);
  const [note, setNote] = useState('');
  const [preview, setPreview] = useState<Share[] | null>(null);
  const { busy, run } = useSave();
  const contracts = useApi<ContractsData>('/islamic/financing/contracts');
  const books = useApi<{ booksKobo: string }>(
    '/islamic/financing/books-profit',
    { from, to, ...(project ? { projectId: project } : {}) },
    { enabled: Boolean(from && to && from <= to) },
  );
  const kobo = (parseNairaToKobo(amount) ?? 0n).toString();
  const body = {
    projectId: project || undefined,
    from,
    to,
    resultKobo: loss && kobo !== '0' ? `-${kobo}` : kobo,
    ownCapitalKobo: loss && own ? (parseNairaToKobo(own) ?? 0n).toString() : '0',
    businessBearsLoss: loss && bears,
    note: note || undefined,
  };
  const change =
    <T,>(set: (v: T) => void) =>
    (v: T) => {
      set(v);
      setPreview(null);
    };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!preview) {
      await run(async () => {
        const r = await api<{ shares: Share[] }>('/islamic/financing/profit-bases/preview', {
          method: 'POST',
          body,
        });
        setPreview(r.shares);
      }, 'Shares worked out');
      return;
    }
    const ok = await run(
      () => api('/islamic/financing/profit-bases', { method: 'POST', body }),
      'Sent for approval',
    );
    if (ok) onClose();
  };
  const inBooks = books.data?.booksKobo;
  return (
    <Modal open onClose={onClose} title="Share a profit or loss">
      <form onSubmit={submit} style={formStyle}>
        <div className="form-row">
          <TextField
            label="From"
            type="date"
            required
            value={from}
            onChange={(e) => change(setFrom)(e.target.value)}
          />
          <TextField
            label="To"
            type="date"
            required
            min={from}
            value={to}
            onChange={(e) => change(setTo)(e.target.value)}
          />
        </div>
        {(contracts.data?.projects ?? []).length > 0 && (
          <SelectField
            label="Of"
            value={project}
            onChange={(e) => change(setProject)(e.target.value)}
          >
            <option value="">The whole business</option>
            {contracts.data!.projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </SelectField>
        )}
        {inBooks !== undefined && (
          <Alert tone="info">
            Your books show a {isLoss(inBooks) ? 'loss' : 'profit'} of{' '}
            <Money kobo={plain(inBooks)} /> for these dates.
          </Alert>
        )}
        <div className="form-row">
          <SelectField
            label="Result"
            value={loss ? 'loss' : 'profit'}
            onChange={(e) => change(setLoss)(e.target.value === 'loss')}
          >
            <option value="profit">Profit</option>
            <option value="loss">Loss</option>
          </SelectField>
          <MoneyField
            label="Amount to share"
            required
            value={amount}
            onChange={(e) => change(setAmount)(e.target.value)}
          />
        </div>
        {loss && (
          <>
            <MoneyField
              label="Your own capital in it"
              value={own}
              onChange={(e) => change(setOwn)(e.target.value)}
              hint="A loss follows the capital each side put in"
            />
            <SelectField
              label="Who bears it"
              value={bears ? 'business' : 'all'}
              onChange={(e) => change(setBears)(e.target.value === 'business')}
            >
              <option value="all">Everyone, by capital</option>
              <option value="business">The business alone, because it was at fault</option>
            </SelectField>
          </>
        )}
        <TextAreaField
          label="Note"
          value={note}
          onChange={(e) => setNote(e.target.value)}
          hint="Needed if the amount differs from your books"
        />
        {preview &&
          (preview.length ? (
            <>
              <ShareTable
                rows={preview.map((s) => ({
                  no: `${s.contractNo}, ${percent(s.shareBp)} of profit`,
                  name: s.partyName,
                  amount: s.amountKobo,
                }))}
              />
              <p className="small muted">Nothing is recorded until someone approves it.</p>
            </>
          ) : (
            <Alert tone="warning">
              No active partnership had capital in it on the last of these days.
            </Alert>
          ))}
        <Actions
          onCancel={onClose}
          busy={busy}
          label={preview?.length ? 'Ask for approval' : 'Work out the shares'}
        />
      </form>
    </Modal>
  );
}
