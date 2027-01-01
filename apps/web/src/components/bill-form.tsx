'use client';
import type { AiBillDraft } from '@barakah/contracts';
import {
  Alert,
  Button,
  formatNaira,
  Icon,
  SelectField,
  TextAreaField,
  TextField,
  useToast,
} from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { type FormEvent, useEffect, useMemo, useState } from 'react';
import { api, ApiError } from '@/lib/api';
import {
  blankLine,
  bpToPercent,
  type FormLine,
  lagosToday,
  previewTotals,
} from '@/lib/invoice-form';
import { messageFor } from '@/lib/messages';
import { VatToggle } from '@/components/vat-toggle';
import { ComboInput } from '@/components/combo-input';
import { ContactModal } from '@/components/contact-modal';
import { ItemModal } from '@/components/item-modal';
import { useApi } from '@/lib/queries';
import { convertMinorToNgnKobo, formatForeignMinor, useWebCurrency } from '@/lib/currency';
import { CurrencyFields, useMoneyCurrency } from '@/components/currency-fields';
import { toBase64 } from '@/components/attachments';
import { BillReader } from '@/components/bill-reader';
import { DepartmentSelect } from '@/components/department-select';
import { useWarehouse, WarehouseSelect } from '@/components/warehouse-select';
import { useSession } from '@/lib/session';
import type { Account, Bill, Contact, Item } from '@/lib/types';
import { useSubmit } from '@/lib/use-submit';

type Line = FormLine & { accountId: string };
const milliToText = (m: string) => {
  const v = BigInt(m);
  const f = (v % 1000n).toString().padStart(3, '0').replace(/0+$/, '');
  return `${v / 1000n}${f ? `.${f}` : ''}`;
};
const blank = (): Line => ({ ...blankLine(), accountId: '' });

export function BillForm({ bill, initialContactId }: { bill?: Bill; initialContactId?: string }) {
  const router = useRouter();
  const toast = useToast();
  const qc = useQueryClient();
  const { state, can, hasModule } = useSession();
  const cur = useMoneyCurrency(bill?.foreign);
  const web = useWebCurrency();
  const showProjects = hasModule('projects') && can('projects:project:read');
  const prjQ = useApi<{
    projects: Array<{ id: string; code: string; name: string; status: string }>;
  }>('/projects', { limit: 200 }, { enabled: showProjects });
  // the price list, offered as suggestions on the description. A bill is filled from the item's cost price, never its selling price.
  const catalogue = useApi<{ items: Item[] }>(
    '/accounting/items',
    { limit: 200 },
    { enabled: can('accounting:item:read') },
  );
  const itemsByName = new Map(
    (catalogue.data?.items ?? []).map((it) => [it.name.trim().toLowerCase(), it]),
  );
  const suppliers = useApi<{ contacts: Contact[] }>('/accounting/contacts', {
    kind: 'supplier',
    active: 'true',
    limit: 200,
  });
  // Expense accounts, and the inventory account that stock you count is bought into (it is an asset until it is sold).
  const allAccounts = useApi<{ accounts: Account[] }>(
    '/accounting/accounts',
    { active: 'true' },
    { enabled: can('accounting:account:read') },
  );
  const accounts = {
    data: allAccounts.data && {
      accounts: allAccounts.data.accounts.filter(
        (a) => a.type === 'expense' || (a.type === 'asset' && a.subtype === 'inventory'),
      ),
    },
  };
  const inventoryAccount = accounts.data?.accounts.find((a) => a.type === 'asset')?.id ?? '';
  // where what the company owes the supplier is recorded: accounts payable, automatically, against the supplier
  const payable = useApi<{ account: { code: string; name: string } | null }>(
    '/accounting/payable-account',
    undefined,
    { enabled: can('accounting:bill:create') },
  );
  const [contactId, setContactId] = useState(bill?.contact.id ?? initialContactId ?? '');
  const [newSupplierOpen, setNewSupplierOpen] = useState(false);
  const [newItemOpen, setNewItemOpen] = useState(false);
  const [projectId, setProjectId] = useState('');
  const [departmentId, setDepartmentId] = useState(bill?.department?.id ?? '');
  const [billDate, setBillDate] = useState(bill?.billDate ?? lagosToday());
  const [dueDate, setDueDate] = useState(bill?.dueDate ?? '');
  const [supplierRef, setSupplierRef] = useState(bill?.supplierRef ?? '');
  const [notes, setNotes] = useState(bill?.notes ?? '');
  const [lines, setLines] = useState<Line[]>(() =>
    bill
      ? bill.lines.map((l) => ({
          key: crypto.randomUUID(),
          accountId: l.account.id,
          description: l.description,
          quantity: milliToText(l.quantityMilli),
          unitPrice: formatNaira(l.foreignUnitPrice ?? l.unitPrice, { symbol: false }),
          discountPercent: bpToPercent(l.discountBp),
          vatPercent: bpToPercent(l.taxRateBp),
        }))
      : [blank()],
  );
  useEffect(() => {
    const items = catalogue.data?.items;
    if (!items) return;
    setLines((current) =>
      current.map((line) => {
        if (line.unitPrice.trim()) return line;
        const hit = items.find(
          (item) => item.name.trim().toLowerCase() === line.description.trim().toLowerCase(),
        );
        return hit?.costPrice
          ? {
              ...line,
              description: hit.name,
              unitPrice: cur.fromNaira(hit.costPrice),
              vatPercent: bpToPercent(hit.taxRateBp),
            }
          : line;
      }),
    );
  }, [catalogue.data?.items]);
  const [branchId, setBranchId] = useState(bill?.branchId ?? '');
  const warehouse = useWarehouse(branchId, bill?.warehouse?.id);
  const [tried, setTried] = useState(false);
  const save = useSubmit();
  // the document AI filled the form in from: attached to the bill once it is saved
  const [reading, setReading] = useState<{ id: string; file: File } | null>(null);
  const definitions = useApi<{ workflows: Array<{ docType: string; enabled: boolean }> }>(
    '/workflow/definitions',
  );
  // Approval is chosen per company and applies to new drafts. An edited draft keeps the rule it was drafted under.
  const needsApproval = bill
    ? Boolean(bill.workflowId)
    : Boolean(definitions.data?.workflows.find((w) => w.docType === 'bill')?.enabled);
  const { checks, totals, allValid } = useMemo(() => previewTotals(lines), [lines]);
  if (state.status !== 'ready') return null;

  const patch = (key: string, p: Partial<Line>) =>
    setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...p } : l)));
  const dueBeforeBill = Boolean(dueDate) && dueDate < billDate;
  const supplier = suppliers.data?.contacts.find((c) => c.id === contactId);
  const apiError = save.error instanceof ApiError ? save.error : null;
  const noAccountAccess = !can('accounting:account:read');

  const fillIn = (d: AiBillDraft, file: File): string[] => {
    const known =
      d.currency === 'NGN' || (cur.enabled && web.supported.some((c) => c.code === d.currency));
    cur.choose(known ? d.currency : 'NGN');
    setReading({ id: d.readingId, file });
    setContactId(d.supplier.contactId ?? '');
    setSupplierRef(d.supplierRef);
    setBillDate(d.billDate ?? '');
    setDueDate(d.dueDate ?? '');
    setLines(
      d.lines.map((l) => ({
        ...blank(),
        accountId: l.accountId ?? '',
        description: l.description,
        quantity: l.quantity,
        // an amount in a currency that cannot be chosen here must never be taken for naira
        unitPrice: known ? formatNaira(l.unitPrice, { symbol: false }) : '',
        vatPercent: bpToPercent(l.taxRateBp),
      })),
    );
    return known
      ? []
      : [`Your business is not set up for ${d.currency}, so enter the prices in naira yourself.`];
  };

  const submit = (post: boolean) => (e?: FormEvent) => {
    e?.preventDefault();
    setTried(true);
    if (
      !contactId ||
      !billDate ||
      lines.some((l) => !l.accountId) ||
      !allValid ||
      dueBeforeBill ||
      cur.invalid
    )
      return;
    void save.run(async () => {
      const body = {
        contactId,
        billDate,
        ...(dueDate ? { dueDate } : {}),
        ...(supplierRef.trim() ? { supplierRef: supplierRef.trim() } : {}),
        ...(projectId ? { projectId } : {}),
        ...(warehouse.chosen ? { warehouseId: warehouse.chosen.id } : {}),
        ...(departmentId || bill?.department ? { departmentId: departmentId || null } : {}),
        ...(notes.trim() ? { notes: notes.trim() } : {}),
        ...cur.body,
        ...(reading && !bill ? { aiReadingId: reading.id } : {}),
        lines: checks.map((c, i) => {
          // goods you count in stock are recorded against the item, so the quantity bought is added to stock when the bill is posted
          const item = itemsByName.get(lines[i]!.description.trim().toLowerCase());
          return {
            ...c.payload!,
            accountId: lines[i]!.accountId,
            ...(item?.trackStock ? { itemId: item.id } : {}),
          };
        }),
      };
      const saved = bill
        ? await api<Bill>(`/accounting/bills/${bill.id}`, { method: 'PATCH', body })
        : await api<Bill>('/accounting/bills', { method: 'POST', body });
      if (reading && !bill && can('accounting:bill:edit'))
        try {
          await api(`/attachments/bill/${saved.id}`, {
            method: 'POST',
            body: { name: reading.file.name, dataBase64: await toBase64(reading.file) },
          });
        } catch (err) {
          toast(
            `The bill is saved, but its document was not attached: ${messageFor(err)}`,
            'danger',
          );
        }
      await qc.invalidateQueries();
      if (!post || saved.workflowId) {
        // With approval on, the supplier's invoice is attached on the bill's page, and the bill is submitted from there.
        toast(
          saved.workflowId
            ? reading
              ? 'Draft saved. Check it, then submit it for approval'
              : "Draft saved. Attach the supplier's invoice, then submit it for approval"
            : 'Draft saved',
        );
        return router.push(`/accounting/bills/${saved.id}`);
      }
      try {
        const done = await api<Bill>(`/accounting/bills/${saved.id}/post`, {
          method: 'POST',
          body: {},
        });
        await qc.invalidateQueries();
        toast(`Bill ${done.number} recorded`);
      } catch (err) {
        toast(`Saved as a draft, but not recorded: ${messageFor(err)}`, 'danger');
      }
      router.push(`/accounting/bills/${saved.id}`);
    });
  };

  return (
    <form onSubmit={submit(true)} noValidate aria-label={bill ? 'Edit draft bill' : 'New bill'}>
      {noAccountAccess && (
        <Alert tone="warning">
          You cannot see the list of accounts, so a cost account cannot be chosen. Ask the owner.
        </Alert>
      )}
      {!bill && <BillReader onRead={fillIn} />}
      <div className="card">
        <h2 className="step-title">
          <span className="step-num" aria-hidden="true">
            1
          </span>
          Supplier and dates
        </h2>
        <div className="form-grid">
          <div>
            <SelectField
              label="Supplier"
              value={contactId}
              onChange={(e) => setContactId(e.target.value)}
              required
              error={tried && !contactId ? 'Choose who this bill is from.' : undefined}
              hint={supplier ? `Payment terms: ${supplier.paymentTermsDays} days` : undefined}
            >
              <option value="">Choose a supplier…</option>
              {suppliers.data?.contacts.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </SelectField>
            {can('accounting:contact:create') && (
              <div style={{ marginBlockStart: 6 }}>
                <Button
                  type="button"
                  small
                  variant="secondary"
                  onClick={() => setNewSupplierOpen(true)}
                >
                  + New supplier
                </Button>
              </div>
            )}
          </div>
          {showProjects && (
            <SelectField
              label="Project (optional)"
              value={projectId}
              onChange={(e) => setProjectId(e.target.value)}
            >
              <option value="">Not linked to a project</option>
              {(prjQ.data?.projects ?? [])
                .filter((p) => !['completed', 'cancelled'].includes(p.status))
                .map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.code} — {p.name}
                  </option>
                ))}
            </SelectField>
          )}
          <DepartmentSelect value={departmentId} onChange={setDepartmentId} />
          <TextField
            label="Bill date"
            type="date"
            value={billDate}
            onChange={(e) => setBillDate(e.target.value)}
            required
            error={tried && !billDate ? 'Enter the date on the bill.' : undefined}
          />
          <TextField
            label="Due date"
            type="date"
            value={dueDate}
            onChange={(e) => setDueDate(e.target.value)}
            hint="Leave blank to use the supplier’s payment terms."
            error={
              tried && dueBeforeBill ? 'The due date cannot be before the bill date.' : undefined
            }
          />
          <TextField
            label="Supplier’s invoice number"
            value={supplierRef}
            onChange={(e) => setSupplierRef(e.target.value)}
            hint="Optional. Stops the same bill being entered twice."
            maxLength={100}
          />
          {payable.data?.account && (
            <TextField
              label="Money owed is recorded in"
              value={`${payable.data.account.code} ${payable.data.account.name}`}
              readOnly
              hint="Automatic. What you owe the supplier goes here, against their name, and shows in your payables."
            />
          )}
          <WarehouseSelect
            w={warehouse}
            label="Warehouse"
            hint="Goods you count in stock go in here."
            onBranch={setBranchId}
          />
          <CurrencyFields c={cur} tried={tried} />
        </div>
        <p className="muted small">
          <Link className="link" href="/accounting/reports?r=payables-ageing">
            See everything you owe suppliers
          </Link>
        </p>
        {suppliers.isSuccess && suppliers.data.contacts.length === 0 && (
          <p className="muted small">
            You have no suppliers yet.{' '}
            {can('accounting:contact:create') ? (
              <Link className="link" href="/accounting/suppliers">
                Add one first
              </Link>
            ) : (
              'Ask someone with access to add one.'
            )}
          </p>
        )}
      </div>

      <div className="card">
        <h2 className="step-title">
          <span className="step-num" aria-hidden="true">
            2
          </span>
          Items
        </h2>
        <div className="table-wrap" tabIndex={0} role="region" aria-label="Bill items">
          <table className="table doc-lines">
            <caption className="visually-hidden">Bill items</caption>
            <thead>
              <tr>
                <th>Description</th>
                <th>Cost account</th>
                <th>Qty</th>
                <th>Price ({cur.symbol.trim()})</th>
                <th>Disc. %</th>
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
                const bad = tried && !c.ok;
                const noAccount = tried && !l.accountId;
                const apiProblem = apiError?.field(`lines.${i}`);
                return (
                  <tr key={l.key}>
                    <td style={{ minInlineSize: 200 }}>
                      <ComboInput
                        ariaLabel={`Description, line ${i + 1}`}
                        placeholder="What are you buying?"
                        value={l.description}
                        options={(catalogue.data?.items ?? []).map((it) => ({
                          value: it.name,
                          sub: it.costPrice ? formatNaira(it.costPrice) : undefined,
                        }))}
                        onChange={(text) => {
                          const hit = itemsByName.get(text.trim().toLowerCase());
                          // with a known cost the price and VAT are filled in (never over a price already typed); without one, only the name is
                          patch(l.key, {
                            ...(hit && hit.costPrice && l.unitPrice.trim() === ''
                              ? {
                                  description: hit.name,
                                  unitPrice: cur.fromNaira(hit.costPrice),
                                  vatPercent: bpToPercent(hit.taxRateBp),
                                }
                              : { description: text }),
                            // stock you count is bought into the inventory account
                            ...(hit?.trackStock && inventoryAccount && !l.accountId
                              ? { accountId: inventoryAccount }
                              : {}),
                          });
                        }}
                        ariaInvalid={bad || undefined}
                      />
                      {(bad || apiProblem) && (
                        <small role="alert" style={{ color: 'var(--danger-text)' }}>
                          {apiProblem ?? c.problem}
                        </small>
                      )}
                    </td>
                    <td style={{ minInlineSize: 190 }}>
                      <select
                        className="select"
                        aria-label={`Cost account, line ${i + 1}`}
                        value={l.accountId}
                        onChange={(e) => patch(l.key, { accountId: e.target.value })}
                        aria-invalid={noAccount || undefined}
                      >
                        <option value="">Choose…</option>
                        {accounts.data?.accounts
                          .filter(
                            (a) =>
                              a.type === 'expense' || Boolean(l.itemId) || a.id === l.accountId,
                          )
                          .map((a) => (
                            <option key={a.id} value={a.id}>
                              {a.code} {a.name}
                            </option>
                          ))}
                      </select>
                      {noAccount && (
                        <small role="alert" style={{ color: 'var(--danger-text)' }}>
                          Choose where this cost belongs.
                        </small>
                      )}
                    </td>
                    {(
                      [
                        ['quantity', 'Quantity', 80],
                        ['unitPrice', 'Price', 120],
                        ['discountPercent', 'Discount percent', 70],
                      ] as const
                    ).map(([k, label, w]) => (
                      <td key={k}>
                        <input
                          className="input"
                          inputMode="decimal"
                          aria-label={`${label}, line ${i + 1}`}
                          value={l[k]}
                          onChange={(e) => patch(l.key, { [k]: e.target.value })}
                          style={{ inlineSize: w }}
                        />
                      </td>
                    ))}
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
        <div className="actions" style={{ marginBlockStart: 8 }}>
          <Button
            type="button"
            variant="secondary"
            small
            onClick={() => setLines((ls) => [...ls, blank()])}
          >
            <Icon name="plus" size="sm" /> Add a line
          </Button>
          {can('accounting:item:create') && (
            <Button type="button" variant="ghost" small onClick={() => setNewItemOpen(true)}>
              + New item
            </Button>
          )}
        </div>
      </div>

      <div className="cols-3-1">
        <div className="card">
          <h2 className="step-title">
            <span className="step-num" aria-hidden="true">
              3
            </span>
            Notes
          </h2>
          <TextAreaField
            label="Notes"
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            maxLength={1000}
          />
        </div>
        <div className="card totals" aria-live="polite">
          <h2 className="totals-title">Summary</h2>
          <dl>
            <div>
              <dt>Subtotal</dt>
              <dd className="money">
                {cur.foreign
                  ? formatForeignMinor(totals.gross, cur.symbol)
                  : formatNaira(totals.gross)}
              </dd>
            </div>
            {totals.discount > 0n && (
              <div>
                <dt>Discount</dt>
                <dd className="money">
                  -
                  {cur.foreign
                    ? formatForeignMinor(totals.discount, cur.symbol)
                    : formatNaira(totals.discount)}
                </dd>
              </div>
            )}
            <div>
              <dt>VAT</dt>
              <dd className="money">
                {cur.foreign ? formatForeignMinor(totals.vat, cur.symbol) : formatNaira(totals.vat)}
              </dd>
            </div>
            <div className="grand">
              <dt>Total{cur.foreign ? ` (${cur.code})` : ''}</dt>
              <dd className="money">
                {cur.foreign
                  ? formatForeignMinor(totals.total, cur.symbol)
                  : formatNaira(totals.total)}
              </dd>
            </div>
            {cur.foreign && !cur.invalid && (
              <div>
                <dt>In naira, in your books</dt>
                <dd className="money">
                  {formatNaira(convertMinorToNgnKobo(totals.total.toString(), cur.rate))}
                </dd>
              </div>
            )}
          </dl>
        </div>
      </div>

      <div className="form-actions">
        <Link
          className="btn btn-ghost"
          href={bill ? `/accounting/bills/${bill.id}` : '/accounting/bills'}
        >
          Cancel
        </Link>
        <Button
          type="button"
          variant={can('accounting:bill:approve') && !needsApproval ? 'secondary' : 'primary'}
          loading={save.pending}
          onClick={submit(false)}
        >
          Save as draft
        </Button>
        {can('accounting:bill:approve') && !needsApproval && (
          <Button type="submit" loading={save.pending}>
            Save and record
          </Button>
        )}
      </div>
      <ContactModal
        kind="supplier"
        open={newSupplierOpen}
        onClose={() => setNewSupplierOpen(false)}
        onCreated={(c) => setContactId(c.id)}
      />
      <ItemModal open={newItemOpen} onClose={() => setNewItemOpen(false)} />
    </form>
  );
}
