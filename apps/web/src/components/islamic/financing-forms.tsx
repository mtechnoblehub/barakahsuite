'use client';
import {
  FINANCING_SIDES,
  FINANCING_TYPE_KEYS,
  type FinancingSide,
  financingRule,
  PARTY_KINDS,
} from '@barakah/contracts';
import {
  Alert,
  Modal,
  MoneyField,
  parseNairaToKobo,
  SelectField,
  TextAreaField,
  TextField,
} from '@barakah/ui';
import { type FormEvent, useState } from 'react';
import { PaidFromFields } from '@/components/foundation/fund-fields';
import { Actions, formStyle, useSave } from '@/components/foundation/forms';
import { plain } from '@/components/islamic/qard-dialogs';
import { api, ApiError } from '@/lib/api';
import {
  AGREEMENT_LABEL,
  type ContractContact,
  type ContractRow,
  type ContractsData,
  PARTY_KIND_LABEL,
  type PartyRow,
  percentToBp,
  sideRule,
  SIGNING_LABEL,
  TREATMENT_LABEL,
  typeLabel,
} from '@/lib/financing';
import { today } from '@/lib/foundation';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';

const kobo = (v: string) => (parseNairaToKobo(v) ?? 0n).toString();

export function PartyModal({ party, onClose }: { party?: PartyRow; onClose: () => void }) {
  const [name, setName] = useState(party?.name ?? '');
  const [kind, setKind] = useState<string>(party?.kind ?? 'business');
  const [phone, setPhone] = useState(party?.phone ?? '');
  const [email, setEmail] = useState(party?.email ?? '');
  const [notes, setNotes] = useState(party?.notes ?? '');
  const [contact, setContact] = useState(party?.contact_id ?? '');
  const { can } = useSession();
  const contacts = useApi<{ contacts: Array<{ id: string; name: string }> }>(
    '/accounting/contacts',
    undefined,
    { enabled: can('accounting:contact:read') },
  );
  const { busy, run } = useSave();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const ok = await run(
      () =>
        api(`/islamic/financing/parties${party ? `/${party.id}` : ''}`, {
          method: party ? 'PATCH' : 'POST',
          body: {
            name,
            kind,
            contactId: contact || undefined,
            phone: phone || undefined,
            email: email || undefined,
            notes: notes || undefined,
          },
        }),
      party ? 'Changes saved' : `${name} added`,
    );
    if (ok) onClose();
  };
  return (
    <Modal open onClose={onClose} title={party ? `Edit ${party.name}` : 'New financier'}>
      <form onSubmit={submit} style={formStyle}>
        <TextField
          label="Name"
          required
          minLength={2}
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        <SelectField label="Who they are" value={kind} onChange={(e) => setKind(e.target.value)}>
          {PARTY_KINDS.map((k) => (
            <option key={k} value={k}>
              {PARTY_KIND_LABEL[k]}
            </option>
          ))}
        </SelectField>
        <div className="form-row">
          <TextField
            label="Phone (optional)"
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
          />
          <TextField
            label="Email (optional)"
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
        </div>
        {contacts.data && (
          <SelectField
            label="Also your customer or supplier (optional)"
            value={contact}
            onChange={(e) => setContact(e.target.value)}
            hint="Needed only when a debt is passed to or from them. The balances stay apart."
          >
            <option value="">No</option>
            {contacts.data.contacts.map((x) => (
              <option key={x.id} value={x.id}>
                {x.name}
              </option>
            ))}
          </SelectField>
        )}
        <TextAreaField
          label="Notes (optional)"
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
        />
        <Actions onCancel={onClose} busy={busy} label={party ? 'Save' : 'Add financier'} />
      </form>
    </Modal>
  );
}

export function ContractModal({
  parties,
  projects,
  onClose,
}: {
  parties: PartyRow[];
  projects: ContractsData['projects'];
  onClose: (id?: string) => void;
}) {
  const [type, setType] = useState<string>('mudarabah');
  const [wanted, setSide] = useState<FinancingSide>('received');
  const [party, setParty] = useState(parties[0]?.id ?? '');
  const [title, setTitle] = useState('');
  const [project, setProject] = useState('');
  const [start, setStart] = useState(today());
  const [end, setEnd] = useState('');
  const [amount, setAmount] = useState('');
  const [profit, setProfit] = useState('');
  const [share, setShare] = useState('');
  const [treatment, setTreatment] = useState<'equity' | 'liability'>('liability');
  const [lossRule, setLossRule] = useState('');
  const [terms, setTerms] = useState('');
  const [collateral, setCollateral] = useState('');
  const [problem, setProblem] = useState('');
  const { busy, run } = useSave();
  const sides = FINANCING_SIDES.filter((s) => financingRule(type, s));
  const side = sides.includes(wanted) ? wanted : sides[0]!;
  const rule = sideRule(type, side);
  const twoWays = typeof rule.carry === 'object';

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const shareBp = rule.partnership ? percentToBp(share) : 0;
    if (shareBp === null || (rule.partnership && shareBp === 0))
      return setProblem('Enter their share as a percentage, such as 30.');
    setProblem('');
    let id = '';
    const ok = await run(async () => {
      const r = await api<{ id: string }>('/islamic/financing/contracts', {
        method: 'POST',
        body: {
          type,
          side,
          partyId: party,
          title,
          projectId: project || undefined,
          startDate: start,
          endDate: end || undefined,
          amountKobo: kobo(amount),
          profitKobo: rule.priced && profit ? kobo(profit) : '0',
          shareBp,
          capitalTreatment: twoWays ? treatment : undefined,
          lossRule: lossRule || undefined,
          terms: terms || undefined,
          collateral: collateral || undefined,
        },
      });
      id = r.id;
    }, 'Contract saved as a draft');
    if (ok) onClose(id);
  };
  return (
    <Modal open onClose={() => onClose()} title="New Islamic contract">
      <form onSubmit={submit} style={formStyle}>
        <SelectField label="Contract" value={type} onChange={(e) => setType(e.target.value)}>
          {FINANCING_TYPE_KEYS.map((t) => (
            <option key={t} value={t}>
              {typeLabel(t)}
            </option>
          ))}
        </SelectField>
        <SelectField
          label="Your side of it"
          value={side}
          onChange={(e) => setSide(e.target.value as FinancingSide)}
        >
          {sides.map((s) => (
            <option key={s} value={s}>
              {sideRule(type, s).label}
            </option>
          ))}
        </SelectField>
        <SelectField label="With" required value={party} onChange={(e) => setParty(e.target.value)}>
          {parties.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </SelectField>
        <TextField
          label="What it is for"
          required
          minLength={2}
          value={title}
          onChange={(e) => setTitle(e.target.value)}
        />
        <MoneyField
          label={rule.amountLabel}
          required
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
          hint="Nothing goes into your books until it is really received or paid"
        />
        {rule.priced && (
          <MoneyField
            label="Agreed profit"
            value={profit}
            onChange={(e) => setProfit(e.target.value)}
            hint="Fixed and known from the start. It can be lowered later, never raised."
          />
        )}
        {rule.partnership && (
          <TextField
            label="Their share of profit (%)"
            required
            inputMode="decimal"
            value={share}
            error={problem || undefined}
            onChange={(e) => setShare(e.target.value)}
            hint="An ordinary loss follows the capital each side put in, not this share"
          />
        )}
        {twoWays && (
          <SelectField
            label="What their capital is"
            value={treatment}
            onChange={(e) => setTreatment(e.target.value as 'equity' | 'liability')}
            hint="It depends on the agreement. Ask your accountant and Shariah adviser."
          >
            {(['liability', 'equity'] as const).map((t) => (
              <option key={t} value={t}>
                {TREATMENT_LABEL[t]}
              </option>
            ))}
          </SelectField>
        )}
        <div className="form-row">
          <TextField
            label="Starts on"
            type="date"
            required
            value={start}
            onChange={(e) => setStart(e.target.value)}
          />
          <TextField
            label="Ends on (optional)"
            type="date"
            min={start}
            value={end}
            onChange={(e) => setEnd(e.target.value)}
          />
        </div>
        {projects.length > 0 && (
          <SelectField
            label="Project"
            value={project}
            onChange={(e) => setProject(e.target.value)}
            hint={
              rule.partnership
                ? 'Choose one if they share only in that project’s profit'
                : undefined
            }
          >
            <option value="">The whole business</option>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </SelectField>
        )}
        {rule.partnership && (
          <TextAreaField
            label="What was agreed about losses (optional)"
            value={lossRule}
            onChange={(e) => setLossRule(e.target.value)}
          />
        )}
        <TextAreaField
          label="Other terms (optional)"
          value={terms}
          onChange={(e) => setTerms(e.target.value)}
        />
        <TextField
          label="Guarantee or pledge (optional)"
          value={collateral}
          onChange={(e) => setCollateral(e.target.value)}
        />
        <Actions onCancel={() => onClose()} busy={busy} label="Save draft" />
      </form>
    </Modal>
  );
}

export function ApproveModal({ c, onClose }: { c: ContractRow; onClose: () => void }) {
  const [who, setWho] = useState('');
  const [ref, setRef] = useState('');
  const { busy, run } = useSave();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const ok = await run(
      () =>
        api(`/islamic/financing/contracts/${c.id}/approve`, {
          method: 'POST',
          body: { shariahApprovedBy: who, shariahReference: ref },
        }),
      'Contract approved',
    );
    if (ok) onClose();
  };
  return (
    <Modal open onClose={onClose} title={`Approve ${c.contract_no}`}>
      <form onSubmit={submit} style={formStyle}>
        <TextField
          label="Who gave Shariah approval"
          required
          minLength={2}
          value={who}
          onChange={(e) => setWho(e.target.value)}
        />
        <TextField
          label="Approval reference"
          required
          minLength={2}
          value={ref}
          onChange={(e) => setRef(e.target.value)}
          hint="The letter, fatwa or meeting where it is written"
        />
        <Actions onCancel={onClose} busy={busy} label="Approve" />
      </form>
    </Modal>
  );
}

export function AmendModal({ c, onClose }: { c: ContractRow; onClose: () => void }) {
  const rule = sideRule(c.type, c.side);
  const [amount, setAmount] = useState(plain(c.amount_kobo));
  const [profit, setProfit] = useState(plain(c.profit_kobo));
  const [share, setShare] = useState(String(c.share_bp / 100));
  const [end, setEnd] = useState(c.end_date ?? '');
  const [agreement, setAgreement] = useState<string>(c.agreement_status);
  const [signing, setSigning] = useState<string>(c.signing_method ?? '');
  const [ref, setRef] = useState(c.agreement_ref ?? '');
  const [reason, setReason] = useState('');
  const [problem, setProblem] = useState('');
  const { busy, run } = useSave();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const shareBp = percentToBp(share);
    if (rule.partnership && !shareBp)
      return setProblem('Enter their share as a percentage, such as 30.');
    // only what is different is sent, so the history shows real changes
    const changed = <T,>(now: T, before: T) => (now === before ? undefined : now);
    const ok = await run(
      () =>
        api(`/islamic/financing/contracts/${c.id}/amend`, {
          method: 'POST',
          body: {
            amountKobo: changed(kobo(amount), c.amount_kobo),
            profitKobo: rule.priced ? changed(kobo(profit || '0'), c.profit_kobo) : undefined,
            shareBp: rule.partnership ? changed(shareBp!, c.share_bp) : undefined,
            endDate: changed(end || null, c.end_date),
            agreementStatus: changed(agreement, c.agreement_status),
            signingMethod: signing ? changed(signing, c.signing_method ?? '') : undefined,
            agreementRef: changed(ref, c.agreement_ref ?? ''),
            reason,
          },
        }),
      'Changes saved',
    );
    if (ok) onClose();
  };
  return (
    <Modal open onClose={onClose} title={`Change ${c.contract_no}`}>
      <form onSubmit={submit} style={formStyle}>
        <MoneyField
          label={rule.amountLabel}
          required
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
        />
        {rule.priced && (
          <MoneyField
            label="Agreed profit"
            value={profit}
            onChange={(e) => setProfit(e.target.value)}
            hint={
              c.status === 'active'
                ? 'It can go down, never up. Late payment never adds to it.'
                : undefined
            }
          />
        )}
        {rule.partnership && (
          <TextField
            label="Their share of profit (%)"
            required
            inputMode="decimal"
            value={share}
            error={problem || undefined}
            onChange={(e) => setShare(e.target.value)}
          />
        )}
        <TextField
          label="Ends on (optional)"
          type="date"
          min={c.start_date}
          value={end}
          onChange={(e) => setEnd(e.target.value)}
        />
        <SelectField
          label="Agreement"
          value={agreement}
          onChange={(e) => setAgreement(e.target.value)}
        >
          {Object.entries(AGREEMENT_LABEL).map(([k, v]) => (
            <option key={k} value={k}>
              {v}
            </option>
          ))}
        </SelectField>
        {agreement === 'signed' && (
          <div className="form-row">
            <SelectField
              label="How it was signed"
              required
              value={signing}
              onChange={(e) => setSigning(e.target.value)}
            >
              <option value="">Choose</option>
              {Object.entries(SIGNING_LABEL).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </SelectField>
            <TextField
              label="Agreement reference"
              value={ref}
              onChange={(e) => setRef(e.target.value)}
            />
          </div>
        )}
        <TextAreaField
          label="Reason for the change"
          required
          minLength={3}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
        />
        <Actions onCancel={onClose} busy={busy} label="Save changes" />
      </form>
    </Modal>
  );
}

/** Asks for a reason, and a date where one is needed, before something is undone or ended. */
export function ReasonModal({
  title,
  text,
  label,
  withDate,
  path,
  done,
  onClose,
}: {
  title: string;
  text: string;
  label: string;
  withDate?: boolean;
  path: string;
  done: string;
  onClose: () => void;
}) {
  const [reason, setReason] = useState('');
  const [date, setDate] = useState(today());
  const { busy, run } = useSave();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const ok = await run(
      () => api(path, { method: 'POST', body: { reason, ...(withDate ? { date } : {}) } }),
      done,
    );
    if (ok) onClose();
  };
  return (
    <Modal open onClose={onClose} title={title}>
      <form onSubmit={submit} style={formStyle}>
        <p className="small muted">{text}</p>
        {withDate && (
          <TextField
            label="Date"
            type="date"
            required
            value={date}
            onChange={(e) => setDate(e.target.value)}
          />
        )}
        <TextAreaField
          label="Reason"
          required
          minLength={3}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
        />
        <Actions onCancel={onClose} busy={busy} label={label} />
      </form>
    </Modal>
  );
}

export interface PickAccount {
  id: string;
  code: string;
  name: string;
  type: string;
}

export function EventModal({
  c,
  accounts,
  contacts,
  onClose,
}: {
  c: ContractRow;
  accounts: PickAccount[];
  contacts: ContractContact[];
  onClose: () => void;
}) {
  const events = Object.entries(sideRule(c.type, c.side).events);
  const [kind, setKind] = useState(events[0]![0]);
  const [amount, setAmount] = useState('');
  const [value, setValue] = useState('');
  const [date, setDate] = useState(today());
  const [method, setMethod] = useState<'cash' | 'bank_transfer'>('bank_transfer');
  const [bank, setBank] = useState('');
  const [account, setAccount] = useState('');
  const [contact, setContact] = useState('');
  const [proof, setProof] = useState('');
  const [reference, setReference] = useState('');
  const [note, setNote] = useState('');
  const [repeat, setRepeat] = useState('');
  const { busy, run } = useSave();
  const rule = events.find(([k]) => k === kind)![1];
  const sold = rule.how === 'sell' || rule.how === 'pledge_sale';
  const money = rule.dr === 'MONEY' || rule.cr === 'MONEY' || rule.how === 'payment' || sold;
  // whose balance this settles, unless it is the other party's own
  const settles = (['CUSTOMER', 'SUPPLIER'] as const).find(
    (x) => (rule.dr === x || rule.cr === x) && rule.ofParty !== x,
  );
  const balance = (x: ContractContact) => (settles === 'CUSTOMER' ? x.owes_kobo : x.owed_kobo);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const ok = await run(
      () =>
        api(`/islamic/financing/contracts/${c.id}/events`, {
          method: 'POST',
          body: {
            kind,
            amountKobo: kobo(amount || '0'),
            valueKobo: sold && value ? kobo(value) : undefined,
            contactId: settles ? contact || undefined : undefined,
            date,
            method: money ? method : undefined,
            bankAccountId: money && method === 'bank_transfer' && bank ? bank : undefined,
            accountId: rule.choose ? account || undefined : undefined,
            proof: rule.proof ? proof || undefined : undefined,
            reference: reference || undefined,
            note: note || undefined,
            confirmDuplicate: repeat ? true : undefined,
          },
        }),
      'Recorded in your books',
      (err) => {
        const again = err instanceof ApiError && err.code === 'POSSIBLE_DUPLICATE';
        if (again) setRepeat(err.message);
        return again;
      },
    );
    if (ok) onClose();
  };
  return (
    <Modal open onClose={onClose} title={`Record on ${c.contract_no}`}>
      <form onSubmit={submit} style={formStyle}>
        <SelectField
          label="What happened"
          value={kind}
          onChange={(e) => {
            setKind(e.target.value);
            setAccount('');
            setContact('');
            setRepeat('');
          }}
        >
          {events.map(([k, r]) => (
            <option key={k} value={k}>
              {r.label}
            </option>
          ))}
        </SelectField>
        <div className="form-row">
          <MoneyField
            label={sold ? 'Money received' : rule.how === 'memo' ? 'Value of the goods' : 'Amount'}
            required
            value={amount}
            onChange={(e) => {
              setAmount(e.target.value);
              setRepeat('');
            }}
            hint={
              rule.how === 'payment'
                ? 'It is shared between cost and agreed profit for you'
                : rule.how === 'memo'
                  ? 'Kept as a record. It does not change your books.'
                  : undefined
            }
          />
          <TextField
            label="Date"
            type="date"
            required
            min={c.start_date}
            value={date}
            onChange={(e) => setDate(e.target.value)}
          />
        </div>
        {settles && (
          <SelectField
            label={
              settles === 'CUSTOMER' ? 'Customer whose debt it settles' : 'Supplier it settles'
            }
            required
            value={contact}
            onChange={(e) => setContact(e.target.value)}
          >
            <option value="">Choose one</option>
            {contacts
              .filter((x) => BigInt(balance(x)) > 0n)
              .map((x) => (
                <option key={x.id} value={x.id}>
                  {x.name}, {plain(balance(x))} {settles === 'CUSTOMER' ? 'owed to you' : 'to pay'}
                </option>
              ))}
          </SelectField>
        )}
        {rule.how === 'pledge_sale' && (
          <MoneyField
            label="Value of the goods when they were pledged"
            required
            value={value}
            onChange={(e) => setValue(e.target.value)}
            hint="The money received is theirs until you use it to settle what they owe. Give the rest back."
          />
        )}
        {rule.how === 'sell' && (
          <MoneyField
            label="What it cost you"
            required
            value={value}
            onChange={(e) => setValue(e.target.value)}
            hint="The part of your money this covers. The difference is a gain or a loss."
          />
        )}
        {money && (
          <PaidFromFields
            label="Paid by"
            method={method}
            onMethod={setMethod}
            bankAccountId={bank}
            onBank={setBank}
          />
        )}
        {rule.choose && (
          <SelectField
            label={rule.choose.label}
            required
            value={account}
            onChange={(e) => setAccount(e.target.value)}
          >
            <option value="">Choose an account</option>
            {accounts
              .filter((a) => (rule.choose!.types as string[]).includes(a.type))
              .map((a) => (
                <option key={a.id} value={a.id}>
                  {a.code} {a.name}
                </option>
              ))}
          </SelectField>
        )}
        {rule.proof && (
          <TextField
            label={rule.proof}
            required
            value={proof}
            onChange={(e) => setProof(e.target.value)}
            hint="Say what the document is, and add a copy to the contract"
          />
        )}
        <TextField
          label="Reference (optional)"
          value={reference}
          onChange={(e) => setReference(e.target.value)}
        />
        <TextField label="Note (optional)" value={note} onChange={(e) => setNote(e.target.value)} />
        {repeat && <Alert tone="warning">{repeat}</Alert>}
        <Actions
          onCancel={onClose}
          busy={busy}
          label={repeat ? 'Yes, record another one' : 'Record'}
        />
      </form>
    </Modal>
  );
}
