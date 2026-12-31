'use client';
import { COMMISSION_BASES, type CommissionBasis } from '@barakah/contracts';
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
  parseNairaToKobo,
  SelectField,
  Skeleton,
  Stat,
  TextField,
  useToast,
} from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { type FormEvent, useState } from 'react';
import { ReasonModal } from '@/components/credit-refund';
import { ExternalCommissionsCard } from '@/components/external-commissions-card';
import { MoneyOutModal } from '@/components/money-out-modal';
import { api } from '@/lib/api';
import { lagosToday, showDate } from '@/lib/invoice-form';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';
import type { Contact } from '@/lib/types';
import { useSubmit } from '@/lib/use-submit';

interface Line {
  invoiceId: string;
  invoice: string;
  name: string;
  agent: boolean;
  rateBp: number;
  base: string;
  amount: string;
}
interface Run {
  id: string;
  number: string;
  upTo: string;
  total: string;
  status: 'requested' | 'posted' | 'rejected' | 'reversed';
  requestedBy: string | null;
  note: string | null;
  lines: Line[];
}
interface Balance {
  userId: string | null;
  agentId: string | null;
  name: string;
  earned: string;
  paid: string;
  due: string;
}
interface Data {
  rates: Array<{
    id: string;
    userId: string | null;
    agentId: string | null;
    name: string;
    rateBp: number;
    basis: CommissionBasis;
    startsOn: string;
    endsOn: string | null;
  }>;
  agentCustomers: Array<{ agentId: string; agent: string; customerId: string; customer: string }>;
  waiting: string;
  balances: Balance[];
  runs: Run[];
  payments: Array<{
    id: string;
    number: string;
    name: string;
    date: string;
    amount: string;
    wht: string;
    status: 'posted' | 'reversed';
  }>;
}
const pct = (bp: number) => `${bp / 100}%`;
const PATH = '/accounting/commission';

function Lines({ lines, label }: { lines: Line[]; label: string }) {
  return (
    <div className="table-wrap stack" tabIndex={0} role="region" aria-label={label}>
      <table className="table">
        <caption className="visually-hidden">{label}</caption>
        <thead>
          <tr>
            <th>Who</th>
            <th>Invoice</th>
            <th className="num-col">Sale before VAT</th>
            <th className="num-col">Rate</th>
            <th className="num-col">Commission</th>
          </tr>
        </thead>
        <tbody>
          {lines.map((l) => (
            <tr key={`${l.invoiceId}:${l.name}:${l.agent}`}>
              <td>{l.name}</td>
              <td>
                <Link className="link" href={`/accounting/invoices/${l.invoiceId}`}>
                  {l.invoice}
                </Link>
              </td>
              <td className="num-col">
                <Money kobo={l.base} />
              </td>
              <td className="num-col">{pct(l.rateBp)}</td>
              <td className="num-col">
                <Money kobo={l.amount} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function RateModal({ onClose }: { onClose: () => void }) {
  const toast = useToast();
  const qc = useQueryClient();
  const s = useSubmit();
  const team = useApi<{ people: Array<{ id: string; name: string }> }>('/accounting/sales-people');
  const contacts = useApi<{ contacts: Contact[] }>('/accounting/contacts', {
    active: 'true',
    limit: 200,
  });
  const [who, setWho] = useState('');
  const [rate, setRate] = useState('');
  const [basis, setBasis] = useState<CommissionBasis>('invoiced');
  const [from, setFrom] = useState(`${lagosToday().slice(0, 7)}-01`);
  const [tried, setTried] = useState(false);
  const bp = /^\d{1,3}(\.\d{1,2})?$/.test(rate.trim()) ? Math.round(Number(rate) * 100) : 0;
  const problem = bp < 1 || bp > 10_000 ? 'Enter a rate, for example 5 or 2.5.' : undefined;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setTried(true);
    if (problem || !from) return;
    const [kind, id] = who.split(':');
    void s.run(async () => {
      await api(`${PATH}/rates`, {
        method: 'POST',
        body: {
          ...(kind === 'user' ? { userId: id } : kind === 'agent' ? { agentId: id } : {}),
          rateBp: bp,
          basis,
          startsOn: from,
        },
      });
      await qc.invalidateQueries();
      toast('Commission rate added', 'success');
      onClose();
    });
  };
  return (
    <Modal open onClose={onClose} title="Add a commission rate">
      <form className="stack" onSubmit={submit} noValidate>
        <SelectField
          label="Who earns it"
          value={who}
          onChange={(e) => setWho(e.target.value)}
          hint="A person’s own rate is used before the one for everyone."
        >
          <option value="">Everyone who makes sales</option>
          <optgroup label="Your team">
            {(team.data?.people ?? []).map((p) => (
              <option key={p.id} value={`user:${p.id}`}>
                {p.name}
              </option>
            ))}
          </optgroup>
          <optgroup label="Outside agents">
            {(contacts.data?.contacts ?? []).map((c) => (
              <option key={c.id} value={`agent:${c.id}`}>
                {c.name}
              </option>
            ))}
          </optgroup>
        </SelectField>
        <TextField
          label="Rate (%)"
          inputMode="decimal"
          value={rate}
          onChange={(e) => setRate(e.target.value)}
          hint="Of the sale before VAT."
          error={tried ? problem : undefined}
          required
        />
        <SelectField
          label="When it is earned"
          value={basis}
          onChange={(e) => setBasis(e.target.value as CommissionBasis)}
        >
          {Object.entries(COMMISSION_BASES).map(([k, label]) => (
            <option key={k} value={k}>
              {label}
            </option>
          ))}
        </SelectField>
        <TextField
          label="For invoices from"
          type="date"
          value={from}
          onChange={(e) => setFrom(e.target.value)}
          required
        />
        <div className="actions" style={{ justifyContent: 'flex-end' }}>
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" loading={s.pending}>
            Add rate
          </Button>
        </div>
      </form>
    </Modal>
  );
}

function AgentCustomers({
  agent,
  chosen,
  onClose,
}: {
  agent: { id: string; name: string };
  chosen: string[];
  onClose: () => void;
}) {
  const toast = useToast();
  const qc = useQueryClient();
  const s = useSubmit();
  const q = useApi<{ contacts: Contact[] }>('/accounting/contacts', {
    kind: 'customer',
    active: 'true',
    limit: 200,
  });
  const [picked, setPicked] = useState(new Set(chosen));
  return (
    <Modal open onClose={onClose} title={`Customers ${agent.name} brought`}>
      <div className="stack">
        <p className="small muted">
          {agent.name} earns on every invoice to the customers you tick.
        </p>
        <fieldset className="field">
          <legend>Customers</legend>
          <div style={{ maxBlockSize: 300, overflowY: 'auto' }}>
            {(q.data?.contacts ?? [])
              .filter((c) => c.id !== agent.id)
              .map((c) => (
                <label key={c.id} className="check">
                  <input
                    type="checkbox"
                    checked={picked.has(c.id)}
                    onChange={() =>
                      setPicked((p) => {
                        const n = new Set(p);
                        if (!n.delete(c.id)) n.add(c.id);
                        return n;
                      })
                    }
                  />{' '}
                  {c.name}
                </label>
              ))}
          </div>
        </fieldset>
        <div className="actions" style={{ justifyContent: 'flex-end' }}>
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            loading={s.pending}
            disabled={!q.data}
            onClick={() =>
              void s.run(async () => {
                await api(`${PATH}/agents/${agent.id}/customers`, {
                  method: 'PUT',
                  body: { customerIds: [...picked] },
                });
                await qc.invalidateQueries();
                toast('Customers saved', 'success');
                onClose();
              })
            }
          >
            Save
          </Button>
        </div>
      </div>
    </Modal>
  );
}

const STATE: Record<
  Run['status'],
  { tone: 'warning' | 'success' | 'danger' | 'neutral'; label: string }
> = {
  requested: { tone: 'warning', label: 'Waiting for approval' },
  posted: { tone: 'success', label: 'Recorded' },
  rejected: { tone: 'danger', label: 'Turned down' },
  reversed: { tone: 'neutral', label: 'Reversed' },
};

export default function CommissionPage() {
  const { can } = useSession();
  const toast = useToast();
  const qc = useQueryClient();
  const s = useSubmit();
  const allowed = can('accounting:payment:read');
  const mayApprove = can('accounting:payment:approve');
  const mayCreate = can('accounting:payment:create');
  const q = useApi<Data>(PATH, undefined, { enabled: allowed });
  const [adding, setAdding] = useState(false);
  const [agent, setAgent] = useState<{ id: string; name: string } | null>(null);
  const [paying, setPaying] = useState<Balance | null>(null);
  const [wht, setWht] = useState('');
  const [upTo, setUpTo] = useState(lagosToday());
  const [ask, setAsk] = useState<{
    path: string;
    title: string;
    text: string;
    reject?: boolean;
  } | null>(null);
  const [reason, setReason] = useState('');
  const preview = useApi<{ total: string; lines: Line[] }>(
    `${PATH}/preview`,
    { upTo },
    {
      enabled: allowed && Boolean(upTo),
    },
  );
  if (!allowed) return <Alert tone="warning">You do not have permission to see payments.</Alert>;
  const send = (path: string, body: object, done: string) =>
    void s.run(async () => {
      await api(`${PATH}/${path}`, { method: 'POST', body });
      await qc.invalidateQueries();
      setAsk(null);
      toast(done, 'success');
    });
  const question = (a: NonNullable<typeof ask>) => {
    setReason('');
    setAsk(a);
  };
  const d = q.data;
  const open = d?.runs.find((r) => r.status === 'requested');
  const owed = (d?.balances ?? []).reduce((t, b) => t + BigInt(b.due), 0n);
  return (
    <>
      <PageHead
        title="Commission"
        sub="What your sales people, agents, and external invoice-linked payees earn — recorded under Expenses."
        actions={
          mayApprove ? <Button onClick={() => setAdding(true)}>Add a rate</Button> : undefined
        }
      />
      <ExternalCommissionsCard />
      {q.isPending ? (
        <Skeleton lines={5} />
      ) : q.isError ? (
        <Alert tone="danger">{q.error.message}</Alert>
      ) : (
        <>
          <div className="stats">
            <Stat
              label="Earned, not yet recorded"
              icon="hourglass"
              value={<Money kobo={open ? '0' : d!.waiting} />}
            />
            <Stat label="To pay" icon="wallet" value={<Money kobo={owed.toString()} />} />
          </div>
          {open ? (
            <Card title={`${open.number} is waiting for approval`}>
              <p>
                <strong>
                  <Money kobo={open.total} />
                </strong>{' '}
                <span className="muted">
                  up to {showDate(open.upTo)}
                  {open.requestedBy ? `, asked for by ${open.requestedBy}` : ''}
                </span>
              </p>
              <Lines lines={open.lines} label={`Commission in ${open.number}`} />
              {mayApprove && (
                <div className="form-actions submit-first">
                  <Button
                    loading={s.pending}
                    onClick={() =>
                      send(
                        `runs/${open.id}/decide`,
                        { decision: 'approved' },
                        `${open.number} is in the books`,
                      )
                    }
                  >
                    Approve
                  </Button>
                  <Button
                    variant="ghost"
                    onClick={() =>
                      question({
                        path: `runs/${open.id}/decide`,
                        title: `Turn down ${open.number}`,
                        text: 'Nothing is recorded. It can be worked out again.',
                        reject: true,
                      })
                    }
                  >
                    Turn down
                  </Button>
                </div>
              )}
            </Card>
          ) : (
            d!.rates.length > 0 && (
              <Card title="Work out commission">
                <TextField
                  label="Up to"
                  type="date"
                  value={upTo}
                  onChange={(e) => setUpTo(e.target.value)}
                  hint="Credit notes and cancelled invoices since last time are taken off."
                />
                {preview.data &&
                  (preview.data.lines.length ? (
                    <>
                      <Lines lines={preview.data.lines} label="Commission not yet recorded" />
                      <p>
                        Total <strong>{formatNaira(preview.data.total)}</strong>
                      </p>
                      {mayCreate && (
                        <Button
                          loading={s.pending}
                          onClick={() => send('runs', { upTo }, 'Commission sent for approval')}
                        >
                          Send for approval
                        </Button>
                      )}
                    </>
                  ) : (
                    <p className="muted">There is no new commission up to this date.</p>
                  ))}
              </Card>
            )
          )}
          {d!.balances.length > 0 && (
            <Card title="Who is owed">
              <div className="table-wrap stack" tabIndex={0} role="region" aria-label="Who is owed">
                <table className="table">
                  <caption className="visually-hidden">Who is owed</caption>
                  <thead>
                    <tr>
                      <th>Name</th>
                      <th className="num-col">Earned</th>
                      <th className="num-col">Paid</th>
                      <th className="num-col">To pay</th>
                      <th>
                        <span className="visually-hidden">Actions</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {d!.balances.map((b) => (
                      <tr key={b.userId ?? b.agentId}>
                        <td>{b.name}</td>
                        <td className="num-col">
                          <Money kobo={b.earned} />
                        </td>
                        <td className="num-col">
                          <Money kobo={b.paid} />
                        </td>
                        <td className="num-col">
                          <Money kobo={b.due} />
                        </td>
                        <td>
                          {mayCreate && BigInt(b.due) > 0n && (
                            <Button
                              small
                              variant="secondary"
                              aria-label={`Pay ${b.name}`}
                              onClick={() => {
                                setWht('');
                                setPaying(b);
                              }}
                            >
                              Pay
                            </Button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <p className="muted small">
                Commission to staff is taxed with their salary, so include it when you run payroll.
              </p>
            </Card>
          )}
          <Card title="Rates">
            {d!.rates.length === 0 ? (
              <EmptyState icon="percent" title="No commission rates yet">
                Add a rate, then choose the sales person on each invoice or sale.
              </EmptyState>
            ) : (
              <ul className="stack" style={{ listStyle: 'none', padding: 0 }}>
                {d!.rates.map((r) => {
                  const brought = d!.agentCustomers.filter((c) => c.agentId === r.agentId);
                  return (
                    <li key={r.id}>
                      <strong>{r.name}</strong>: {pct(r.rateBp)},{' '}
                      {COMMISSION_BASES[r.basis].toLowerCase()}
                      <span className="muted small" style={{ display: 'block' }}>
                        From {showDate(r.startsOn)}
                        {r.endsOn ? ` to ${showDate(r.endsOn)}` : ''}
                        {r.agentId &&
                          `. ${brought.length ? `Customers: ${brought.map((c) => c.customer).join(', ')}` : 'No customers chosen yet'}`}
                      </span>
                      {mayApprove && !r.endsOn && (
                        <span className="actions">
                          {r.agentId && (
                            <Button
                              small
                              variant="secondary"
                              aria-label={`Customers of ${r.name}`}
                              onClick={() => setAgent({ id: r.agentId!, name: r.name })}
                            >
                              Customers
                            </Button>
                          )}
                          <Button
                            small
                            variant="ghost"
                            loading={s.pending}
                            aria-label={`End today, ${r.name}`}
                            onClick={() =>
                              send(
                                `rates/${r.id}/end`,
                                { endsOn: lagosToday() },
                                'The rate ends today',
                              )
                            }
                          >
                            End today
                          </Button>
                        </span>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </Card>
          {d!.runs.some((r) => r.status !== 'requested') && (
            <Card title="Recorded before">
              <ul className="stack" style={{ listStyle: 'none', padding: 0 }}>
                {d!.runs
                  .filter((r) => r.status !== 'requested')
                  .map((r, i) => (
                    <li key={r.id}>
                      <strong>{r.number}</strong> <Money kobo={r.total} />{' '}
                      <Badge tone={STATE[r.status].tone}>{STATE[r.status].label}</Badge>
                      <span className="muted small" style={{ display: 'block' }}>
                        Up to {showDate(r.upTo)}
                        {r.note ? `. ${r.note}` : ''}
                      </span>
                      {mayApprove && r.status === 'posted' && i === 0 && (
                        <Button
                          small
                          variant="ghost"
                          aria-label={`Reverse ${r.number}`}
                          onClick={() =>
                            question({
                              path: `runs/${r.id}/reverse`,
                              title: `Reverse ${r.number}`,
                              text: 'The commission leaves the books and can be worked out again.',
                            })
                          }
                        >
                          Reverse
                        </Button>
                      )}
                    </li>
                  ))}
              </ul>
            </Card>
          )}
          {d!.payments.length > 0 && (
            <Card title="Payments">
              <ul className="stack" style={{ listStyle: 'none', padding: 0 }}>
                {d!.payments.map((p) => (
                  <li key={p.id}>
                    <strong>{p.name}</strong> <Money kobo={p.amount} />{' '}
                    {p.status === 'reversed' && <Badge tone="neutral">Reversed</Badge>}
                    <span className="muted small" style={{ display: 'block' }}>
                      {p.number}, {showDate(p.date)}
                      {p.wht !== '0' ? `, less ${formatNaira(p.wht)} withholding tax` : ''}
                    </span>
                    {mayApprove && p.status === 'posted' && (
                      <Button
                        small
                        variant="ghost"
                        aria-label={`Reverse ${p.number}`}
                        onClick={() =>
                          question({
                            path: `payments/${p.id}/reverse`,
                            title: `Reverse ${p.number}`,
                            text: `${p.name} is owed this again.`,
                          })
                        }
                      >
                        Reverse
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            </Card>
          )}
        </>
      )}
      {adding && <RateModal onClose={() => setAdding(false)} />}
      {agent && d && (
        <AgentCustomers
          agent={agent}
          chosen={d.agentCustomers.filter((c) => c.agentId === agent.id).map((c) => c.customerId)}
          onClose={() => setAgent(null)}
        />
      )}
      {paying && (
        <MoneyOutModal
          title={`Pay ${paying.name}`}
          max={paying.due}
          onClose={() => setPaying(null)}
          onSave={async (m) => {
            const tax = wht.trim() ? parseNairaToKobo(wht) : 0n;
            await api(`${PATH}/payments`, {
              method: 'POST',
              body: {
                ...(paying.userId ? { userId: paying.userId } : { agentId: paying.agentId }),
                ...m,
                ...(tax ? { wht: tax.toString() } : {}),
              },
            });
            await qc.invalidateQueries();
            toast(`${paying.name} has been paid`, 'success');
            setPaying(null);
          }}
        >
          {paying.agentId && (
            <TextField
              label="Withholding tax kept back (₦)"
              inputMode="decimal"
              value={wht}
              onChange={(e) => setWht(e.target.value)}
              error={wht.trim() && parseNairaToKobo(wht) === null ? 'Enter an amount.' : undefined}
              hint="Optional. It comes out of the amount above, and you pay it to the tax office."
            />
          )}
        </MoneyOutModal>
      )}
      <ReasonModal
        open={ask !== null}
        title={ask?.title ?? ''}
        text={ask?.text ?? ''}
        minLength={3}
        reason={reason}
        onReason={setReason}
        onClose={() => setAsk(null)}
        pending={s.pending}
        onConfirm={() =>
          send(
            ask!.path,
            ask!.reject ? { decision: 'rejected', note: reason.trim() } : { reason: reason.trim() },
            ask!.reject ? 'Turned down' : 'Reversed',
          )
        }
      />
    </>
  );
}
