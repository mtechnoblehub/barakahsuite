'use client';

import {
  Alert,
  Badge,
  Button,
  Card,
  EmptyState,
  Icon,
  Modal,
  MoneyField,
  PageHead,
  parseNairaToKobo,
  SelectField,
  Skeleton,
  Stat,
  TextAreaField,
  TextField,
  useToast,
  plainLabel,
} from '@barakah/ui';
import { STOCK_UNITS } from '@barakah/contracts';
import { useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import type { StockItemLite } from '@/components/foundation/forms';
import { api } from '@/lib/api';
import {
  showDate,
  today,
  type BeneficiaryRow,
  type FundsData,
  type ProgrammeLite,
} from '@/lib/foundation';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';

interface StockItem extends StockItemLite {
  category: string | null;
  description: string | null;
  received: number;
  issued: number;
  lastMovement: string | null;
}

interface Issue {
  id: string;
  issueNo: string;
  recipientType: 'individual' | 'cluster';
  beneficiaryName: string | null;
  clusterName: string | null;
  clusterSize: number | null;
  location: string | null;
  projectName: string | null;
  issueDate: string;
  purpose: string;
  lines: Array<{ itemId: string; name: string; unit: string; quantity: number }>;
}

const n = (v: number) => v.toLocaleString('en-NG', { maximumFractionDigits: 3 });

export default function DonatedItemsPage() {
  const { can } = useSession();
  const itemsQ = useApi<{ items: StockItem[] }>('/foundation/items');
  const issuesQ = useApi<{ issues: Issue[] }>('/foundation/item-issues', undefined, {
    enabled: can('islamic:disbursement:read'),
  });
  const [adding, setAdding] = useState(false);
  const [issuing, setIssuing] = useState(false);
  const items = itemsQ.data?.items ?? [];
  const issues = issuesQ.data?.issues ?? [];
  const inStock = items.filter((i) => i.onHand > 0);
  const clusters = issues.filter((i) => i.recipientType === 'cluster');
  const reached =
    clusters.reduce((t, i) => t + (i.clusterSize ?? 0), 0) +
    issues.filter((i) => i.recipientType === 'individual').length;

  return (
    <>
      <PageHead
        title="Donated items"
        sub="Food, clothes and materials given to you, counted by quantity and unit, not by price. Items come in when you record a donation of items, and go out to one person or to a group."
        actions={
          <>
            {can('islamic:donation:create') && (
              <Button variant="secondary" onClick={() => setAdding(true)}>
                <Icon name="plus" size="sm" /> Add an item
              </Button>
            )}
            {can('islamic:disbursement:create') && (
              <Button onClick={() => setIssuing(true)} disabled={inStock.length === 0}>
                <Icon name="send" size="sm" /> Give items out
              </Button>
            )}
          </>
        }
      />

      <div className="stats">
        <Stat
          label="Items in stock"
          icon="package"
          value={itemsQ.data ? inStock.length : '…'}
          hint={itemsQ.data ? `${items.length} on the list` : undefined}
        />
        <Stat
          label="Times given out"
          icon="send"
          value={issuesQ.data ? issues.length : '…'}
          hint={
            issuesQ.data
              ? `${clusters.length} to groups, ${issues.length - clusters.length} to individuals`
              : undefined
          }
        />
        <Stat
          label="People reached"
          icon="users"
          value={issuesQ.data ? reached.toLocaleString('en-NG') : '…'}
          hint="Group sizes plus individuals"
        />
      </div>

      <Card title="Stock">
        {itemsQ.isPending ? (
          <Skeleton lines={5} />
        ) : itemsQ.isError ? (
          <Alert tone="danger">{itemsQ.error.message}</Alert>
        ) : items.length === 0 ? (
          <EmptyState icon="package" title="No donated items yet">
            Record a donation and choose “Items” under What was given. Each item is added here with
            its quantity.
          </EmptyState>
        ) : (
          <div className="table-wrap stack">
            <table className="table">
              <thead>
                <tr>
                  <th>Item</th>
                  <th>Unit</th>
                  <th className="num-col">Received</th>
                  <th className="num-col">Given out</th>
                  <th className="num-col">On hand</th>
                  <th>Last movement</th>
                </tr>
              </thead>
              <tbody>
                {items.map((i) => (
                  <tr key={i.id}>
                    <td>
                      <strong>{i.name}</strong>
                      {i.category && <div className="small muted">{plainLabel(i.category)}</div>}
                      {i.description && <div className="small muted">{i.description}</div>}
                    </td>
                    <td>{i.unit}</td>
                    <td className="num-col">{n(i.received)}</td>
                    <td className="num-col">{n(i.issued)}</td>
                    <td className="num-col">
                      <strong>{n(i.onHand)}</strong>
                    </td>
                    <td>{i.lastMovement ? showDate(i.lastMovement) : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {can('islamic:disbursement:read') && (
        <Card title="Given out">
          {issuesQ.isPending ? (
            <Skeleton lines={4} />
          ) : issues.length === 0 ? (
            <p className="muted small">Nothing has been given out yet.</p>
          ) : (
            <div className="table-wrap stack">
              <table className="table">
                <thead>
                  <tr>
                    <th>Date</th>
                    <th>To</th>
                    <th>Items</th>
                    <th>Purpose</th>
                  </tr>
                </thead>
                <tbody>
                  {issues.map((s) => (
                    <tr key={s.id}>
                      <td>
                        {showDate(s.issueDate)}
                        <div className="small muted mono">{s.issueNo}</div>
                      </td>
                      <td>
                        <Badge tone={s.recipientType === 'cluster' ? 'info' : 'neutral'}>
                          {s.recipientType === 'cluster' ? 'Group' : 'Individual'}
                        </Badge>{' '}
                        {s.recipientType === 'cluster'
                          ? `${s.clusterName} (${(s.clusterSize ?? 0).toLocaleString('en-NG')} people)`
                          : s.beneficiaryName}
                        {s.location && <div className="small muted">{s.location}</div>}
                        {s.projectName && <div className="small muted">{s.projectName}</div>}
                      </td>
                      <td className="small">
                        {s.lines.map((l) => `${n(l.quantity)} ${l.unit} ${l.name}`).join(', ')}
                      </td>
                      <td className="small">{s.purpose}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      )}

      <AddItemModal open={adding} onClose={() => setAdding(false)} />
      <IssueModal open={issuing} onClose={() => setIssuing(false)} items={inStock} />
    </>
  );
}

function AddItemModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const toast = useToast();
  const qc = useQueryClient();
  const [name, setName] = useState('');
  const [unit, setUnit] = useState('pieces');
  const [category, setCategory] = useState('');
  const [description, setDescription] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      await api('/foundation/items', {
        method: 'POST',
        body: {
          name: name.trim(),
          unit: unit.trim(),
          category: category.trim() || undefined,
          description: description.trim() || undefined,
        },
      });
      await qc.invalidateQueries();
      toast('Item added to the list', 'success');
      setName('');
      setCategory('');
      setDescription('');
      onClose();
    } catch (err) {
      toast((err as Error).message, 'danger');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal open={open} onClose={onClose} title="Add an item">
      <form onSubmit={submit} className="stack-form">
        <p className="small muted" style={{ marginTop: 0 }}>
          Items are counted, never priced. The quantity grows when a donation of this item is
          recorded.
        </p>
        <div className="form-row">
          <TextField
            label="Item name"
            required
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. Rice (50kg bag)"
          />
          <TextField
            label="Unit of measure"
            required
            list="item-units"
            value={unit}
            onChange={(e) => setUnit(e.target.value)}
            hint="Bags, cartons, kg, litres…"
          />
          <datalist id="item-units">
            {STOCK_UNITS.map((u) => (
              <option key={u} value={u} />
            ))}
          </datalist>
        </div>
        <TextField
          label="Category (optional)"
          value={category}
          onChange={(e) => setCategory(e.target.value)}
          placeholder="Food, clothing, medical, building materials"
        />
        <TextField
          label="Description (optional)"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
        />
        <div className="actions" style={{ justifyContent: 'flex-end' }}>
          <Button type="button" variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" loading={busy}>
            Add item
          </Button>
        </div>
      </form>
    </Modal>
  );
}

interface IssueLine {
  key: number;
  itemId: string;
  quantity: string;
}

function IssueModal({
  open,
  onClose,
  items,
}: {
  open: boolean;
  onClose: () => void;
  items: StockItem[];
}) {
  const toast = useToast();
  const qc = useQueryClient();
  const { can, hasModule } = useSession();
  const bq = useApi<{ beneficiaries: BeneficiaryRow[] }>('/foundation/beneficiaries', undefined, {
    enabled: open,
  });
  const pq = useApi<{ projects: ProgrammeLite[] }>(
    '/projects',
    { limit: 200 },
    { enabled: open && hasModule('projects') && can('projects:project:read') },
  );
  const [type, setType] = useState<'individual' | 'cluster'>('cluster');
  const [beneficiaryId, setBeneficiaryId] = useState('');
  const [clusterName, setClusterName] = useState('');
  const [clusterSize, setClusterSize] = useState('');
  const [location, setLocation] = useState('');
  const [projectId, setProjectId] = useState('');
  const [date, setDate] = useState(today());
  const [purpose, setPurpose] = useState('');
  const [fundId, setFundId] = useState('');
  const [value, setValue] = useState('');
  const fq = useApi<FundsData>('/islamic/funds', undefined, {
    enabled: open && can('islamic:fund:read'),
  });
  const funds = (fq.data?.funds ?? []).filter((f) => f.posting === 'dedicated');
  const [lines, setLines] = useState<IssueLine[]>([{ key: 1, itemId: '', quantity: '' }]);
  const [busy, setBusy] = useState(false);

  const setLine = (key: number, patch: Partial<IssueLine>) =>
    setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)));
  const people = (bq.data?.beneficiaries ?? []).filter((b) => b.status === 'active');

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const chosen = lines.filter((l) => l.itemId && l.quantity.trim());
    if (chosen.length === 0) {
      toast('Choose at least one item and a quantity.', 'danger');
      return;
    }
    for (const l of chosen) {
      const it = items.find((i) => i.id === l.itemId);
      const q = Number(l.quantity);
      if (!it || !(q > 0)) {
        toast('Each quantity must be more than zero.', 'danger');
        return;
      }
      if (q > it.onHand) {
        toast(`Only ${n(it.onHand)} ${it.unit} of ${it.name} are on hand.`, 'danger');
        return;
      }
    }
    setBusy(true);
    try {
      const r = await api<{ issueNo: string }>('/foundation/item-issues', {
        method: 'POST',
        body: {
          recipientType: type,
          beneficiaryId: type === 'individual' ? beneficiaryId || undefined : undefined,
          clusterName: type === 'cluster' ? clusterName.trim() || undefined : undefined,
          clusterSize: type === 'cluster' && clusterSize ? Number(clusterSize) : undefined,
          location: location.trim() || undefined,
          projectId: projectId || undefined,
          issueDate: date,
          purpose: purpose.trim(),
          fundId: fundId || undefined,
          valueKobo: fundId ? (parseNairaToKobo(value) ?? 0n).toString() : undefined,
          lines: chosen.map((l) => ({ itemId: l.itemId, quantity: l.quantity.trim() })),
        },
      });
      await qc.invalidateQueries();
      toast(`Items given out as ${r.issueNo}`, 'success');
      setLines([{ key: Date.now(), itemId: '', quantity: '' }]);
      setPurpose('');
      setClusterName('');
      setClusterSize('');
      setLocation('');
      onClose();
    } catch (err) {
      toast((err as Error).message, 'danger');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal open={open} onClose={onClose} title="Give items out" wide>
      <form onSubmit={submit} className="stack-form">
        <SelectField
          label="Given to"
          value={type}
          onChange={(e) => setType(e.target.value as 'individual' | 'cluster')}
        >
          <option value="cluster">A group (a cluster: village, camp, school, mosque)</option>
          <option value="individual">One person (a registered beneficiary)</option>
        </SelectField>
        {type === 'individual' ? (
          <SelectField
            label="Beneficiary"
            required
            value={beneficiaryId}
            onChange={(e) => setBeneficiaryId(e.target.value)}
          >
            <option value="">Choose a beneficiary</option>
            {people.map((b) => (
              <option key={b.id} value={b.id}>
                {b.name}
              </option>
            ))}
          </SelectField>
        ) : (
          <div className="form-row">
            <TextField
              label="Name of the group"
              required
              value={clusterName}
              onChange={(e) => setClusterName(e.target.value)}
              placeholder="e.g. Kofar Mata IDP camp"
            />
            <TextField
              label="Number of people"
              required
              inputMode="numeric"
              value={clusterSize}
              onChange={(e) => setClusterSize(e.target.value.replace(/\D/g, ''))}
            />
          </div>
        )}
        <div className="form-row">
          <TextField
            label="Location (optional)"
            value={location}
            onChange={(e) => setLocation(e.target.value)}
          />
          <TextField
            label="Date given"
            type="date"
            required
            value={date}
            onChange={(e) => setDate(e.target.value)}
          />
        </div>
        {(pq.data?.projects ?? []).length > 0 && (
          <SelectField
            label="Programme (optional)"
            value={projectId}
            onChange={(e) => setProjectId(e.target.value)}
          >
            <option value="">Not for a programme</option>
            {(pq.data?.projects ?? []).map((p) => (
              <option key={p.id} value={p.id}>
                {p.code} · {p.name}
              </option>
            ))}
          </SelectField>
        )}
        <fieldset className="form-panel stack-form">
          <legend className="small muted">Items</legend>
          {lines.map((l) => {
            const it = items.find((i) => i.id === l.itemId);
            return (
              <div key={l.key} className="form-row">
                <SelectField
                  label="Item"
                  value={l.itemId}
                  onChange={(e) => setLine(l.key, { itemId: e.target.value })}
                >
                  <option value="">Choose an item</option>
                  {items.map((i) => (
                    <option key={i.id} value={i.id}>
                      {i.name} ({n(i.onHand)} {i.unit} on hand)
                    </option>
                  ))}
                </SelectField>
                <TextField
                  label={`Quantity${it ? ` (${it.unit})` : ''}`}
                  inputMode="decimal"
                  value={l.quantity}
                  onChange={(e) => setLine(l.key, { quantity: e.target.value })}
                />
              </div>
            );
          })}
          <Button
            type="button"
            variant="secondary"
            small
            onClick={() => setLines((ls) => [...ls, { key: Date.now(), itemId: '', quantity: '' }])}
          >
            Add another item
          </Button>
        </fieldset>
        <TextAreaField
          label="Purpose"
          required
          rows={2}
          value={purpose}
          onChange={(e) => setPurpose(e.target.value)}
          placeholder="e.g. Ramadan food distribution"
        />
        {funds.length > 0 && (
          <div className="form-row">
            <SelectField
              label="Fund the items belong to"
              value={fundId}
              onChange={(e) => setFundId(e.target.value)}
              hint="Only if they were given a value when they came in"
            >
              <option value="">They had no value recorded</option>
              {funds.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.name}
                </option>
              ))}
            </SelectField>
            {fundId && (
              <MoneyField
                label="What these items were worth"
                required
                value={value}
                onChange={(e) => setValue(e.target.value)}
              />
            )}
          </div>
        )}
        <div className="actions" style={{ justifyContent: 'flex-end' }}>
          <Button type="button" variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" loading={busy}>
            Give items out
          </Button>
        </div>
      </form>
    </Modal>
  );
}
