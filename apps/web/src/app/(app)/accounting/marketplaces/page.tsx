'use client';
import {
  Alert,
  Badge,
  Button,
  Card,
  EmptyState,
  formatNaira,
  Icon,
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
import { type FormEvent, useMemo, useState } from 'react';
import { BankSelect } from '@/components/bank-select';
import { ComboInput } from '@/components/combo-input';
import { MoneyOutModal } from '@/components/money-out-modal';
import { VatToggle } from '@/components/vat-toggle';
import { api, ApiError } from '@/lib/api';
import {
  blankLine,
  bpToPercent,
  type FormLine,
  lagosToday,
  previewTotals,
  showDate,
} from '@/lib/invoice-form';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';
import type { Contact, Item } from '@/lib/types';
import { useSubmit } from '@/lib/use-submit';

interface Place {
  id: string;
  name: string;
  isActive: boolean;
  held: string;
}
interface Movement {
  id: string;
  marketplaceId: string;
  orderRef: string;
  kind: 'sale' | 'return';
  date: string;
  amount: string;
}
interface Order {
  id: string;
  marketplace: string;
  orderRef: string;
  date: string;
  role: 'principal' | 'agent';
  gross: string;
  returned: string;
  commission: string;
  owner: string | null;
  description: string | null;
  invoice: { id: string; number: string } | null;
}
interface Data {
  marketplaces: Place[];
  waiting: Movement[];
  orders: Order[];
  payouts: Array<{
    id: string;
    number: string;
    marketplace: string;
    date: string;
    gross: string;
    commission: string;
    delivery: string;
    net: string;
    status: 'posted' | 'reversed';
    reversalReason: string | null;
  }>;
  owners: Array<{ id: string; name: string; due: string }>;
  ownerPayments: Array<{
    id: string;
    number: string;
    owner: string;
    date: string;
    amount: string;
    status: 'posted' | 'reversed';
  }>;
}
const PATH = '/accounting/marketplaces';
const newLine = (): FormLine => ({ ...blankLine(), unitPrice: '' });

function OrderForm({ places, onClose }: { places: Place[]; onClose: () => void }) {
  const { can } = useSession();
  const toast = useToast();
  const qc = useQueryClient();
  const s = useSubmit();
  const [place, setPlace] = useState(places.length === 1 ? places[0]!.id : '');
  const [ref, setRef] = useState('');
  const [date, setDate] = useState(lagosToday());
  const [role, setRole] = useState<'principal' | 'agent'>('principal');
  const [lines, setLines] = useState<FormLine[]>([newLine()]);
  const [owner, setOwner] = useState('');
  const [what, setWhat] = useState('');
  const [gross, setGross] = useState('');
  const [commission, setCommission] = useState('');
  const [vat, setVat] = useState('');
  const [tried, setTried] = useState(false);
  // the sale this looks like, until the person says it is a different one
  const [twin, setTwin] = useState<string | null>(null);
  const items = useApi<{ items: Item[] }>(
    '/accounting/items',
    { limit: 200 },
    { enabled: can('accounting:item:read') },
  );
  const contacts = useApi<{ contacts: Contact[] }>(
    '/accounting/contacts',
    { active: 'true', limit: 200 },
    { enabled: role === 'agent' && can('accounting:contact:read') },
  );
  const byName = new Map((items.data?.items ?? []).map((i) => [i.name.trim().toLowerCase(), i]));
  const { checks, totals, allValid } = useMemo(() => previewTotals(lines), [lines]);
  const patch = (key: string, p: Partial<FormLine>) =>
    setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...p } : l)));
  const g = parseNairaToKobo(gross);
  const c = parseNairaToKobo(commission);
  const v = vat.trim() ? parseNairaToKobo(vat) : 0n;
  const ours = role === 'principal';
  const agentOk = owner && what.trim() && g && c !== null && v !== null && c + v <= g;
  const ready = place && ref.trim() && date && (ours ? allValid && totals.total > 0n : agentOk);
  const save = (notDuplicate: boolean) => {
    setTried(true);
    if (!ready) return;
    void s.run(async () => {
      try {
        await api(`${PATH}/orders`, {
          method: 'POST',
          body: {
            role,
            marketplaceId: place,
            orderRef: ref.trim(),
            date,
            ...(notDuplicate ? { notDuplicate } : {}),
            ...(ours
              ? { lines: checks.map((x) => x.payload!) }
              : {
                  ownerId: owner,
                  description: what.trim(),
                  gross: g!.toString(),
                  commission: c!.toString(),
                  ...(v ? { commissionVat: v.toString() } : {}),
                }),
          },
        });
      } catch (e) {
        if (e instanceof ApiError && e.code === 'POSSIBLE_DUPLICATE') return setTwin(e.message);
        throw e;
      }
      await qc.invalidateQueries();
      toast(`Order ${ref.trim()} recorded`, 'success');
      onClose();
    });
  };
  const need = (bad: boolean, text: string) => (tried && bad ? text : undefined);
  return (
    <Card title="Record an order">
      <form
        noValidate
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          save(false);
        }}
      >
        <div className="form-grid">
          <SelectField
            label="Marketplace"
            value={place}
            onChange={(e) => setPlace(e.target.value)}
            error={need(!place, 'Choose the marketplace.')}
            required
          >
            <option value="">Choose…</option>
            {places.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </SelectField>
          <TextField
            label="Order number"
            value={ref}
            onChange={(e) => {
              setRef(e.target.value);
              setTwin(null);
            }}
            maxLength={80}
            hint="As the marketplace shows it, so it cannot be recorded twice."
            error={need(!ref.trim(), 'Enter the order number.')}
            required
          />
          <TextField
            label="Date sold"
            type="date"
            value={date}
            onChange={(e) => setDate(e.target.value)}
            required
          />
          <SelectField
            label="Whose goods"
            value={role}
            onChange={(e) => setRole(e.target.value as 'principal' | 'agent')}
            hint={
              ours
                ? 'The whole price is your sale.'
                : 'Only your commission is income. The rest is owed to the owner.'
            }
          >
            <option value="principal">Our own</option>
            <option value="agent">Sold for someone else</option>
          </SelectField>
        </div>
        {ours ? (
          <fieldset className="field">
            <legend>What was sold</legend>
            <div className="stack">
              {lines.map((l, i) => (
                <div key={l.key} className="form-grid" role="group" aria-label={`Line ${i + 1}`}>
                  <div>
                    <ComboInput
                      ariaLabel={`Item, line ${i + 1}`}
                      placeholder="What was sold?"
                      value={l.description}
                      options={(items.data?.items ?? []).map((it) => ({
                        value: it.name,
                        sub: formatNaira(it.unitPrice),
                      }))}
                      onChange={(text) => {
                        const hit = byName.get(text.trim().toLowerCase());
                        patch(
                          l.key,
                          hit && !l.unitPrice.trim()
                            ? {
                                description: hit.name,
                                itemId: hit.id,
                                unitPrice: formatNaira(hit.unitPrice, { symbol: false }),
                                vatPercent: bpToPercent(hit.taxRateBp),
                              }
                            : { description: text, itemId: hit?.id ?? '' },
                        );
                      }}
                      ariaInvalid={(tried && !checks[i]!.ok) || undefined}
                    />
                    {tried && !checks[i]!.ok && (
                      <small role="alert" style={{ color: 'var(--danger-text)' }}>
                        {checks[i]!.problem}
                      </small>
                    )}
                  </div>
                  <input
                    className="input"
                    inputMode="decimal"
                    aria-label={`Quantity, line ${i + 1}`}
                    placeholder="Quantity"
                    value={l.quantity}
                    onChange={(e) => patch(l.key, { quantity: e.target.value })}
                  />
                  <input
                    className="input"
                    inputMode="decimal"
                    aria-label={`Price, line ${i + 1}`}
                    placeholder="Price"
                    value={l.unitPrice}
                    onChange={(e) => patch(l.key, { unitPrice: e.target.value })}
                  />
                  <div style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
                    <VatToggle
                      label={`VAT, line ${i + 1}`}
                      value={l.vatPercent}
                      onChange={(vatPercent) => patch(l.key, { vatPercent })}
                    />
                    <Button
                      type="button"
                      variant="ghost"
                      small
                      aria-label={`Remove line ${i + 1}`}
                      disabled={lines.length === 1}
                      onClick={() => setLines((ls) => ls.filter((x) => x.key !== l.key))}
                    >
                      <Icon name="trash-2" size="sm" />
                    </Button>
                  </div>
                </div>
              ))}
            </div>
            <Button
              type="button"
              variant="secondary"
              small
              onClick={() => setLines((ls) => [...ls, newLine()])}
            >
              <Icon name="plus" size="sm" /> Add an item
            </Button>
            <p>
              Total <strong>{formatNaira(totals.total)}</strong>
            </p>
          </fieldset>
        ) : (
          <div className="form-grid">
            <SelectField
              label="Owner of the goods"
              value={owner}
              onChange={(e) => setOwner(e.target.value)}
              error={need(!owner, 'Choose the owner.')}
              required
            >
              <option value="">Choose…</option>
              {(contacts.data?.contacts ?? []).map((x) => (
                <option key={x.id} value={x.id}>
                  {x.name}
                </option>
              ))}
            </SelectField>
            <TextField
              label="What was sold"
              value={what}
              onChange={(e) => setWhat(e.target.value)}
              maxLength={300}
              error={need(!what.trim(), 'Say what was sold.')}
              required
            />
            <TextField
              label="Price the buyer paid (₦)"
              inputMode="decimal"
              value={gross}
              onChange={(e) => setGross(e.target.value)}
              error={need(!g, 'Enter an amount, for example 10,000.')}
              required
            />
            <TextField
              label="Your commission (₦)"
              inputMode="decimal"
              value={commission}
              onChange={(e) => setCommission(e.target.value)}
              error={need(
                c === null || (g !== null && c + (v ?? 0n) > g),
                'Enter an amount not above the price.',
              )}
              required
            />
            <TextField
              label="VAT on your commission (₦)"
              inputMode="decimal"
              value={vat}
              onChange={(e) => setVat(e.target.value)}
              hint="Optional."
              error={need(v === null, 'Enter an amount.')}
            />
          </div>
        )}
        {twin && (
          <Alert tone="warning">
            {twin}{' '}
            <Button type="button" small variant="secondary" onClick={() => save(true)}>
              It is a different sale
            </Button>
          </Alert>
        )}
        <div className="form-actions submit-first">
          <Button type="submit" loading={s.pending}>
            Record order
          </Button>
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
        </div>
      </form>
    </Card>
  );
}

function PayoutCard({ place, rows }: { place: Place; rows: Movement[] }) {
  const { can } = useSession();
  const toast = useToast();
  const qc = useQueryClient();
  const s = useSubmit();
  const [left, setLeft] = useState<Set<string>>(new Set());
  const [open, setOpen] = useState(false);
  const [received, setReceived] = useState('');
  const [delivery, setDelivery] = useState('');
  const [bankId, setBankId] = useState('');
  const [date, setDate] = useState(lagosToday());
  const [reference, setReference] = useState('');
  const [tried, setTried] = useState(false);
  const chosen = rows.filter((r) => !left.has(r.id));
  const gross = chosen.reduce((t, r) => t + BigInt(r.amount), 0n);
  const net = parseNairaToKobo(received);
  const del = delivery.trim() ? parseNairaToKobo(delivery) : 0n;
  const kept = net === null ? null : gross - net;
  const netBad = net === null || net > gross;
  const delBad = del === null || (kept !== null && kept >= 0n && del > kept);
  return (
    <Card title={`${place.name} is holding`}>
      <p>
        <strong>
          <Money kobo={place.held} />
        </strong>
      </p>
      <fieldset className="field">
        <legend>Orders in the payout</legend>
        <div style={{ maxBlockSize: 260, overflowY: 'auto' }}>
          {rows.map((r) => (
            <label key={r.id} className="check">
              <input
                type="checkbox"
                checked={!left.has(r.id)}
                onChange={() =>
                  setLeft((p) => {
                    const n = new Set(p);
                    if (!n.delete(r.id)) n.add(r.id);
                    return n;
                  })
                }
              />{' '}
              {r.orderRef}, {showDate(r.date)}: {formatNaira(r.amount)}
              {r.kind === 'return' ? ' (returned)' : ''}
            </label>
          ))}
        </div>
      </fieldset>
      {can('accounting:payment:create') && (
        <Button disabled={gross <= 0n} onClick={() => setOpen(true)}>
          Record payout
        </Button>
      )}
      {gross <= 0n && chosen.length > 0 && (
        <p className="muted small">The returns come to as much as the sales.</p>
      )}
      <Modal open={open} onClose={() => setOpen(false)} title={`Payout from ${place.name}`}>
        <form
          className="stack"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            setTried(true);
            if (netBad || delBad || !date) return;
            void s.run(async () => {
              await api(`${PATH}/payouts`, {
                method: 'POST',
                body: {
                  marketplaceId: place.id,
                  movementIds: chosen.map((r) => r.id),
                  date,
                  received: net!.toString(),
                  ...(del ? { delivery: del.toString() } : {}),
                  ...(bankId ? { bankAccountId: bankId } : {}),
                  ...(reference.trim() ? { reference: reference.trim() } : {}),
                },
              });
              await qc.invalidateQueries();
              setOpen(false);
              toast('Payout recorded', 'success');
            });
          }}
        >
          <p className="small muted">
            The chosen orders come to {formatNaira(gross)}. Whatever did not reach you is what{' '}
            {place.name} kept.
          </p>
          <TextField
            label="Amount received (₦)"
            inputMode="decimal"
            value={received}
            onChange={(e) => setReceived(e.target.value)}
            error={tried && netBad ? `Enter an amount up to ${formatNaira(gross)}.` : undefined}
            required
          />
          <TextField
            label="Kept for delivery (₦)"
            inputMode="decimal"
            value={delivery}
            onChange={(e) => setDelivery(e.target.value)}
            hint={
              kept !== null && kept >= 0n && del !== null && del <= kept
                ? `Commission: ${formatNaira(kept - del)}.`
                : 'Optional. The rest is commission.'
            }
            error={tried && delBad ? 'This is more than was kept.' : undefined}
          />
          <BankSelect
            label="Paid into"
            method="bank_transfer"
            value={bankId}
            onChange={setBankId}
          />
          <TextField
            label="Date"
            type="date"
            value={date}
            onChange={(e) => setDate(e.target.value)}
            required
          />
          <TextField
            label="Reference"
            value={reference}
            onChange={(e) => setReference(e.target.value)}
            maxLength={120}
          />
          <div className="actions" style={{ justifyContent: 'flex-end' }}>
            <Button type="button" variant="ghost" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" loading={s.pending}>
              Record payout
            </Button>
          </div>
        </form>
      </Modal>
    </Card>
  );
}

function PlaceModal({ place, onClose }: { place: Place | null; onClose: () => void }) {
  const toast = useToast();
  const qc = useQueryClient();
  const s = useSubmit();
  const [name, setName] = useState(place?.name ?? '');
  const [active, setActive] = useState(place?.isActive ?? true);
  return (
    <Modal open onClose={onClose} title={place ? `Change ${place.name}` : 'Add a marketplace'}>
      <form
        className="stack"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          if (name.trim().length < 2) return;
          void s.run(async () => {
            await api(place ? `${PATH}/${place.id}` : PATH, {
              method: place ? 'PUT' : 'POST',
              body: { name: name.trim(), ...(place ? { isActive: active } : {}) },
            });
            await qc.invalidateQueries();
            toast(`${name.trim()} saved`, 'success');
            onClose();
          });
        }}
      >
        <TextField
          label="Name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          maxLength={80}
          hint="For example Jumia, Konga or Instagram."
          required
        />
        {place && (
          <label className="check">
            <input type="checkbox" checked={active} onChange={(e) => setActive(e.target.checked)} />{' '}
            You still sell here
          </label>
        )}
        <div className="actions" style={{ justifyContent: 'flex-end' }}>
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" loading={s.pending}>
            Save
          </Button>
        </div>
      </form>
    </Modal>
  );
}

interface Undo {
  path: string;
  title: string;
  text: string;
  done: string;
  order?: Order;
}
function UndoModal({ of, onClose }: { of: Undo; onClose: () => void }) {
  const toast = useToast();
  const qc = useQueryClient();
  const s = useSubmit();
  const [reason, setReason] = useState('');
  const [date, setDate] = useState(lagosToday());
  const [restock, setRestock] = useState(true);
  return (
    <Modal open onClose={onClose} title={of.title}>
      <div className="stack">
        <p className="small muted">{of.text}</p>
        {of.order && (
          <TextField
            label="Date returned"
            type="date"
            value={date}
            onChange={(e) => setDate(e.target.value)}
            required
          />
        )}
        {of.order?.role === 'principal' && (
          <label className="check">
            <input
              type="checkbox"
              checked={restock}
              onChange={(e) => setRestock(e.target.checked)}
            />{' '}
            The goods went back into stock
          </label>
        )}
        <TextField
          label="Reason"
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          maxLength={500}
          required
        />
        <div className="actions" style={{ justifyContent: 'flex-end' }}>
          <Button variant="ghost" onClick={onClose}>
            Close
          </Button>
          <Button
            variant="danger"
            loading={s.pending}
            disabled={reason.trim().length < 3 || !date}
            onClick={() =>
              void s.run(async () => {
                await api(`${PATH}/${of.path}`, {
                  method: 'POST',
                  body: {
                    reason: reason.trim(),
                    ...(of.order
                      ? { date, restock: of.order.role === 'principal' && restock }
                      : {}),
                  },
                });
                await qc.invalidateQueries();
                toast(of.done, 'success');
                onClose();
              })
            }
          >
            {of.order ? 'Record return' : 'Confirm reversal'}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

export default function MarketplacesPage() {
  const { can } = useSession();
  const toast = useToast();
  const qc = useQueryClient();
  const allowed = can('accounting:payment:read');
  const mayApprove = can('accounting:payment:approve');
  const mayPay = can('accounting:payment:create');
  const q = useApi<Data>(PATH, undefined, { enabled: allowed });
  const [adding, setAdding] = useState(false);
  const [place, setPlace] = useState<Place | 'new' | null>(null);
  const [undo, setUndo] = useState<Undo | null>(null);
  const [owner, setOwner] = useState<Data['owners'][number] | null>(null);
  if (!allowed) return <Alert tone="warning">You do not have permission to see payments.</Alert>;
  const d = q.data;
  const active = (d?.marketplaces ?? []).filter((m) => m.isActive);
  const held = (d?.marketplaces ?? []).reduce((t, m) => t + BigInt(m.held), 0n);
  const owed = (d?.owners ?? []).reduce((t, o) => t + BigInt(o.due), 0n);
  return (
    <>
      <PageHead
        title="Marketplaces"
        sub="Orders sold on sites like Jumia and Konga, and what they pay out to you."
        actions={
          d && !adding ? (
            <>
              {mayPay && (
                <Button variant="secondary" onClick={() => setPlace('new')}>
                  Add a marketplace
                </Button>
              )}
              {active.length > 0 && can('accounting:invoice:create') && (
                <Button onClick={() => setAdding(true)}>Record an order</Button>
              )}
            </>
          ) : undefined
        }
      />
      {q.isPending ? (
        <Skeleton lines={5} />
      ) : q.isError ? (
        <Alert tone="danger">{q.error.message}</Alert>
      ) : d!.marketplaces.length === 0 ? (
        <EmptyState icon="store" title="No marketplaces yet">
          Add the first place you sell, then record its orders here instead of at the till.
        </EmptyState>
      ) : (
        <>
          {adding && <OrderForm places={active} onClose={() => setAdding(false)} />}
          <div className="stats">
            <Stat
              label="Marketplaces are holding"
              icon="hourglass"
              value={<Money kobo={held.toString()} />}
            />
            {d!.owners.length > 0 && (
              <Stat
                label="Owed to owners of goods"
                icon="wallet"
                value={<Money kobo={owed.toString()} />}
              />
            )}
          </div>
          {d!.marketplaces
            .map((m) => ({ m, rows: d!.waiting.filter((w) => w.marketplaceId === m.id) }))
            .filter((x) => x.rows.length)
            .map(({ m, rows }) => (
              <PayoutCard key={m.id} place={m} rows={rows} />
            ))}
          {d!.owners.some((o) => o.due !== '0') && (
            <Card title="Owners of goods you sold for them">
              <ul className="stack" style={{ listStyle: 'none', padding: 0 }}>
                {d!.owners
                  .filter((o) => o.due !== '0')
                  .map((o) => (
                    <li key={o.id}>
                      <strong>{o.name}</strong> <Money kobo={o.due} />{' '}
                      {mayPay && BigInt(o.due) > 0n && (
                        <Button
                          small
                          variant="secondary"
                          aria-label={`Pay ${o.name}`}
                          onClick={() => setOwner(o)}
                        >
                          Pay
                        </Button>
                      )}
                    </li>
                  ))}
              </ul>
            </Card>
          )}
          <Card title="Orders">
            {d!.orders.length === 0 ? (
              <p className="muted">No orders recorded yet.</p>
            ) : (
              <div className="table-wrap stack" tabIndex={0} role="region" aria-label="Orders">
                <table className="table">
                  <caption className="visually-hidden">Orders</caption>
                  <thead>
                    <tr>
                      <th>Order</th>
                      <th>Date</th>
                      <th>What it was</th>
                      <th className="num-col">Price</th>
                      <th>
                        <span className="visually-hidden">Actions</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {d!.orders.map((o) => (
                      <tr key={o.id}>
                        <td>
                          <div>
                            <strong>{o.orderRef}</strong>{' '}
                            {o.returned !== '0' && <Badge tone="neutral">Returned</Badge>}
                            <span className="muted small" style={{ display: 'block' }}>
                              {o.marketplace}
                            </span>
                          </div>
                        </td>
                        <td>{showDate(o.date)}</td>
                        <td>
                          {o.invoice ? (
                            <Link className="link" href={`/accounting/invoices/${o.invoice.id}`}>
                              Invoice {o.invoice.number}
                            </Link>
                          ) : (
                            <div>
                              {o.description}
                              <span className="muted small" style={{ display: 'block' }}>
                                For {o.owner}. Your commission {formatNaira(o.commission)}
                              </span>
                            </div>
                          )}
                        </td>
                        <td className="num-col">
                          <Money kobo={o.gross} />
                        </td>
                        <td>
                          {mayApprove && o.returned === '0' && (
                            <Button
                              small
                              variant="ghost"
                              aria-label={`Returned, order ${o.orderRef}`}
                              onClick={() =>
                                setUndo({
                                  path: `orders/${o.id}/return`,
                                  title: `Order ${o.orderRef} was returned`,
                                  text: `${o.marketplace} gives the buyer their money back and takes it off what it pays you.`,
                                  done: 'Return recorded',
                                  order: o,
                                })
                              }
                            >
                              Returned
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
          {(d!.payouts.length > 0 || d!.ownerPayments.length > 0) && (
            <Card title="Payouts and payments">
              <ul className="stack" style={{ listStyle: 'none', padding: 0 }}>
                {d!.payouts.map((p) => (
                  <li key={p.id}>
                    <strong>{p.number}</strong> from {p.marketplace}: <Money kobo={p.net} />{' '}
                    {p.status === 'reversed' && <Badge tone="neutral">Reversed</Badge>}
                    <span className="muted small" style={{ display: 'block' }}>
                      {showDate(p.date)}. Orders {formatNaira(p.gross)}, commission{' '}
                      {formatNaira(p.commission)}, delivery {formatNaira(p.delivery)}
                    </span>
                    {mayApprove && p.status === 'posted' && (
                      <Button
                        small
                        variant="ghost"
                        aria-label={`Reverse ${p.number}`}
                        onClick={() =>
                          setUndo({
                            path: `payouts/${p.id}/reverse`,
                            title: `Reverse ${p.number}`,
                            text: 'Its orders go back to waiting for a payout.',
                            done: 'Payout reversed',
                          })
                        }
                      >
                        Reverse
                      </Button>
                    )}
                  </li>
                ))}
                {d!.ownerPayments.map((p) => (
                  <li key={p.id}>
                    <strong>{p.number}</strong> to {p.owner}: <Money kobo={p.amount} />{' '}
                    {p.status === 'reversed' && <Badge tone="neutral">Reversed</Badge>}
                    <span className="muted small" style={{ display: 'block' }}>
                      {showDate(p.date)}
                    </span>
                    {mayApprove && p.status === 'posted' && (
                      <Button
                        small
                        variant="ghost"
                        aria-label={`Reverse ${p.number}`}
                        onClick={() =>
                          setUndo({
                            path: `owner-payments/${p.id}/reverse`,
                            title: `Reverse ${p.number}`,
                            text: `${p.owner} is owed this again.`,
                            done: 'Payment reversed',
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
          {mayPay && (
            <Card title="Where you sell">
              <ul className="stack" style={{ listStyle: 'none', padding: 0 }}>
                {d!.marketplaces.map((m) => (
                  <li key={m.id}>
                    {m.name} {!m.isActive && <Badge tone="neutral">Off</Badge>}{' '}
                    <Button
                      small
                      variant="ghost"
                      aria-label={`Change ${m.name}`}
                      onClick={() => setPlace(m)}
                    >
                      Change
                    </Button>
                  </li>
                ))}
              </ul>
            </Card>
          )}
        </>
      )}
      {place && (
        <PlaceModal place={place === 'new' ? null : place} onClose={() => setPlace(null)} />
      )}
      {undo && <UndoModal of={undo} onClose={() => setUndo(null)} />}
      {owner && (
        <MoneyOutModal
          title={`Pay ${owner.name}`}
          max={owner.due}
          onClose={() => setOwner(null)}
          onSave={async (m) => {
            await api(`${PATH}/owner-payments`, {
              method: 'POST',
              body: { ownerId: owner.id, ...m },
            });
            await qc.invalidateQueries();
            toast(`${owner.name} has been paid`, 'success');
            setOwner(null);
          }}
        />
      )}
    </>
  );
}
