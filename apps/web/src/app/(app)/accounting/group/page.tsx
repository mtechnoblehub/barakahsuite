'use client';
import {
  Alert,
  Badge,
  Button,
  Card,
  EmptyState,
  formatNaira,
  Modal,
  PageHead,
  parseNairaToKobo,
  SelectField,
  Skeleton,
  TextField,
  useToast,
} from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useState } from 'react';
import { FormButtons } from '@/components/coop';
import { ReasonModal } from '@/components/credit-refund';
import { type Row, StatementTable } from '@/components/statement-views';
import { api, apiFile, saveFile } from '@/lib/api';
import { lagosToday, showDate } from '@/lib/invoice-form';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';
import type { Contact } from '@/lib/types';
import { useSubmit } from '@/lib/use-submit';

const PATH = '/accounting/group';
interface Elimination {
  id: string;
  number: string;
  date: string;
  reason: string;
  status: 'requested' | 'approved' | 'rejected' | 'reversed';
  requestedBy: string | null;
  note: string | null;
  lines: Array<{
    company: string;
    account: { code: string; name: string };
    debit: string;
    credit: string;
  }>;
}
interface Overview {
  parent: { linkId: string; name: string; since: string } | null;
  companies: Array<{ id: string; name: string; ownershipBp: number; linkId: string | null }>;
  others: Array<{ id: string; name: string }>;
  contacts: Array<{ contactId: string; contact: string; companyId: string; company: string }>;
  eliminations: Elimination[];
}
interface Statements {
  columns: string[];
  profitAndLoss: Row[];
  balanceSheet: Row[];
  cashFlow: Row[];
  associates: Array<{
    companyId: string;
    name: string;
    ownershipBp: number;
    ownedFrom: string;
    netProfitKobo: string;
    shareOfProfitKobo: string;
    dividendsKobo: string;
  }>;
  translation: { currency: string; closing: string; average: string; opening: string } | null;
  balanced: boolean;
  differences: Array<{ companies: [string, string]; amount: string }>;
  internalGoods: string;
}
const STATEMENTS = {
  'profit-and-loss': 'Profit and loss',
  'balance-sheet': 'Balance sheet',
  'cash-flow': 'Cash flow',
};
const CURRENCIES = ['NGN', 'USD', 'GBP', 'EUR', 'SAR', 'AED', 'GHS', 'XOF', 'KES', 'ZAR', 'CAD'];
const RATE = /^\d{1,10}(\.\d{1,8})?$/;
const STATUS = {
  requested: ['warning', 'Waiting for approval'],
  approved: ['success', 'Counts'],
  rejected: ['neutral', 'Refused'],
  reversed: ['neutral', 'Taken away'],
} as const;
const size = (kobo: string) => (kobo.startsWith('-') ? kobo.slice(1) : kobo);

/** Sends one change, then reads the page again. */
function useSend(done?: () => void) {
  const s = useSubmit();
  const qc = useQueryClient();
  const toast = useToast();
  return {
    pending: s.pending,
    send: (path: string, method: 'POST' | 'PUT', body: object, said: string) =>
      void s.run(async () => {
        await api(`${PATH}/${path}`, { method, body });
        done?.();
        await qc.invalidateQueries();
        toast(said);
      }),
  };
}

function JoinModal({ onClose }: { onClose: () => void }) {
  const { send, pending } = useSend(onClose);
  const [code, setCode] = useState('');
  const [share, setShare] = useState('100');
  const [tried, setTried] = useState(false);
  const ownershipBp = /^\d{1,3}(\.\d{1,2})?$/.test(share.trim())
    ? Math.round(Number(share) * 100)
    : 0;
  const owned = ownershipBp >= 2000 && ownershipBp <= 10_000;
  const associate = owned && ownershipBp <= 5000;
  const [ownedFrom, setOwnedFrom] = useState(lagosToday());
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setTried(true);
    if (code.trim().length < 40 || !owned) return;
    send(
      'companies',
      'POST',
      { code: code.trim(), ownershipBp, ownedFrom },
      'Company added to the group',
    );
  };
  return (
    <Modal open onClose={onClose} title="Add a company">
      <form className="stack" onSubmit={submit} noValidate>
        <p className="small muted">
          The owner of the other company opens this same page there, makes a code and gives it to
          you.
        </p>
        <TextField
          label="Code from the other company"
          value={code}
          autoComplete="off"
          onChange={(e) => setCode(e.target.value)}
          error={tried && code.trim().length < 40 ? 'Paste the whole code.' : undefined}
          required
        />
        <TextField
          label="How much of it you own (%)"
          inputMode="decimal"
          value={share}
          onChange={(e) => setShare(e.target.value)}
          error={tried && !owned ? 'Enter 20 to 100.' : undefined}
          hint={
            associate
              ? 'With half or less, only your share of its profit is added.'
              : 'With more than half, all its figures are added.'
          }
          required
        />
        <TextField
          label="Owned since"
          type="date"
          max={lagosToday()}
          value={ownedFrom}
          onChange={(e) => setOwnedFrom(e.target.value)}
          hint="An associate's profit counts from this day."
          required
        />
        <FormButtons label="Add company" pending={pending} onClose={onClose} />
      </form>
    </Modal>
  );
}

function ContactModal({ others, onClose }: { others: Overview['others']; onClose: () => void }) {
  const { send, pending } = useSend(onClose);
  const contacts = useApi<{ contacts: Contact[] }>('/accounting/contacts', {
    active: 'true',
    limit: 200,
  });
  const [contactId, setContactId] = useState('');
  const [companyId, setCompanyId] = useState(others.length === 1 ? others[0]!.id : '');
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (contactId && companyId)
      send('contacts', 'PUT', { contactId, companyId }, 'Contact linked to the company');
  };
  return (
    <Modal open onClose={onClose} title="Link a contact">
      <form className="stack" onSubmit={submit} noValidate>
        <SelectField
          label="Customer or supplier"
          value={contactId}
          onChange={(e) => setContactId(e.target.value)}
          required
        >
          <option value="">Choose…</option>
          {(contacts.data?.contacts ?? []).map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </SelectField>
        <SelectField
          label="Is this company"
          value={companyId}
          onChange={(e) => setCompanyId(e.target.value)}
          required
        >
          <option value="">Choose…</option>
          {others.map((o) => (
            <option key={o.id} value={o.id}>
              {o.name}
            </option>
          ))}
        </SelectField>
        <FormButtons label="Link" pending={pending} onClose={onClose} />
      </form>
    </Modal>
  );
}

interface Line {
  companyId: string;
  accountId: string;
  side: 'debit' | 'credit';
  amount: string;
}
function EliminationModal({ onClose }: { onClose: () => void }) {
  const { send, pending } = useSend(onClose);
  const q = useApi<{
    companies: Array<{
      companyId: string;
      company: string;
      accounts: Array<{ id: string; code: string; name: string }>;
    }>;
  }>(`${PATH}/accounts`);
  const [date, setDate] = useState(lagosToday());
  const [reason, setReason] = useState('');
  const [lines, setLines] = useState<Line[]>([
    { companyId: '', accountId: '', side: 'debit', amount: '' },
    { companyId: '', accountId: '', side: 'credit', amount: '' },
  ]);
  const [tried, setTried] = useState(false);
  const kobo = (l: Line) => parseNairaToKobo(l.amount) ?? 0n;
  const sum = (side: Line['side']) =>
    lines.filter((l) => l.side === side).reduce((s, l) => s + kobo(l), 0n);
  const ready =
    reason.trim().length >= 3 &&
    lines.every((l) => l.accountId && kobo(l) > 0n) &&
    sum('debit') === sum('credit');
  const change = (i: number, v: Partial<Line>) =>
    setLines(lines.map((l, x) => (x === i ? { ...l, ...v } : l)));
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setTried(true);
    if (!ready) return;
    send(
      'eliminations',
      'POST',
      {
        date,
        reason: reason.trim(),
        lines: lines.map((l) => ({
          companyId: l.companyId,
          accountId: l.accountId,
          debit: l.side === 'debit' ? kobo(l).toString() : '0',
          credit: l.side === 'credit' ? kobo(l).toString() : '0',
        })),
      },
      'Sent for approval',
    );
  };
  return (
    <Modal open onClose={onClose} title="Take out an amount">
      <form className="stack" onSubmit={submit} noValidate>
        <p className="small muted">
          For something the app cannot see, such as profit on goods one company sold another that
          are still in stock. It changes the group statements only, never a company&apos;s own
          books.
        </p>
        <TextField
          label="Date"
          type="date"
          max={lagosToday()}
          value={date}
          onChange={(e) => setDate(e.target.value)}
          required
        />
        <TextField
          label="Reason"
          value={reason}
          maxLength={300}
          onChange={(e) => setReason(e.target.value)}
          required
        />
        {lines.map((l, i) => (
          <fieldset key={i} className="stack">
            <legend>Line {i + 1}</legend>
            <SelectField
              label={`Company, line ${i + 1}`}
              value={l.companyId}
              onChange={(e) => change(i, { companyId: e.target.value, accountId: '' })}
              required
            >
              <option value="">Choose…</option>
              {(q.data?.companies ?? []).map((c) => (
                <option key={c.companyId} value={c.companyId}>
                  {c.company}
                </option>
              ))}
            </SelectField>
            <SelectField
              label={`Account, line ${i + 1}`}
              value={l.accountId}
              onChange={(e) => change(i, { accountId: e.target.value })}
              disabled={!l.companyId}
              required
            >
              <option value="">Choose…</option>
              {(q.data?.companies.find((c) => c.companyId === l.companyId)?.accounts ?? []).map(
                (a) => (
                  <option key={a.id} value={a.id}>
                    {a.code} {a.name}
                  </option>
                ),
              )}
            </SelectField>
            <SelectField
              label={`Side, line ${i + 1}`}
              value={l.side}
              onChange={(e) => change(i, { side: e.target.value as Line['side'] })}
            >
              <option value="debit">Debit</option>
              <option value="credit">Credit</option>
            </SelectField>
            <TextField
              label={`Amount, line ${i + 1} (₦)`}
              inputMode="decimal"
              value={l.amount}
              onChange={(e) => change(i, { amount: e.target.value })}
              required
            />
          </fieldset>
        ))}
        <div className="actions">
          <Button
            type="button"
            small
            variant="secondary"
            disabled={lines.length >= 20}
            onClick={() =>
              setLines([...lines, { companyId: '', accountId: '', side: 'debit', amount: '' }])
            }
          >
            Add a line
          </Button>
          {lines.length > 2 && (
            <Button
              type="button"
              small
              variant="ghost"
              onClick={() => setLines(lines.slice(0, -1))}
            >
              Remove the last line
            </Button>
          )}
        </div>
        {tried && !ready && (
          <Alert tone="danger">
            Give a reason, fill in every line, and make debits ({formatNaira(sum('debit'))}) equal
            credits ({formatNaira(sum('credit'))}).
          </Alert>
        )}
        <FormButtons label="Send for approval" pending={pending} onClose={onClose} />
      </form>
    </Modal>
  );
}

function CombinedStatements({ alone }: { alone: boolean }) {
  const today = lagosToday();
  const [from, setFrom] = useState(`${today.slice(0, 4)}-01-01`);
  const [to, setTo] = useState(today);
  const [which, setWhich] = useState<keyof typeof STATEMENTS>('profit-and-loss');
  const [currency, setCurrency] = useState(alone ? 'USD' : 'NGN');
  const [rates, setRates] = useState({ closing: '', average: '', opening: '' });
  const translated = currency !== 'NGN';
  const given = Object.fromEntries(
    Object.entries(rates).filter(([, v]) => translated && RATE.test(v.trim())),
  );
  const query = { from, to, ...(translated ? { currency } : {}), ...given };
  const q = useApi<Statements>(`${PATH}/statements`, query, {
    enabled: from !== '' && to !== '' && from <= to && (translated || !alone),
  });
  const file = useSubmit();
  const d = q.data;
  const rows =
    which === 'balance-sheet'
      ? d?.balanceSheet
      : which === 'cash-flow'
        ? d?.cashFlow
        : d?.profitAndLoss;
  // what belongs to whom is a question about the group, so the other columns stay empty
  const shown = (rows ?? []).map((r) =>
    /(Owners|Outside)$/.test(r.key ?? '')
      ? { ...r, amounts: r.amounts?.map((v, i, all) => (i === all.length - 1 ? v : '')) }
      : r,
  );
  return (
    <Card title={alone ? 'Statements in another currency' : 'Group statements'}>
      <div className="stack">
        <div className="form-grid">
          <SelectField
            label="Statement"
            value={which}
            onChange={(e) => setWhich(e.target.value as keyof typeof STATEMENTS)}
          >
            {Object.entries(STATEMENTS).map(([k, label]) => (
              <option key={k} value={k}>
                {label}
              </option>
            ))}
          </SelectField>
          <TextField
            label="From"
            type="date"
            value={from}
            onChange={(e) => setFrom(e.target.value)}
          />
          <TextField label="To" type="date" value={to} onChange={(e) => setTo(e.target.value)} />
          <SelectField
            label="Show in"
            value={currency}
            onChange={(e) => setCurrency(e.target.value)}
          >
            {CURRENCIES.filter((c) => !alone || c !== 'NGN').map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </SelectField>
          {translated &&
            (
              [
                ['closing', 'Rate on the last day'],
                ['average', 'Average rate'],
                ['opening', 'Rate when the year opened'],
              ] as const
            ).map(([k, label]) => (
              <TextField
                key={k}
                label={label}
                inputMode="decimal"
                value={rates[k]}
                placeholder={d?.translation?.[k]}
                hint={`Naira for 1 ${currency}. Left empty, your saved rates are used.`}
                onChange={(e) => setRates({ ...rates, [k]: e.target.value })}
              />
            ))}
        </div>
        <div className="actions">
          {(['xlsx', 'pdf'] as const).map((format) => (
            <Button
              key={format}
              allowReadOnly
              small
              variant="secondary"
              loading={file.pending}
              onClick={() =>
                void file.run(async () => {
                  const f = await apiFile(`${PATH}/statements`, {
                    query: { ...query, statement: which, format },
                  });
                  saveFile(f.blob, f.fileName);
                })
              }
            >
              {format === 'xlsx' ? 'Export Excel' : 'Export PDF'}
            </Button>
          ))}
        </div>
        {q.isError ? (
          <Alert tone="danger">{q.error.message}</Alert>
        ) : !d ? (
          <Skeleton lines={6} />
        ) : (
          <>
            {!d.balanced && (
              <Alert tone="danger">
                Assets do not equal liabilities plus equity. Please contact support.
              </Alert>
            )}
            {d.translation && (
              <p className="muted small">
                Amounts are in {d.translation.currency}, not naira. What is owned and owed is at{' '}
                {d.translation.closing} on the last day, the year&apos;s profit at{' '}
                {d.translation.average} and earlier equity at {d.translation.opening}. The gap these
                rates leave is the translation reserve.
              </p>
            )}
            {d.associates.map((x) => (
              <p key={x.companyId} className="small">
                {x.name} is {x.ownershipBp / 100}% owned since {showDate(x.ownedFrom)}. Your share
                of its profit is {x.shareOfProfitKobo.startsWith('-') ? 'a loss of ' : ''}
                {formatNaira(size(x.shareOfProfitKobo))}
                {x.dividendsKobo === '0'
                  ? ''
                  : `, of which ${formatNaira(size(x.dividendsKobo))} was paid to you`}
                .
              </p>
            ))}
            {d.differences.map((x) => (
              <Alert key={x.companies.join()} tone="warning">
                {x.companies[0]} and {x.companies[1]} do not agree on what they owe each other. The
                difference is {formatNaira(size(x.amount))}. Look for an invoice, bill or payment
                that only one of them has recorded, or a contact that is not linked yet.
              </Alert>
            ))}
            {d.internalGoods !== '0' && (
              <Alert tone="info">
                {formatNaira(size(d.internalGoods))} was sold inside the group and is not yet a cost
                of the buyer. If those goods are still in stock, take out the profit on them by
                hand.
              </Alert>
            )}
          </>
        )}
      </div>
      {d && !q.isError && (
        // outside the stack: on a phone a table in one turns into cards, and these figures need their column headings
        <StatementTable
          caption={`Group ${STATEMENTS[which].toLowerCase()}${d.translation ? ` in ${d.translation.currency}` : ''}`}
          rows={shown}
          columns={d.columns.map((label) => ({ label }))}
          main={d.columns.length - 1}
          sign={!d.translation}
        />
      )}
    </Card>
  );
}

export default function GroupPage() {
  const { can, state } = useSession();
  const owner = state.status === 'ready' && state.access?.role?.key === 'owner';
  const allowed = can('accounting:period:read');
  const manage = can('accounting:period:approve');
  const q = useApi<Overview>(PATH, {}, { enabled: allowed });
  const [modal, setModal] = useState<'join' | 'contact' | 'eliminate' | null>(null);
  const [code, setCode] = useState<{ code: string; expiresAt: string } | null>(null);
  const [ending, setEnding] = useState<{ linkId: string; name: string } | null>(null);
  const [undo, setUndo] = useState<Elimination | null>(null);
  const [reason, setReason] = useState('');
  const make = useSubmit();
  const { send, pending } = useSend(() => {
    setEnding(null);
    setUndo(null);
    setReason('');
  });
  if (!allowed)
    return <Alert tone="warning">You do not have permission to see this. Ask the owner.</Alert>;
  if (q.isPending) return <Skeleton lines={6} />;
  if (q.isError) return <Alert tone="danger">{q.error.message}</Alert>;
  const d = q.data;
  const isMain = d.companies.length > 1;
  return (
    <>
      <PageHead
        title="Group of companies"
        sub="One set of statements for a company and the ones it owns. Each keeps its own books."
        actions={
          manage && !d.parent ? (
            <>
              {!isMain && owner && (
                <Button
                  variant="secondary"
                  loading={make.pending}
                  onClick={() =>
                    void make.run(async () =>
                      setCode(
                        await api<{ code: string; expiresAt: string }>(`${PATH}/code`, {
                          method: 'POST',
                        }),
                      ),
                    )
                  }
                >
                  Share this company&apos;s figures
                </Button>
              )}
              <Button onClick={() => setModal('join')}>Add a company</Button>
            </>
          ) : undefined
        }
      />
      {d.parent && (
        <Card title={`Part of the group of ${d.parent.name}`}>
          <p>
            Since {showDate(d.parent.since.slice(0, 10))}, people who can see reports at{' '}
            {d.parent.name} can see this company&apos;s account totals. They cannot open or change
            anything here.
          </p>
          {manage && (
            <Button
              variant="secondary"
              onClick={() => setEnding({ linkId: d.parent!.linkId, name: d.parent!.name })}
            >
              Stop sharing
            </Button>
          )}
        </Card>
      )}
      {!d.parent && !isMain && (
        <EmptyState title="No other companies yet">
          To see several companies together, make a code in each company you own and enter it here
          in the main one.
        </EmptyState>
      )}
      {isMain && (
        <>
          <Card title="Companies">
            <ul className="list">
              {d.companies.map((c) => (
                <li key={c.id}>
                  <span>
                    <strong>{c.name}</strong>
                    <span className="muted small" style={{ display: 'block' }}>
                      {c.linkId ? `${c.ownershipBp / 100}% owned` : 'The main company'}
                    </span>
                  </span>
                  {c.linkId && manage && (
                    <Button
                      small
                      variant="ghost"
                      aria-label={`Remove ${c.name}`}
                      onClick={() => setEnding({ linkId: c.linkId!, name: c.name })}
                    >
                      Remove
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          </Card>
          {can('reports:report:read') && <CombinedStatements alone={false} />}
        </>
      )}
      {!isMain && can('reports:report:read') && <CombinedStatements alone />}
      {d.others.length > 0 && (
        <Card title="Contacts that are companies of the group">
          <div className="stack">
            <p className="small muted">
              Link the customer or supplier that stands for each company, here and in the other
              company too. What they sold and owe each other is then taken out of the group
              statements.
            </p>
            {d.contacts.length > 0 && (
              <ul className="list">
                {d.contacts.map((c) => (
                  <li key={c.contactId}>
                    <span>
                      {c.contact}
                      <span className="muted small" style={{ display: 'block' }}>
                        {c.company}
                      </span>
                    </span>
                    {manage && (
                      <Button
                        small
                        variant="ghost"
                        aria-label={`Unlink ${c.contact}`}
                        loading={pending}
                        onClick={() =>
                          send(
                            'contacts',
                            'PUT',
                            { contactId: c.contactId, companyId: null },
                            'Contact unlinked',
                          )
                        }
                      >
                        Unlink
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            )}
            {manage && (
              <div className="actions">
                <Button variant="secondary" onClick={() => setModal('contact')}>
                  Link a contact
                </Button>
              </div>
            )}
          </div>
        </Card>
      )}
      {isMain && (
        <Card title="Amounts taken out by hand">
          <div className="stack">
            {d.eliminations.length === 0 ? (
              <p className="muted small">None yet.</p>
            ) : (
              <ul className="list">
                {d.eliminations.map((e) => (
                  <li key={e.id}>
                    <span>
                      {e.number} · {showDate(e.date)}{' '}
                      <Badge tone={STATUS[e.status][0]}>{STATUS[e.status][1]}</Badge>
                      <span className="small" style={{ display: 'block' }}>
                        {e.reason}
                      </span>
                      {e.lines.map((l, i) => (
                        <span key={i} className="muted small" style={{ display: 'block' }}>
                          {l.company}: {l.account.name},{' '}
                          {l.debit !== '0'
                            ? `debit ${formatNaira(l.debit)}`
                            : `credit ${formatNaira(l.credit)}`}
                        </span>
                      ))}
                      <span className="muted small" style={{ display: 'block' }}>
                        {[e.requestedBy && `Asked by ${e.requestedBy}`, e.note]
                          .filter(Boolean)
                          .join(' · ')}
                      </span>
                    </span>
                    {manage && e.status === 'requested' && (
                      <div className="actions">
                        {(['approved', 'rejected'] as const).map((decision) => (
                          <Button
                            key={decision}
                            small
                            variant={decision === 'approved' ? 'secondary' : 'ghost'}
                            loading={pending}
                            aria-label={`${decision === 'approved' ? 'Approve' : 'Refuse'} ${e.number}`}
                            onClick={() =>
                              send(
                                `eliminations/${e.id}/decide`,
                                'POST',
                                { decision },
                                decision === 'approved' ? 'Approved' : 'Refused',
                              )
                            }
                          >
                            {decision === 'approved' ? 'Approve' : 'Refuse'}
                          </Button>
                        ))}
                      </div>
                    )}
                    {manage && e.status === 'approved' && (
                      <Button
                        small
                        variant="ghost"
                        aria-label={`Reverse ${e.number}`}
                        onClick={() => setUndo(e)}
                      >
                        Reverse
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            )}
            {manage && (
              <div className="actions">
                <Button variant="secondary" onClick={() => setModal('eliminate')}>
                  Take out an amount
                </Button>
              </div>
            )}
          </div>
        </Card>
      )}
      {modal === 'join' && <JoinModal onClose={() => setModal(null)} />}
      {modal === 'contact' && <ContactModal others={d.others} onClose={() => setModal(null)} />}
      {modal === 'eliminate' && <EliminationModal onClose={() => setModal(null)} />}
      <Modal open={code !== null} onClose={() => setCode(null)} title="Code for the main company">
        <div className="stack">
          <p>
            Whoever enters this code can see this company&apos;s account totals. Give it only to the
            company that owns this one. It works once, until{' '}
            {code && showDate(code.expiresAt.slice(0, 10))}, and is not shown again.
          </p>
          <TextField label="Code" value={code?.code ?? ''} readOnly />
          <div className="actions" style={{ justifyContent: 'flex-end' }}>
            <Button variant="ghost" onClick={() => setCode(null)}>
              Close
            </Button>
          </div>
        </div>
      </Modal>
      <Modal
        open={ending !== null}
        onClose={() => setEnding(null)}
        title={d.parent ? 'Stop sharing' : `Remove ${ending?.name ?? ''}`}
      >
        <div className="stack">
          <p>
            {d.parent
              ? `${ending?.name} will no longer see this company’s figures. To share again you need a new code.`
              : 'Its figures leave the group statements, for past dates too. To add it again you need a new code.'}
          </p>
          <div className="actions" style={{ justifyContent: 'flex-end' }}>
            <Button variant="ghost" onClick={() => setEnding(null)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              loading={pending}
              onClick={() =>
                send(
                  `companies/${ending!.linkId}/end`,
                  'POST',
                  {},
                  'The figures are not shared now',
                )
              }
            >
              {d.parent ? 'Stop sharing' : 'Remove company'}
            </Button>
          </div>
        </div>
      </Modal>
      <ReasonModal
        open={undo !== null}
        title={`Reverse ${undo?.number ?? ''}`}
        text="It no longer counts in the group statements."
        minLength={3}
        reason={reason}
        onReason={setReason}
        onClose={() => setUndo(null)}
        pending={pending}
        onConfirm={() =>
          send(`eliminations/${undo!.id}/reverse`, 'POST', { reason: reason.trim() }, 'Reversed')
        }
      />
    </>
  );
}
