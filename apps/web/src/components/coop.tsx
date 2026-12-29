'use client';
import {
  COOP_PAYMENTS,
  COOP_POTS,
  type CoopPaymentKind,
  type CoopPot,
  type SURPLUS_BASES,
} from '@barakah/contracts';
import {
  Badge,
  Button,
  formatNaira,
  Modal,
  parseNairaToKobo,
  SelectField,
  TextField,
  useToast,
} from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useState } from 'react';
import { BankSelect } from '@/components/bank-select';
import { api } from '@/lib/api';
import { lagosToday, showDate } from '@/lib/invoice-form';
import { useSubmit } from '@/lib/use-submit';

export const COOP = '/accounting/cooperative';
export type Pots = Record<CoopPot, string>;
export const POT_ICON: Record<CoopPot, string> = {
  shares: 'pie-chart',
  contributions: 'users',
  savings: 'wallet',
  welfare: 'heart',
  ajo: 'refresh-cw',
  surplus: 'coins',
};
export interface CoopMember {
  id: string;
  number: string;
  contactId: string;
  name: string;
  phone: string | null;
  joinedOn: string;
  leftOn: string | null;
  balances: Pots;
}
export interface CoopPayment {
  id: string;
  number: string;
  memberId: string;
  member: string;
  kind: CoopPaymentKind;
  label: string;
  out: boolean;
  date: string;
  amount: string;
  group: string | null;
  round: number | null;
  reference: string | null;
  note: string | null;
  status: 'posted' | 'reversed';
  reversalReason: string | null;
  entryId: string | null;
}
export interface CoopGroup {
  id: string;
  name: string;
  amount: string;
  every: 'week' | 'fortnight' | 'month';
  startsOn: string;
  pot: string;
  rounds: Array<{
    round: number;
    memberId: string;
    member: string;
    due: string;
    collected: string;
    paidOut: string;
    unpaid: Array<{ memberId: string; member: string; amount: string }>;
  }>;
  arrears: Array<{ memberId: string; member: string; amount: string }>;
}
export interface CoopOrder {
  id: string;
  number: string;
  title: string;
  unitPrice: string;
  closesOn: string;
  status: 'open' | 'invoiced' | 'cancelled';
  quantity: string;
  value: string;
  lines: Array<{
    memberId: string;
    member: string;
    quantity: string;
    invoiceId: string | null;
    invoice: string | null;
  }>;
}
export interface CoopData {
  settings: { sharesRefundable: boolean; sharePrice: string } | null;
  members: CoopMember[];
  totals: Pots;
  surplusAvailable: string;
  groups: CoopGroup[];
  distributions: Array<{
    id: string;
    number: string;
    asOf: string;
    basis: keyof typeof SURPLUS_BASES;
    total: string;
    status: 'requested' | 'posted' | 'rejected' | 'reversed';
    requestedBy: string | null;
    note: string | null;
    lines: Array<{ memberId: string; member: string; amount: string }>;
  }>;
  orders: CoopOrder[];
  recent: CoopPayment[];
}

export const koboOf = (text: string) => {
  const k = parseNairaToKobo(text);
  return k !== null && k > 0n ? k : null;
};
export const AMOUNT = 'Enter an amount, for example 5,000.';

export function useCoopSend(onDone?: () => void) {
  const s = useSubmit();
  const toast = useToast();
  const qc = useQueryClient();
  return {
    pending: s.pending,
    send: (path: string, body: object, done: string, method: 'POST' | 'PUT' = 'POST') =>
      void s.run(async () => {
        await api(`${COOP}/${path}`, { method, body });
        await qc.invalidateQueries();
        toast(done, 'success');
        onDone?.();
      }),
  };
}

export function FormButtons({
  label,
  pending,
  onClose,
}: {
  label: string;
  pending: boolean;
  onClose: () => void;
}) {
  return (
    <div className="actions" style={{ justifyContent: 'flex-end' }}>
      <Button type="button" variant="ghost" onClick={onClose}>
        Cancel
      </Button>
      <Button type="submit" loading={pending}>
        {label}
      </Button>
    </div>
  );
}

export interface PaymentStart {
  memberId?: string;
  kind?: CoopPaymentKind;
  amount?: string;
  ajo?: { groupId: string; round: number; name: string };
}
/** Money from or to a member. An Ajo payment starts from its round, so its member and kind are already known. */
export function PaymentModal({
  members,
  start,
  onClose,
}: {
  members: CoopMember[];
  start: PaymentStart;
  onClose: () => void;
}) {
  const { send, pending } = useCoopSend(onClose);
  const [memberId, setMemberId] = useState(start.memberId ?? '');
  const [kind, setKind] = useState<CoopPaymentKind>(start.kind ?? 'savings');
  const [amount, setAmount] = useState(
    start.amount ? formatNaira(start.amount, { symbol: false }) : '',
  );
  const [date, setDate] = useState(lagosToday());
  const [method, setMethod] = useState('cash');
  const [bankId, setBankId] = useState('');
  const [reference, setReference] = useState('');
  const [inBooks, setInBooks] = useState(false);
  const [tried, setTried] = useState(false);
  const member = members.find((m) => m.id === memberId);
  const rule = COOP_PAYMENTS[kind];
  const kobo = koboOf(amount);
  const held = rule.pot && rule.out && kind !== 'ajo_payout' && kind !== 'welfare_benefit';
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setTried(true);
    if (!memberId || !kobo || !date) return;
    send(
      'payments',
      {
        memberId,
        kind,
        date,
        amount: kobo.toString(),
        method,
        ...(method !== 'cash' && bankId && !inBooks ? { bankAccountId: bankId } : {}),
        ...(reference.trim() ? { reference: reference.trim() } : {}),
        ...(start.ajo ? { groupId: start.ajo.groupId, round: start.ajo.round } : {}),
        ...(inBooks ? { alreadyInBooks: true } : {}),
      },
      `${rule.label} recorded`,
    );
  };
  return (
    <Modal
      open
      onClose={onClose}
      title={start.ajo ? `${start.ajo.name}, round ${start.ajo.round}` : 'Member payment'}
    >
      <form className="stack" onSubmit={submit} noValidate>
        {start.ajo ? (
          <p>
            {rule.label}: <strong>{member?.name}</strong>
          </p>
        ) : (
          <>
            <SelectField
              label="Member"
              value={memberId}
              onChange={(e) => setMemberId(e.target.value)}
              error={tried && !memberId ? 'Choose a member.' : undefined}
              required
            >
              <option value="">Choose…</option>
              {members
                .filter((m) => !m.leftOn)
                .map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name} ({m.number})
                  </option>
                ))}
            </SelectField>
            <SelectField
              label="What is it for?"
              value={kind}
              onChange={(e) => {
                setKind(e.target.value as CoopPaymentKind);
                setInBooks(false);
              }}
              hint={
                held && member
                  ? `${formatNaira(member.balances[rule.pot as CoopPot])} is held for ${member.name}.`
                  : undefined
              }
            >
              {[false, true].map((out) => (
                <optgroup
                  key={String(out)}
                  label={out ? 'Paid to the member' : 'Paid by the member'}
                >
                  {(Object.keys(COOP_PAYMENTS) as CoopPaymentKind[])
                    .filter((k) => COOP_PAYMENTS[k].out === out && !k.startsWith('ajo'))
                    .map((k) => (
                      <option key={k} value={k}>
                        {COOP_PAYMENTS[k].label}
                      </option>
                    ))}
                </optgroup>
              ))}
            </SelectField>
          </>
        )}
        <TextField
          label="Amount (₦)"
          inputMode="decimal"
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
          error={tried && !kobo ? AMOUNT : undefined}
          required
        />
        {!inBooks && (
          <BankSelect
            label={rule.out ? 'Paid from' : 'Paid into'}
            method={method}
            value={bankId}
            onChange={setBankId}
            onMethod={setMethod}
          />
        )}
        <TextField
          label="Date"
          type="date"
          max={lagosToday()}
          value={date}
          onChange={(e) => setDate(e.target.value)}
          required
        />
        <TextField
          label="Reference"
          value={reference}
          maxLength={120}
          onChange={(e) => setReference(e.target.value)}
        />
        {!rule.out && !start.ajo && (
          <label className="check">
            <input
              type="checkbox"
              checked={inBooks}
              onChange={(e) => setInBooks(e.target.checked)}
            />{' '}
            My books already have this money. Add it to the member only.
          </label>
        )}
        <FormButtons label="Record payment" pending={pending} onClose={onClose} />
      </form>
    </Modal>
  );
}

export function PaymentList({
  rows,
  showMember,
  onReverse,
}: {
  rows: CoopPayment[];
  showMember: boolean;
  onReverse?: (p: CoopPayment) => void;
}) {
  return (
    <div className="table-wrap stack" tabIndex={0} role="region" aria-label="Payments">
      <table className="table">
        <caption className="visually-hidden">Payments</caption>
        <thead>
          <tr>
            <th>Date</th>
            {showMember && <th>Member</th>}
            <th>What</th>
            <th className="num-col">Paid in</th>
            <th className="num-col">Paid out</th>
            <th>
              <span className="visually-hidden">Action</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((p) => (
            <tr key={p.id}>
              <td>{showDate(p.date)}</td>
              {showMember && <td>{p.member}</td>}
              <td>
                <div>
                  {p.label} <span className="muted small">{p.number}</span>
                  {p.group && (
                    <div className="muted small">
                      {p.group}, round {p.round}
                    </div>
                  )}
                  {!p.entryId && <div className="muted small">Already in the books</div>}
                  {p.reversalReason && <div className="muted small">{p.reversalReason}</div>}
                </div>
              </td>
              <td className="num-col">{p.out ? '' : formatNaira(p.amount)}</td>
              <td className="num-col">{p.out ? formatNaira(p.amount) : ''}</td>
              <td>
                {p.status === 'reversed' ? (
                  <Badge tone="neutral">Reversed</Badge>
                ) : (
                  onReverse && (
                    <Button
                      small
                      variant="ghost"
                      aria-label={`Reverse ${p.number}`}
                      onClick={() => onReverse(p)}
                    >
                      Reverse
                    </Button>
                  )
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
export const potName = (p: CoopPot) => COOP_POTS[p];
