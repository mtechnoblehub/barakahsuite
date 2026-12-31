'use client';
import type { TemplateFrequency } from '@barakah/contracts';
import {
  Alert,
  Badge,
  Button,
  Card,
  EmptyState,
  formatNaira,
  Icon,
  PageHead,
  SelectField,
  Skeleton,
  StatusBadge,
  TextField,
  useToast,
} from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { type FormEvent, Suspense, useState } from 'react';
import { ContactModal } from '@/components/contact-modal';
import { VatToggle } from '@/components/vat-toggle';
import { api } from '@/lib/api';
import {
  blankLine,
  bpToPercent,
  type FormLine,
  lagosToday,
  previewTotals,
  showDate,
} from '@/lib/invoice-form';
import { milliText } from '@/lib/quantity';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';
import type { Account, Bill, Contact, Invoice } from '@/lib/types';
import { useSubmit } from '@/lib/use-submit';

type Kind = 'invoice' | 'bill';
interface DocLine {
  description: string;
  quantity: string;
  unitPrice: string;
  discountBp?: number;
  taxRateBp?: number;
  whtRateBp?: number;
  itemId?: string;
  accountId?: string;
  revenueAccountId?: string;
}
type Doc = { contactId: string; lines: DocLine[] } & Record<string, unknown>;
interface Recurring {
  id: string;
  name: string;
  contact: { id: string; name: string };
  document: Doc;
  dueDays: number | null;
  frequency: TemplateFrequency;
  firstDate: string;
  nextDate: string | null;
  endDate: string | null;
  isActive: boolean;
  due: boolean;
  issuesItself: boolean;
  allowedBy: string | null;
  runs: Array<{
    date: string;
    problem: string | null;
    documentId: string;
    number: string | null;
    status: string | null;
  }>;
}
type Line = FormLine & Pick<DocLine, 'accountId' | 'revenueAccountId'>;

const EVERY: Record<TemplateFrequency, string> = {
  monthly: 'Every month',
  quarterly: 'Every quarter',
  yearly: 'Every year',
};
const WORDS = {
  invoice: {
    noun: 'invoice',
    path: '/accounting/invoices',
    api: '/accounting/recurring-invoices',
    title: 'Recurring invoices',
    sub: 'Invoices you send again and again, such as rent or a service plan. Each is made on its date as a draft to review.',
    party: 'Customer',
    itself: 'Issues by itself',
    allow: 'Issue without review',
    empty: 'Set one up here, or open an invoice and choose Repeat this invoice.',
  },
  bill: {
    noun: 'bill',
    path: '/accounting/bills',
    api: '/accounting/recurring-bills',
    title: 'Recurring bills',
    sub: 'Bills that come again and again, such as rent or internet. Each is made on its date as a draft to review.',
    party: 'Supplier',
    itself: 'Records by itself',
    allow: 'Record without review',
    empty: 'Set one up here, or open a bill and choose Repeat this bill.',
  },
} as const;

/** What a schedule repeats, taken from an invoice or bill already made. */
function fromInvoice(i: Invoice): Doc {
  return {
    contactId: i.contact.id,
    ...(i.project ? { projectId: i.project.id } : {}),
    ...(i.salesPerson ? { salesPersonId: i.salesPerson.id } : {}),
    ...(i.location ? { locationId: i.location.id } : {}),
    ...(i.branchId ? { branchId: i.branchId } : {}),
    ...(i.vatWithheld ? { vatWithheld: true } : {}),
    ...(i.notes ? { notes: i.notes } : {}),
    lines: i.lines.map((l) => ({
      description: l.description,
      quantity: milliText(l.quantityMilli),
      unitPrice: l.unitPrice,
      discountBp: l.discountBp,
      taxRateBp: l.taxRateBp,
      ...(l.whtRateBp ? { whtRateBp: l.whtRateBp } : {}),
      ...(l.itemId ? { itemId: l.itemId } : {}),
      ...(l.revenueAccountId ? { revenueAccountId: l.revenueAccountId } : {}),
    })),
  };
}
function fromBill(b: Bill): Doc {
  return {
    contactId: b.contact.id,
    ...(b.branchId ? { branchId: b.branchId } : {}),
    ...(b.projectId ? { projectId: b.projectId } : {}),
    ...(b.department ? { departmentId: b.department.id } : {}),
    ...(b.notes ? { notes: b.notes } : {}),
    lines: b.lines.map((l) => ({
      description: l.description,
      quantity: milliText(l.quantityMilli),
      unitPrice: l.unitPrice,
      discountBp: l.discountBp,
      taxRateBp: l.taxRateBp,
      ...(l.whtRateBp ? { whtRateBp: l.whtRateBp } : {}),
      accountId: l.account.id,
      ...(l.itemId ? { itemId: l.itemId } : {}),
    })),
  };
}
const toLines = (doc?: Doc): Line[] =>
  doc
    ? doc.lines.map((l) => ({
        key: crypto.randomUUID(),
        description: l.description,
        quantity: l.quantity,
        unitPrice: formatNaira(l.unitPrice, { symbol: false }),
        discountPercent: bpToPercent(l.discountBp ?? 0),
        vatPercent: bpToPercent(l.taxRateBp ?? 0),
        whtPercent: bpToPercent(l.whtRateBp ?? 0),
        itemId: l.itemId,
        accountId: l.accountId,
        revenueAccountId: l.revenueAccountId,
      }))
    : [blankLine()];

function ScheduleForm({
  kind,
  editing,
  start,
  startName,
  onClose,
}: {
  kind: Kind;
  editing?: Recurring;
  start?: Doc;
  startName?: string;
  onClose: () => void;
}) {
  const w = WORDS[kind];
  const { can } = useSession();
  const toast = useToast();
  const qc = useQueryClient();
  const s = useSubmit();
  const source = editing?.document ?? start;
  const [name, setName] = useState(editing?.name ?? startName ?? '');
  const [contactId, setContactId] = useState(source?.contactId ?? '');
  const [newContactOpen, setNewContactOpen] = useState(false);
  const [frequency, setFrequency] = useState<TemplateFrequency>(editing?.frequency ?? 'monthly');
  const [firstDate, setFirst] = useState(editing?.firstDate ?? lagosToday());
  const [endDate, setEnd] = useState(editing?.endDate ?? '');
  const [dueDays, setDueDays] = useState(editing?.dueDays?.toString() ?? '');
  const [lines, setLines] = useState<Line[]>(() => toLines(source));
  const [tried, setTried] = useState(false);
  const contacts = useApi<{ contacts: Contact[] }>('/accounting/contacts', {
    kind: kind === 'invoice' ? 'customer' : 'supplier',
    active: 'true',
    limit: 200,
  });
  const accounts = useApi<{ accounts: Account[] }>(
    '/accounting/accounts',
    { active: 'true' },
    { enabled: kind === 'bill' && can('accounting:account:read') },
  );
  const costs = (accounts.data?.accounts ?? []).filter(
    (a) => a.type === 'expense' || (a.type === 'asset' && a.subtype === 'inventory'),
  );
  const { checks, totals, allValid } = previewTotals(lines);
  const patch = (key: string, p: Partial<Line>) =>
    setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...p } : l)));
  const bad = {
    name: name.trim().length < 2,
    contact: !contactId,
    first: !firstDate,
    end: endDate !== '' && endDate < firstDate,
    days: dueDays.trim() !== '' && !(/^\d{1,3}$/.test(dueDays.trim()) && Number(dueDays) <= 365),
    lines: !allValid || (kind === 'bill' && lines.some((l) => !l.accountId)),
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setTried(true);
    if (Object.values(bad).some(Boolean)) return;
    void s.run(async () => {
      await api(editing ? `${w.api}/${editing.id}` : w.api, {
        method: editing ? 'PUT' : 'POST',
        body: {
          kind,
          name: name.trim(),
          frequency,
          firstDate,
          ...(endDate ? { endDate } : {}),
          ...(dueDays.trim() ? { dueDays: Number(dueDays) } : {}),
          document: {
            ...source,
            contactId,
            lines: checks.map((c, i) => ({
              ...c.payload!,
              ...(kind === 'bill' ? { accountId: lines[i]!.accountId } : {}),
              ...(lines[i]!.revenueAccountId
                ? { revenueAccountId: lines[i]!.revenueAccountId }
                : {}),
            })),
          },
        },
      });
      await qc.invalidateQueries();
      toast(`Recurring ${w.noun} saved`, 'success');
      onClose();
    });
  };
  return (
    <Card title={editing ? `Edit ${editing.name}` : `New recurring ${w.noun}`}>
      <form onSubmit={submit} noValidate>
        {editing?.issuesItself && (
          <Alert tone="info">
            After you save a change, each {w.noun} needs a review again until it is allowed anew.
          </Alert>
        )}
        <div className="form-grid">
          <TextField
            label="Name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={120}
            hint="For your own use, for example Shop rent."
            error={tried && bad.name ? 'Give it a name.' : undefined}
            required
          />
          <div>
            <SelectField
              label={w.party}
              value={contactId}
              onChange={(e) => setContactId(e.target.value)}
              error={tried && bad.contact ? `Choose the ${w.party.toLowerCase()}.` : undefined}
              required
            >
              <option value="">Choose…</option>
              {contacts.data?.contacts.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </SelectField>
            {can('accounting:contact:create') && (
              <div style={{ marginBlockStart: 4 }}>
                <Button type="button" variant="ghost" small onClick={() => setNewContactOpen(true)}>
                  + New {w.party.toLowerCase()}
                </Button>
              </div>
            )}
          </div>
          <SelectField
            label="How often"
            value={frequency}
            onChange={(e) => setFrequency(e.target.value as TemplateFrequency)}
          >
            {Object.entries(EVERY).map(([k, l]) => (
              <option key={k} value={k}>
                {l}
              </option>
            ))}
          </SelectField>
          <TextField
            label="First date"
            type="date"
            value={firstDate}
            onChange={(e) => setFirst(e.target.value)}
            error={tried && bad.first ? 'Choose the first date.' : undefined}
            required
          />
          <TextField
            label="Last date"
            type="date"
            value={endDate}
            onChange={(e) => setEnd(e.target.value)}
            hint="Blank: until you stop it."
            error={tried && bad.end ? 'This is before the first date.' : undefined}
          />
          <TextField
            label="Days to pay"
            inputMode="numeric"
            value={dueDays}
            onChange={(e) => setDueDays(e.target.value)}
            hint={`Blank: the ${w.party.toLowerCase()}’s own terms.`}
            error={tried && bad.days ? 'A whole number of days, up to 365.' : undefined}
          />
        </div>
        <div className="table-wrap" tabIndex={0} role="region" aria-label="Items">
          <table className="table doc-lines">
            <caption className="visually-hidden">Items</caption>
            <thead>
              <tr>
                <th>Description</th>
                {kind === 'bill' && <th>Cost account</th>}
                <th>Qty</th>
                <th>Price (₦)</th>
                <th>VAT</th>
                <th className="num-col">Amount</th>
                <th>
                  <span className="visually-hidden">Remove</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {lines.map((l, i) => {
                const c = checks[i]!;
                return (
                  <tr key={l.key}>
                    <td style={{ minInlineSize: 200 }}>
                      <input
                        className="input"
                        aria-label={`Description, line ${i + 1}`}
                        placeholder={
                          kind === 'invoice' ? 'What are you selling?' : 'What are you buying?'
                        }
                        value={l.description}
                        // other words may mean another item
                        onChange={(e) =>
                          patch(l.key, { description: e.target.value, itemId: undefined })
                        }
                        aria-invalid={(tried && !c.ok) || undefined}
                      />
                      {tried && !c.ok && (
                        <small role="alert" style={{ color: 'var(--danger-text)' }}>
                          {c.problem}
                        </small>
                      )}
                    </td>
                    {kind === 'bill' && (
                      <td style={{ minInlineSize: 190 }}>
                        <select
                          className="select"
                          aria-label={`Cost account, line ${i + 1}`}
                          value={l.accountId ?? ''}
                          onChange={(e) => patch(l.key, { accountId: e.target.value })}
                          aria-invalid={(tried && !l.accountId) || undefined}
                        >
                          <option value="">Choose…</option>
                          {costs.map((a) => (
                            <option key={a.id} value={a.id}>
                              {a.code} {a.name}
                            </option>
                          ))}
                        </select>
                        {tried && !l.accountId && (
                          <small role="alert" style={{ color: 'var(--danger-text)' }}>
                            Choose where this cost belongs.
                          </small>
                        )}
                      </td>
                    )}
                    <td>
                      <input
                        className="input"
                        inputMode="decimal"
                        aria-label={`Quantity, line ${i + 1}`}
                        value={l.quantity}
                        onChange={(e) => patch(l.key, { quantity: e.target.value })}
                        style={{ inlineSize: 80 }}
                      />
                    </td>
                    <td>
                      <input
                        className="input"
                        inputMode="decimal"
                        aria-label={`Price, line ${i + 1}`}
                        value={l.unitPrice}
                        onChange={(e) => patch(l.key, { unitPrice: e.target.value })}
                        style={{ inlineSize: 120 }}
                      />
                    </td>
                    <td>
                      <VatToggle
                        label={`VAT, line ${i + 1}`}
                        value={l.vatPercent}
                        onChange={(vatPercent) => patch(l.key, { vatPercent })}
                      />
                    </td>
                    <td className="num-col money">
                      {c.amounts ? formatNaira(c.amounts.net) : '—'}
                    </td>
                    <td>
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
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <div className="actions" style={{ marginBlock: 12 }}>
          <Button
            type="button"
            variant="secondary"
            small
            onClick={() => setLines((ls) => [...ls, blankLine()])}
          >
            <Icon name="plus" size="sm" /> Add a line
          </Button>
          <strong aria-live="polite">Total each time: {formatNaira(totals.total)}</strong>
        </div>
        <div className="form-actions submit-first">
          <Button type="submit" loading={s.pending}>
            Save
          </Button>
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
        </div>
      </form>
      <ContactModal
        kind={kind === 'invoice' ? 'customer' : 'supplier'}
        open={newContactOpen}
        onClose={() => setNewContactOpen(false)}
        onCreated={(c) => setContactId(c.id)}
      />
    </Card>
  );
}

function Screen({ kind }: { kind: Kind }) {
  const w = WORDS[kind];
  const { can } = useSession();
  const router = useRouter();
  const from = useSearchParams().get('from') ?? '';
  const toast = useToast();
  const qc = useQueryClient();
  const s = useSubmit();
  const allowed = can(`accounting:${kind}:read`);
  const mayAdd = can(`accounting:${kind}:create`);
  const mayEdit = can(`accounting:${kind}:edit`);
  const mayAllow = can(`accounting:${kind}:approve`);
  const q = useApi<{ recurring: Recurring[] }>(w.api, undefined, { enabled: allowed });
  // opened from an invoice or bill: it fills the form
  const source = useApi<Invoice | Bill>(`${w.path}/${from}`, undefined, {
    enabled: Boolean(from) && mayAdd,
  });
  const [editing, setEditing] = useState<Recurring | 'new' | null>(null);
  if (!allowed)
    return <Alert tone="warning">You do not have permission to see these {w.noun}s.</Alert>;
  const rows = q.data?.recurring ?? [];
  const close = () => {
    setEditing(null);
    if (from) router.replace(w.api);
  };
  const act = (path: string, method: 'POST' | 'PUT' | 'DELETE', done: string) =>
    void s.run(async () => {
      await api(`${w.api}/${path}`, { method });
      await qc.invalidateQueries();
      toast(done);
    });
  const runDue = () =>
    void s.run(async () => {
      const r = await api<{
        created: number;
        issued: number;
        problems: Array<{ message: string }>;
      }>(`${w.api}/run`, { method: 'POST' });
      await qc.invalidateQueries();
      if (r.problems.length) toast(r.problems.map((p) => p.message).join('. '), 'danger');
      else
        toast(
          r.created === 0
            ? 'Nothing is due'
            : `${r.created} ${r.created === 1 ? w.noun : `${w.noun}s`} made, ${r.issued} ${kind === 'invoice' ? 'issued' : 'recorded'}`,
        );
    });
  const start =
    source.data &&
    (kind === 'invoice' ? fromInvoice(source.data as Invoice) : fromBill(source.data as Bill));
  const showForm = editing !== null || Boolean(from && mayAdd);
  return (
    <>
      <PageHead
        title={w.title}
        sub={w.sub}
        actions={
          mayAdd && !showForm ? (
            <div className="actions">
              {rows.some((t) => t.due) && (
                <Button variant="secondary" loading={s.pending} onClick={runDue}>
                  Make those due now
                </Button>
              )}
              <Button onClick={() => setEditing('new')}>New recurring {w.noun}</Button>
            </div>
          ) : undefined
        }
      />
      {editing ? (
        <ScheduleForm
          key={editing === 'new' ? 'new' : editing.id}
          kind={kind}
          editing={editing === 'new' ? undefined : editing}
          onClose={close}
        />
      ) : from && mayAdd ? (
        source.isError ? (
          <Alert tone="danger">{source.error.message}</Alert>
        ) : start ? (
          <ScheduleForm
            key={from}
            kind={kind}
            start={start}
            startName={`${source.data.contact.name}, ${start.lines[0]?.description ?? w.noun}`.slice(
              0,
              120,
            )}
            onClose={close}
          />
        ) : (
          <Skeleton lines={5} />
        )
      ) : null}
      {q.isPending ? (
        <Skeleton lines={5} />
      ) : q.isError ? (
        <Alert tone="danger">{q.error.message}</Alert>
      ) : rows.length === 0 ? (
        !showForm && <EmptyState title={`No ${w.title.toLowerCase()} yet`}>{w.empty}</EmptyState>
      ) : (
        rows.map((t) => (
          <Card key={t.id} title={t.name}>
            <p>
              <Badge tone={!t.isActive ? 'neutral' : t.due ? 'warning' : 'success'}>
                {!t.isActive ? 'Stopped' : t.due ? 'Due' : 'Active'}
              </Badge>{' '}
              {t.issuesItself && <Badge tone="info">{w.itself}</Badge>}{' '}
              <strong>{formatNaira(previewTotals(toLines(t.document)).totals.total)}</strong>{' '}
              <span className="muted">· {t.contact.name}</span>
            </p>
            <p className="muted small">
              {EVERY[t.frequency]}
              {t.nextDate ? `, next on ${showDate(t.nextDate)}` : ', finished'}
              {t.endDate ? `, until ${showDate(t.endDate)}` : ''}.
              {t.issuesItself && t.allowedBy ? ` Allowed by ${t.allowedBy}.` : ''}
            </p>
            {t.runs.length > 0 && (
              <ul className="list" aria-label={`Made from ${t.name}`}>
                {t.runs.map((r) => (
                  <li key={r.date}>
                    <span>
                      {r.status ? (
                        <Link className="link" href={`${w.path}/${r.documentId}`}>
                          {r.number ?? 'Draft'}
                        </Link>
                      ) : (
                        'Deleted draft'
                      )}{' '}
                      {showDate(r.date)}
                      {r.problem && <span className="muted small"> · {r.problem}</span>}
                    </span>
                    {r.status && <StatusBadge status={r.status} />}
                  </li>
                ))}
              </ul>
            )}
            <div className="actions">
              {mayEdit && (
                <>
                  <Button small variant="secondary" onClick={() => setEditing(t)}>
                    Edit
                  </Button>
                  <Button
                    small
                    variant="secondary"
                    disabled={s.pending}
                    onClick={() =>
                      act(
                        `${t.id}/${t.isActive ? 'stop' : 'resume'}`,
                        'POST',
                        `${t.name} ${t.isActive ? 'stopped' : 'resumed'}`,
                      )
                    }
                  >
                    {t.isActive ? 'Stop' : 'Resume'}
                  </Button>
                </>
              )}
              {mayAllow && (
                <Button
                  small
                  variant="secondary"
                  disabled={s.pending}
                  onClick={() =>
                    act(
                      `${t.id}/issue-itself`,
                      t.issuesItself ? 'DELETE' : 'PUT',
                      t.issuesItself
                        ? `Each ${w.noun} will wait for a review`
                        : 'It needs no review from now on',
                    )
                  }
                >
                  {t.issuesItself ? 'Require a review' : w.allow}
                </Button>
              )}
            </div>
          </Card>
        ))
      )}
    </>
  );
}

/** Invoices or bills made again on a schedule. */
export function RecurringDocuments({ kind }: { kind: Kind }) {
  return (
    <Suspense fallback={null}>
      <Screen kind={kind} />
    </Suspense>
  );
}
