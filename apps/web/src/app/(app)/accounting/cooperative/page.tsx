'use client';
import { AJO_EVERY, COOP_POTS, type CoopPot, SURPLUS_BASES } from '@barakah/contracts';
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
  SelectField,
  Skeleton,
  Stat,
  TextField,
} from '@barakah/ui';
import Link from 'next/link';
import { type FormEvent, useState } from 'react';
import {
  AMOUNT,
  COOP,
  type CoopData,
  type CoopMember,
  type CoopOrder,
  FormButtons,
  koboOf,
  PaymentList,
  PaymentModal,
  POT_ICON,
  type PaymentStart,
  useCoopSend,
} from '@/components/coop';
import { ReasonModal } from '@/components/credit-refund';
import { lagosToday, showDate } from '@/lib/invoice-form';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';
import type { Contact } from '@/lib/types';

const SECTIONS = {
  members: 'Members',
  ajo: 'Ajo/Esusu',
  surplus: 'Surplus',
  orders: 'Group buying',
  payments: 'Payments',
} as const;
type Close = { onClose: () => void };

function MemberModal({ onClose }: Close) {
  const { send, pending } = useCoopSend(onClose);
  const contacts = useApi<{ contacts: Contact[] }>('/accounting/contacts', {
    kind: 'customer',
    active: 'true',
    limit: 200,
  });
  const [contactId, setContactId] = useState('');
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [number, setNumber] = useState('');
  const [joinedOn, setJoinedOn] = useState(lagosToday());
  const [tried, setTried] = useState(false);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setTried(true);
    if (!contactId && name.trim().length < 2) return;
    send(
      'members',
      {
        ...(contactId
          ? { contactId }
          : { person: { name: name.trim(), ...(phone.trim() ? { phone: phone.trim() } : {}) } }),
        ...(number.trim() ? { number: number.trim() } : {}),
        joinedOn,
      },
      'Member registered',
    );
  };
  return (
    <Modal open onClose={onClose} title="Register a member">
      <form className="stack" onSubmit={submit} noValidate>
        <SelectField label="Who" value={contactId} onChange={(e) => setContactId(e.target.value)}>
          <option value="">Someone new</option>
          {(contacts.data?.contacts ?? []).map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </SelectField>
        {!contactId && (
          <>
            <TextField
              label="Full name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              error={tried && name.trim().length < 2 ? 'Enter their name.' : undefined}
              required
            />
            <TextField
              label="Phone"
              type="tel"
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
            />
          </>
        )}
        <TextField
          label="Member number"
          value={number}
          maxLength={30}
          onChange={(e) => setNumber(e.target.value)}
          hint="Leave blank and the next number is given."
        />
        <TextField
          label="Joined on"
          type="date"
          max={lagosToday()}
          value={joinedOn}
          onChange={(e) => setJoinedOn(e.target.value)}
          required
        />
        <FormButtons label="Register" pending={pending} onClose={onClose} />
      </form>
    </Modal>
  );
}

function SharesModal({ now, onClose }: Close & { now: CoopData['settings'] }) {
  const { send, pending } = useCoopSend(onClose);
  const [price, setPrice] = useState(now ? formatNaira(now.sharePrice, { symbol: false }) : '');
  const [refundable, setRefundable] = useState(now ? String(now.sharesRefundable) : '');
  const [tried, setTried] = useState(false);
  const kobo = koboOf(price);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setTried(true);
    if (!kobo || !refundable) return;
    send(
      'settings',
      { sharePrice: kobo.toString(), sharesRefundable: refundable === 'true' },
      'Share rules saved',
      'PUT',
    );
  };
  return (
    <Modal open onClose={onClose} title="Share rules">
      <form className="stack" onSubmit={submit} noValidate>
        <TextField
          label="Price of one share (₦)"
          inputMode="decimal"
          value={price}
          onChange={(e) => setPrice(e.target.value)}
          error={tried && !kobo ? AMOUNT : undefined}
          required
        />
        <SelectField
          label="Can a member ask for the money back?"
          value={refundable}
          onChange={(e) => setRefundable(e.target.value)}
          hint="Check your bye-laws. This cannot change once shares are recorded."
          error={tried && !refundable ? 'Choose one.' : undefined}
          required
        >
          <option value="">Choose…</option>
          <option value="true">Yes, so shares are money owed to members</option>
          <option value="false">No, so shares are part ownership</option>
        </SelectField>
        <FormButtons label="Save" pending={pending} onClose={onClose} />
      </form>
    </Modal>
  );
}

function GroupModal({ members, onClose }: Close & { members: CoopMember[] }) {
  const { send, pending } = useCoopSend(onClose);
  const [name, setName] = useState('');
  const [amount, setAmount] = useState('');
  const [every, setEvery] = useState<keyof typeof AJO_EVERY>('month');
  const [startsOn, setStartsOn] = useState(lagosToday());
  const [order, setOrder] = useState<string[]>([]);
  const [tried, setTried] = useState(false);
  const kobo = koboOf(amount);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setTried(true);
    if (name.trim().length < 2 || !kobo || order.length < 2) return;
    send(
      'groups',
      { name: name.trim(), amount: kobo.toString(), every, startsOn, memberIds: order },
      'Ajo started',
    );
  };
  return (
    <Modal open onClose={onClose} title="Start an Ajo">
      <form className="stack" onSubmit={submit} noValidate>
        <TextField
          label="Name"
          value={name}
          maxLength={80}
          onChange={(e) => setName(e.target.value)}
          error={tried && name.trim().length < 2 ? 'Enter a name.' : undefined}
          required
        />
        <TextField
          label="Each member pays (₦)"
          inputMode="decimal"
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
          error={tried && !kobo ? AMOUNT : undefined}
          required
        />
        <SelectField
          label="Every"
          value={every}
          onChange={(e) => setEvery(e.target.value as keyof typeof AJO_EVERY)}
        >
          {Object.entries(AJO_EVERY).map(([k, l]) => (
            <option key={k} value={k}>
              {l}
            </option>
          ))}
        </SelectField>
        <TextField
          label="First round"
          type="date"
          value={startsOn}
          onChange={(e) => setStartsOn(e.target.value)}
          required
        />
        <fieldset className="field">
          <legend>Members, in the order they collect</legend>
          <p className="muted small">Tick them in that order.</p>
          <div style={{ maxBlockSize: 260, overflowY: 'auto' }}>
            {members
              .filter((m) => !m.leftOn)
              .map((m) => (
                <label key={m.id} className="check">
                  <input
                    type="checkbox"
                    checked={order.includes(m.id)}
                    onChange={() =>
                      setOrder((o) =>
                        o.includes(m.id) ? o.filter((x) => x !== m.id) : [...o, m.id],
                      )
                    }
                  />{' '}
                  {m.name}
                  {order.includes(m.id) ? ` (round ${order.indexOf(m.id) + 1})` : ''}
                </label>
              ))}
          </div>
          {tried && order.length < 2 && (
            <small role="alert" style={{ color: 'var(--danger-text)' }}>
              Choose two members or more.
            </small>
          )}
        </fieldset>
        <FormButtons label="Start" pending={pending} onClose={onClose} />
      </form>
    </Modal>
  );
}

function SurplusModal({ available, onClose }: Close & { available: string }) {
  const { send, pending } = useCoopSend(onClose);
  const [total, setTotal] = useState('');
  const [basis, setBasis] = useState<keyof typeof SURPLUS_BASES>('shares');
  const [asOf, setAsOf] = useState(lagosToday());
  const [tried, setTried] = useState(false);
  const kobo = koboOf(total);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setTried(true);
    if (!kobo) return;
    send('distributions', { asOf, basis, total: kobo.toString() }, 'Sent for approval');
  };
  return (
    <Modal open onClose={onClose} title="Share surplus">
      <form className="stack" onSubmit={submit} noValidate>
        <TextField
          label="Amount to share (₦)"
          inputMode="decimal"
          value={total}
          onChange={(e) => setTotal(e.target.value)}
          hint={`${formatNaira(available)} is available from the years you have closed.`}
          error={tried && !kobo ? AMOUNT : undefined}
          required
        />
        <SelectField
          label="How it is shared"
          value={basis}
          onChange={(e) => setBasis(e.target.value as keyof typeof SURPLUS_BASES)}
          hint="Savings are not a way to share: a return on savings would be interest."
        >
          {Object.entries(SURPLUS_BASES).map(([k, l]) => (
            <option key={k} value={k}>
              {l}
            </option>
          ))}
        </SelectField>
        <TextField
          label="On"
          type="date"
          max={lagosToday()}
          value={asOf}
          onChange={(e) => setAsOf(e.target.value)}
          required
        />
        <FormButtons label="Send for approval" pending={pending} onClose={onClose} />
      </form>
    </Modal>
  );
}

function OrderModal({ onClose }: Close) {
  const { send, pending } = useCoopSend(onClose);
  const [title, setTitle] = useState('');
  const [price, setPrice] = useState('');
  const [closesOn, setClosesOn] = useState(lagosToday());
  const [tried, setTried] = useState(false);
  const kobo = koboOf(price);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setTried(true);
    if (title.trim().length < 2 || !kobo) return;
    send('orders', { title: title.trim(), unitPrice: kobo.toString(), closesOn }, 'Order opened');
  };
  return (
    <Modal open onClose={onClose} title="Open a group order">
      <form className="stack" onSubmit={submit} noValidate>
        <TextField
          label="What are you buying?"
          value={title}
          maxLength={120}
          onChange={(e) => setTitle(e.target.value)}
          error={tried && title.trim().length < 2 ? 'Say what it is.' : undefined}
          required
        />
        <TextField
          label="Price of one to members (₦)"
          inputMode="decimal"
          value={price}
          onChange={(e) => setPrice(e.target.value)}
          error={tried && !kobo ? AMOUNT : undefined}
          required
        />
        <TextField
          label="Orders close on"
          type="date"
          value={closesOn}
          onChange={(e) => setClosesOn(e.target.value)}
          required
        />
        <FormButtons label="Open order" pending={pending} onClose={onClose} />
      </form>
    </Modal>
  );
}

function OrderLinesModal({
  order,
  members,
  onClose,
}: Close & { order: CoopOrder; members: CoopMember[] }) {
  const { send, pending } = useCoopSend(onClose);
  const [qty, setQty] = useState<Record<string, string>>(
    Object.fromEntries(order.lines.map((l) => [l.memberId, l.quantity])),
  );
  const [tried, setTried] = useState(false);
  const given = Object.entries(qty).filter(([, v]) => v.trim() !== '' && v.trim() !== '0');
  const bad = given.some(([, v]) => !/^\d{1,9}(\.\d{1,3})?$/.test(v.trim()));
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setTried(true);
    if (bad) return;
    send(
      `orders/${order.id}/lines`,
      { lines: given.map(([memberId, v]) => ({ memberId, quantity: v.trim() })) },
      'Order saved',
      'PUT',
    );
  };
  return (
    <Modal open onClose={onClose} title={`What each member wants: ${order.title}`}>
      <form className="stack" onSubmit={submit} noValidate>
        {members
          .filter((m) => !m.leftOn)
          .map((m) => (
            <TextField
              key={m.id}
              label={m.name}
              inputMode="decimal"
              value={qty[m.id] ?? ''}
              onChange={(e) => setQty({ ...qty, [m.id]: e.target.value })}
            />
          ))}
        {tried && bad && <Alert tone="danger">Enter quantities such as 2 or 1.5.</Alert>}
        <FormButtons label="Save" pending={pending} onClose={onClose} />
      </form>
    </Modal>
  );
}

export default function CooperativePage() {
  const { can } = useSession();
  const allowed = can('accounting:payment:read');
  const mayCreate = can('accounting:payment:create');
  const mayApprove = can('accounting:payment:approve');
  const mayInvoice = can('accounting:invoice:create');
  const q = useApi<CoopData>(COOP, undefined, { enabled: allowed });
  const [section, setSection] = useState<keyof typeof SECTIONS>('members');
  const [modal, setModal] = useState<'member' | 'shares' | 'group' | 'surplus' | 'order' | null>(
    null,
  );
  const [paying, setPaying] = useState<PaymentStart | null>(null);
  const [lines, setLines] = useState<CoopOrder | null>(null);
  const [ask, setAsk] = useState<{
    path: string;
    title: string;
    text: string;
    reject?: boolean;
  } | null>(null);
  const [reason, setReason] = useState('');
  const act = useCoopSend(() => setAsk(null));
  if (!allowed) return <Alert tone="warning">You do not have permission to see payments.</Alert>;
  if (q.isPending) return <Skeleton lines={5} />;
  if (q.isError) return <Alert tone="danger">{q.error.message}</Alert>;
  const d = q.data;
  const close = () => setModal(null);
  const question = (a: NonNullable<typeof ask>) => {
    setReason('');
    setAsk(a);
  };
  const active = d.members.filter((m) => !m.leftOn);
  return (
    <>
      <PageHead
        title="Cooperative"
        sub="Your members, and the money you hold for them."
        actions={
          mayCreate ? (
            <>
              {active.length > 0 && (
                <Button variant="secondary" onClick={() => setPaying({})}>
                  Record a payment
                </Button>
              )}
              <Button onClick={() => setModal('member')}>Register a member</Button>
            </>
          ) : undefined
        }
      />
      {d.members.length > 0 && (
        <div className="stats">
          {(Object.keys(COOP_POTS) as CoopPot[])
            .filter((p) => p !== 'surplus' || d.totals.surplus !== '0')
            .map((p) => (
              <Stat
                key={p}
                icon={POT_ICON[p]}
                label={COOP_POTS[p]}
                value={<Money kobo={d.totals[p]} />}
              />
            ))}
        </div>
      )}
      <nav className="tabs" aria-label="Cooperative sections">
        {(Object.keys(SECTIONS) as Array<keyof typeof SECTIONS>).map((s) => (
          <button
            key={s}
            type="button"
            className="tab"
            aria-current={section === s ? 'page' : undefined}
            onClick={() => setSection(s)}
          >
            {SECTIONS[s]}
          </button>
        ))}
      </nav>

      {section === 'members' && (
        <>
          {d.members.length === 0 ? (
            <EmptyState title="No members yet">
              Register your members to record their shares, savings and Ajo.
            </EmptyState>
          ) : (
            <div className="table-wrap stack" tabIndex={0} role="region" aria-label="Members">
              <table className="table">
                <caption className="visually-hidden">Members</caption>
                <thead>
                  <tr>
                    <th>Member</th>
                    <th className="num-col">Shares</th>
                    <th className="num-col">Contributions</th>
                    <th className="num-col">Savings</th>
                    <th>Joined</th>
                  </tr>
                </thead>
                <tbody>
                  {d.members.map((m) => (
                    <tr key={m.id}>
                      <td>
                        <div>
                          <Link className="link" href={`${COOP}/${m.id}`}>
                            {m.name}
                          </Link>{' '}
                          {m.leftOn && <Badge tone="neutral">Left</Badge>}
                          <div className="muted small">{m.number}</div>
                        </div>
                      </td>
                      <td className="num-col">
                        <Money kobo={m.balances.shares} />
                      </td>
                      <td className="num-col">
                        <Money kobo={m.balances.contributions} />
                      </td>
                      <td className="num-col">
                        <Money kobo={m.balances.savings} />
                      </td>
                      <td>{showDate(m.joinedOn)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <Card title="Share rules">
            <p>
              {d.settings
                ? `One share costs ${formatNaira(d.settings.sharePrice)}. Shares are ${
                    d.settings.sharesRefundable
                      ? 'given back on request, so they are money you owe.'
                      : 'part ownership, so they are not money you owe.'
                  }`
                : 'Set these before you record shares.'}
            </p>
            {mayApprove && (
              <Button small variant="secondary" onClick={() => setModal('shares')}>
                {d.settings ? 'Change share rules' : 'Set share rules'}
              </Button>
            )}
          </Card>
        </>
      )}

      {section === 'ajo' && (
        <>
          {mayCreate && active.length > 1 && (
            <div className="actions">
              <Button onClick={() => setModal('group')}>Start an Ajo</Button>
            </div>
          )}
          {d.groups.length === 0 && (
            <EmptyState title="No Ajo yet">
              Members pay in each round and take turns to collect. You need two members or more.
            </EmptyState>
          )}
          {d.groups.map((g) => (
            <Card key={g.id} title={g.name}>
              <p className="muted">
                {formatNaira(g.amount)} each, every {AJO_EVERY[g.every].toLowerCase()}. The one
                whose turn it is collects {formatNaira(g.pot)}.
              </p>
              {g.arrears.length > 0 && (
                <Alert tone="warning">
                  Behind: {g.arrears.map((a) => `${a.member} ${formatNaira(a.amount)}`).join(', ')}
                </Alert>
              )}
              <ul className="list">
                {g.rounds.map((r) => {
                  const left = BigInt(r.collected) - BigInt(r.paidOut);
                  const ajo = { groupId: g.id, round: r.round, name: g.name };
                  return (
                    <li key={r.round} style={{ flexWrap: 'wrap' }}>
                      <span>
                        <strong>
                          Round {r.round}: {r.member}
                        </strong>
                        <span className="muted small" style={{ display: 'block' }}>
                          {showDate(r.due)} · {formatNaira(r.collected)} paid in
                          {r.paidOut !== '0' ? ` · ${formatNaira(r.paidOut)} collected` : ''}
                        </span>
                      </span>
                      <span className="actions">
                        {mayCreate &&
                          r.unpaid.map((u) => (
                            <Button
                              key={u.memberId}
                              small
                              variant="secondary"
                              aria-label={`${u.member} pays round ${r.round}`}
                              onClick={() =>
                                setPaying({
                                  memberId: u.memberId,
                                  kind: 'ajo',
                                  amount: u.amount,
                                  ajo,
                                })
                              }
                            >
                              {u.member} pays
                            </Button>
                          ))}
                        {r.paidOut === g.pot ? (
                          <Badge tone="success">Collected</Badge>
                        ) : (
                          mayCreate &&
                          left > 0n && (
                            <Button
                              small
                              aria-label={`Pay out round ${r.round} to ${r.member}`}
                              onClick={() =>
                                setPaying({
                                  memberId: r.memberId,
                                  kind: 'ajo_payout',
                                  amount: left.toString(),
                                  ajo,
                                })
                              }
                            >
                              Pay out
                            </Button>
                          )
                        )}
                      </span>
                    </li>
                  );
                })}
              </ul>
            </Card>
          ))}
        </>
      )}

      {section === 'surplus' && (
        <>
          <Card title="Share surplus among members">
            <p>
              <strong>{formatNaira(d.surplusAvailable)}</strong>{' '}
              <span className="muted">from the years you have closed.</span>
            </p>
            {mayCreate && !d.distributions.some((x) => x.status === 'requested') && (
              <Button
                disabled={d.surplusAvailable === '0' || active.length === 0}
                onClick={() => setModal('surplus')}
              >
                Share surplus
              </Button>
            )}
          </Card>
          {d.distributions.map((x) => (
            <Card key={x.id} title={x.number}>
              <p>
                <strong>{formatNaira(x.total)}</strong>{' '}
                <span className="muted">
                  on {showDate(x.asOf)}. {SURPLUS_BASES[x.basis]}.
                </span>{' '}
                <Badge
                  tone={
                    {
                      requested: 'warning',
                      posted: 'success',
                      rejected: 'danger',
                      reversed: 'neutral',
                    }[x.status] as 'warning'
                  }
                >
                  {
                    {
                      requested: 'Waiting for approval',
                      posted: 'Recorded',
                      rejected: 'Turned down',
                      reversed: 'Reversed',
                    }[x.status]
                  }
                </Badge>
              </p>
              {x.note && <p className="muted small">{x.note}</p>}
              <ul className="list">
                {x.lines.map((l) => (
                  <li key={l.memberId}>
                    <span>{l.member}</span>
                    <Money kobo={l.amount} />
                  </li>
                ))}
              </ul>
              {mayApprove && x.status === 'requested' && (
                <div className="form-actions submit-first">
                  <Button
                    loading={act.pending}
                    onClick={() =>
                      act.send(
                        `distributions/${x.id}/decide`,
                        { decision: 'approved' },
                        `${x.number} is in the books`,
                      )
                    }
                  >
                    Approve
                  </Button>
                  <Button
                    variant="ghost"
                    onClick={() =>
                      question({
                        path: `distributions/${x.id}/decide`,
                        title: `Turn down ${x.number}`,
                        text: 'Nothing is recorded.',
                        reject: true,
                      })
                    }
                  >
                    Turn down
                  </Button>
                </div>
              )}
              {mayApprove && x.status === 'posted' && (
                <Button
                  small
                  variant="ghost"
                  onClick={() =>
                    question({
                      path: `distributions/${x.id}/reverse`,
                      title: `Reverse ${x.number}`,
                      text: 'The surplus goes back to the cooperative.',
                    })
                  }
                >
                  Reverse
                </Button>
              )}
            </Card>
          ))}
        </>
      )}

      {section === 'orders' && (
        <>
          {mayInvoice && active.length > 0 && (
            <div className="actions">
              <Button onClick={() => setModal('order')}>Open a group order</Button>
            </div>
          )}
          {d.orders.length === 0 && (
            <EmptyState title="No group orders yet">
              Collect what each member wants, then draft an invoice for each of them.
            </EmptyState>
          )}
          {d.orders.map((o) => (
            <Card key={o.id} title={`${o.title} (${o.number})`}>
              <p>
                {o.quantity} ordered, worth <strong>{formatNaira(o.value)}</strong>{' '}
                <span className="muted">
                  at {formatNaira(o.unitPrice)} each. Closes {showDate(o.closesOn)}.
                </span>{' '}
                {o.status !== 'open' && (
                  <Badge tone={o.status === 'invoiced' ? 'success' : 'neutral'}>
                    {o.status === 'invoiced' ? 'Invoiced' : 'Cancelled'}
                  </Badge>
                )}
              </p>
              <ul className="list">
                {o.lines.map((l) => (
                  <li key={l.memberId}>
                    <span>
                      {l.member}: {l.quantity}
                    </span>
                    {l.invoiceId && (
                      <Link className="link" href={`/accounting/invoices/${l.invoiceId}`}>
                        {l.invoice ?? 'Draft invoice'}
                      </Link>
                    )}
                  </li>
                ))}
              </ul>
              {mayInvoice && o.status === 'open' && (
                <div className="actions">
                  <Button small variant="secondary" onClick={() => setLines(o)}>
                    What each member wants
                  </Button>
                  {o.lines.length > 0 && (
                    <Button
                      small
                      loading={act.pending}
                      onClick={() =>
                        act.send(`orders/${o.id}/invoice`, {}, 'A draft invoice is ready for each')
                      }
                    >
                      Draft the invoices
                    </Button>
                  )}
                  <Button
                    small
                    variant="ghost"
                    onClick={() =>
                      question({
                        path: `orders/${o.id}/cancel`,
                        title: `Cancel ${o.number}`,
                        text: 'Nobody is invoiced for it.',
                      })
                    }
                  >
                    Cancel order
                  </Button>
                </div>
              )}
            </Card>
          ))}
        </>
      )}

      {section === 'payments' &&
        (d.recent.length === 0 ? (
          <EmptyState title="No payments yet">Payments from and to members show here.</EmptyState>
        ) : (
          <PaymentList
            rows={d.recent}
            showMember
            onReverse={
              mayApprove
                ? (p) =>
                    question({
                      path: `payments/${p.id}/reverse`,
                      title: `Reverse ${p.number}`,
                      text: 'It is taken out of your books and the member’s record.',
                    })
                : undefined
            }
          />
        ))}

      {modal === 'member' && <MemberModal onClose={close} />}
      {modal === 'shares' && <SharesModal now={d.settings} onClose={close} />}
      {modal === 'group' && <GroupModal members={d.members} onClose={close} />}
      {modal === 'surplus' && <SurplusModal available={d.surplusAvailable} onClose={close} />}
      {modal === 'order' && <OrderModal onClose={close} />}
      {lines && (
        <OrderLinesModal order={lines} members={d.members} onClose={() => setLines(null)} />
      )}
      {paying && (
        <PaymentModal members={d.members} start={paying} onClose={() => setPaying(null)} />
      )}
      <ReasonModal
        open={ask !== null}
        title={ask?.title ?? ''}
        text={ask?.text ?? ''}
        confirmLabel="Confirm"
        minLength={3}
        reason={reason}
        onReason={setReason}
        onClose={() => setAsk(null)}
        pending={act.pending}
        onConfirm={() =>
          act.send(
            ask!.path,
            ask!.reject ? { decision: 'rejected', note: reason.trim() } : { reason: reason.trim() },
            ask!.reject ? 'Turned down' : 'Done',
          )
        }
      />
    </>
  );
}
