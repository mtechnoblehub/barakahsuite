'use client';
import { FUND_TREATMENT_LABEL, type FundTreatment } from '@barakah/contracts';
import {
  Alert,
  Badge,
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
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { type FormEvent, useState } from 'react';
import { FundBankField, TreatmentField } from '@/components/foundation/fund-fields';
import { Actions, formStyle, FundModal, useSave } from '@/components/foundation/forms';
import { ExportRows, nairaCell } from '@/components/list-export';
import { api } from '@/lib/api';
import { type Fund, type FundsData, fundTypeLabel, today } from '@/lib/foundation';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';

interface Movement {
  id: string;
  movement_no: string;
  kind: 'transfer' | 'administration';
  fund_name: string;
  to_fund_name: string | null;
  amount_kobo: string;
  move_date: string;
  reason: string;
  authority: string | null;
  flagged: boolean;
  status: 'pending_approval' | 'approved' | 'rejected';
  requested_by: string;
  requested_by_name: string | null;
  decided_by_name: string | null;
}

export default function FundAccountsPage() {
  const { can, state } = useSession();
  const router = useRouter();
  const allowed = can('islamic:fund:read');
  const q = useApi<FundsData>('/islamic/funds', undefined, { enabled: allowed });
  const m = useApi<{ movements: Movement[] }>('/islamic/fund-movements', undefined, {
    enabled: allowed,
  });
  const [adding, setAdding] = useState(false);
  const [setUp, setSetUp] = useState<Fund | null>(null);
  const [moving, setMoving] = useState(false);
  const save = useSave();
  if (!allowed)
    return <Alert tone="warning">You do not have permission to see funds. Ask the owner.</Alert>;
  const funds = q.data?.funds ?? [];
  const me = state.status === 'ready' ? state.me.id : '';
  const decide = (id: string, decision: 'approved' | 'rejected') =>
    void save.run(
      () => api(`/islamic/fund-movements/${id}/decide`, { method: 'POST', body: { decision } }),
      decision === 'approved' ? 'Approved and recorded in the books' : 'Request rejected',
    );
  return (
    <>
      <PageHead
        title="Fund accounts"
        sub="What each fund holds, whose money it is, and money moved between funds."
        actions={
          <div className="actions">
            <ExportRows
              fileName="funds"
              rows={q.data?.funds}
              columns={[
                { title: 'Code', value: (r) => r.code },
                { title: 'Fund', value: (r) => r.name },
                { title: 'Type', value: (r) => fundTypeLabel(r.fund_type) },
                { title: 'Whose money', value: (r) => FUND_TREATMENT_LABEL[r.treatment] },
                { title: 'Restricted', value: (r) => (r.restricted ? 'Yes' : 'No') },
                { title: 'Balance', value: (r) => nairaCell(r.current_balance_kobo) },
              ]}
            />
            {can('islamic:disbursement:create') && funds.length > 0 && (
              <Button variant="secondary" onClick={() => setMoving(true)}>
                Move or use fund money
              </Button>
            )}
            {can('islamic:fund:create') && (
              <Button onClick={() => setAdding(true)}>New fund</Button>
            )}
          </div>
        }
      />
      {q.isPending ? (
        <Skeleton lines={6} />
      ) : q.isError ? (
        <Alert tone="danger">{q.error.message}</Alert>
      ) : (
        <>
          {can('islamic:fund:edit') && (
            <Card title="How you usually hold charity money">
              <div style={formStyle}>
                <TreatmentField
                  value={q.data.defaultTreatment ?? 'own'}
                  onChange={(v: FundTreatment) =>
                    void save.run(
                      () =>
                        api('/islamic/fund-settings', {
                          method: 'PATCH',
                          body: { defaultTreatment: v },
                        }),
                      'Saved for new funds',
                    )
                  }
                />
                <p className="small muted">
                  New funds start with this choice, and each fund can differ. Agree it with your
                  accountant and Shariah adviser.
                </p>
              </div>
            </Card>
          )}
          <Card title="Funds">
            {funds.length === 0 ? (
              <EmptyState icon="landmark" title="No funds yet">
                Create a fund to keep Zakah, Sadaqah, Waqf or Qard Hasan money apart from your own.
              </EmptyState>
            ) : (
              <div className="table-wrap stack">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Fund</th>
                      <th>Whose money</th>
                      <th>Kept in</th>
                      <th className="num-col">Balance</th>
                      <th className="num-col">Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {funds.map((f) => (
                      <tr key={f.id}>
                        <td>
                          <Link className="link" href={`/halal-finance/fund-accounts/${f.id}`}>
                            {f.name}
                          </Link>
                          <div className="small muted">
                            {fundTypeLabel(f.fund_type)}
                            {f.restricted ? ', restricted' : ''}
                          </div>
                        </td>
                        <td>
                          {f.posting === 'shared' ? (
                            <Badge tone="warning">Needs setting up</Badge>
                          ) : (
                            FUND_TREATMENT_LABEL[f.treatment]
                          )}
                        </td>
                        <td>
                          {f.posting === 'shared'
                            ? 'Shared account'
                            : (f.bank_name ?? 'Its own account')}
                        </td>
                        <td className="num num-col">
                          <Money kobo={f.current_balance_kobo} />
                        </td>
                        <td className="num-col">
                          <RowActions
                            title={f.name}
                            actions={[
                              {
                                label: 'See statement',
                                onSelect: () => router.push(`/halal-finance/fund-accounts/${f.id}`),
                              },
                              {
                                label: 'Set up its accounts',
                                hidden: f.posting !== 'shared' || !can('islamic:fund:edit'),
                                onSelect: () => setSetUp(f),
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
          </Card>
          <Card title="Money moved or used">
            {(m.data?.movements ?? []).length === 0 ? (
              <EmptyState icon="scale" title="Nothing moved yet">
                Transfers between funds and the cost of running them appear here.
              </EmptyState>
            ) : (
              <div className="table-wrap stack">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Request</th>
                      <th>What</th>
                      <th className="num-col">Amount</th>
                      <th>Status</th>
                      <th className="num-col">Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {m.data!.movements.map((x) => (
                      <tr key={x.id}>
                        <td>
                          <span className="num">{x.movement_no}</span>
                          <div className="small muted">
                            {x.move_date}
                            {x.requested_by_name ? `, ${x.requested_by_name}` : ''}
                          </div>
                        </td>
                        <td>
                          {x.kind === 'transfer'
                            ? `${x.fund_name} to ${x.to_fund_name}`
                            : `Running cost of ${x.fund_name}`}
                          <div className="small muted">{x.reason}</div>
                          {x.flagged && (
                            <div className="small">
                              <Badge tone="warning">Outside its purpose</Badge> Allowed by:{' '}
                              {x.authority}
                            </div>
                          )}
                        </td>
                        <td className="num num-col">
                          <Money kobo={x.amount_kobo} />
                        </td>
                        <td>
                          <StatusBadge status={x.status} />
                        </td>
                        <td className="num-col">
                          {x.status === 'pending_approval' &&
                            can('islamic:disbursement:approve') &&
                            x.requested_by !== me && (
                              <RowActions
                                title={x.movement_no}
                                actions={[
                                  { label: 'Approve', onSelect: () => decide(x.id, 'approved') },
                                  { label: 'Reject', onSelect: () => decide(x.id, 'rejected') },
                                ]}
                              />
                            )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        </>
      )}
      <FundModal open={adding} onClose={() => setAdding(false)} />
      {setUp && <SetUpModal fund={setUp} onClose={() => setSetUp(null)} />}
      {moving && <MoveModal funds={funds} onClose={() => setMoving(false)} />}
    </>
  );
}

function SetUpModal({ fund, onClose }: { fund: Fund; onClose: () => void }) {
  const [treatment, setTreatment] = useState<FundTreatment>('own');
  const [bank, setBank] = useState('');
  const [date, setDate] = useState(today());
  const { busy, run } = useSave();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const ok = await run(
      () =>
        api(`/islamic/funds/${fund.id}/set-up`, {
          method: 'POST',
          body: { treatment, date, bankAccountId: bank || undefined },
        }),
      `${fund.name} now has its own accounts`,
    );
    if (ok) onClose();
  };
  return (
    <Modal open onClose={onClose} title={`Set up ${fund.name}`}>
      <form onSubmit={submit} style={formStyle}>
        <Alert tone="info">
          One journal moves what this fund holds out of the shared account, and its money out of
          your main bank account. Past entries stay as they are. This cannot be undone.
        </Alert>
        <TreatmentField value={treatment} onChange={setTreatment} />
        <FundBankField value={bank} onChange={setBank} />
        <TextField
          label="Date of the journal"
          type="date"
          required
          value={date}
          onChange={(e) => setDate(e.target.value)}
        />
        <Actions onCancel={onClose} busy={busy} label="Set up accounts" />
      </form>
    </Modal>
  );
}

function MoveModal({ funds, onClose }: { funds: Fund[]; onClose: () => void }) {
  const [kind, setKind] = useState<'transfer' | 'administration'>('transfer');
  const usable = funds.filter(
    (f) => f.posting === 'dedicated' && !(f.fund_type === 'waqf' && f.treatment === 'own'),
  );
  const [fromId, setFromId] = useState(usable[0]?.id ?? '');
  const [toId, setToId] = useState('');
  const [amount, setAmount] = useState('');
  const [date, setDate] = useState(today());
  const [reason, setReason] = useState('');
  const [authority, setAuthority] = useState('');
  const { busy, run } = useSave();
  const from = usable.find((f) => f.id === fromId);
  const targets = funds.filter(
    (f) =>
      f.posting === 'dedicated' &&
      f.id !== fromId &&
      (from?.fund_type !== 'zakah' || f.fund_type === 'zakah'),
  );
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const ok = await run(
      () =>
        api('/islamic/fund-movements', {
          method: 'POST',
          body: {
            kind,
            fundId: fromId,
            toFundId: kind === 'transfer' ? toId : undefined,
            amountKobo: (parseNairaToKobo(amount) ?? 0n).toString(),
            date,
            reason,
            authority: authority.trim() || undefined,
          },
        }),
      'Sent for approval',
    );
    if (ok) onClose();
  };
  if (!usable.length)
    return (
      <Modal open onClose={onClose} title="Move or use fund money">
        <Alert tone="info">
          Set up the accounts of a fund first. Waqf capital cannot be moved.
        </Alert>
      </Modal>
    );
  return (
    <Modal open onClose={onClose} title="Move or use fund money">
      <form onSubmit={submit} style={formStyle}>
        <SelectField
          label="What for"
          value={kind}
          onChange={(e) => setKind(e.target.value as typeof kind)}
        >
          <option value="transfer">Move to another fund</option>
          <option value="administration">Pay a cost of running the fund</option>
        </SelectField>
        <SelectField
          label="From"
          required
          value={fromId}
          onChange={(e) => {
            setFromId(e.target.value);
            setToId('');
          }}
        >
          {usable.map((f) => (
            <option key={f.id} value={f.id}>
              {f.name}
            </option>
          ))}
        </SelectField>
        {kind === 'transfer' && (
          <SelectField label="To" required value={toId} onChange={(e) => setToId(e.target.value)}>
            <option value="">Choose a fund</option>
            {targets.map((f) => (
              <option key={f.id} value={f.id}>
                {f.name}
              </option>
            ))}
          </SelectField>
        )}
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
        <TextField
          label="Reason"
          required
          value={reason}
          onChange={(e) => setReason(e.target.value)}
        />
        <TextAreaField
          label="What allows it"
          value={authority}
          onChange={(e) => setAuthority(e.target.value)}
          hint="Needed when a restricted fund is used for something else: a ruling, or the donor’s permission"
        />
        <Actions onCancel={onClose} busy={busy} label="Ask for approval" />
      </form>
    </Modal>
  );
}
