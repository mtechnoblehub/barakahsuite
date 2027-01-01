'use client';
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
  SelectField,
  Skeleton,
  Stat,
  TextAreaField,
  TextField,
  parseNairaToKobo,
  useToast,
} from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useState } from 'react';
import { api } from '@/lib/api';
import { lagosToday, showDate } from '@/lib/invoice-form';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';

interface UnidentifiedReceipt {
  id: string;
  number: string;
  date: string;
  amountKobo: string;
  bankAccountId: string | null;
  bankName: string;
  reference: string | null;
  description: string;
  ownerId: string | null;
  ownerName: string | null;
  status: 'open' | 'reclassified';
  ageDays: number;
  entryId: string;
  reclassifiedContactName: string | null;
  reclassifiedAccountLabel: string | null;
  reclassificationNote: string | null;
}

interface UnidentifiedResponse {
  receipts: UnidentifiedReceipt[];
  openTotalKobo: string;
  glSuspenseBalanceKobo: string;
  people: Array<{ id: string; name: string }>;
}

export default function UnidentifiedReceiptsPage() {
  const { can } = useSession();
  const toast = useToast();
  const qc = useQueryClient();
  const allowed = can('accounting:payment:read');

  const [createOpen, setCreateOpen] = useState(false);
  const [reclassTarget, setReclassTarget] = useState<UnidentifiedReceipt | null>(null);
  const [busy, setBusy] = useState(false);

  // Create form state
  const [date, setDate] = useState(lagosToday());
  const [amount, setAmount] = useState('');
  const [bankAccountId, setBankAccountId] = useState('');
  const [reference, setReference] = useState('');
  const [description, setDescription] = useState('');
  const [ownerId, setOwnerId] = useState('');

  // Reclassify form state
  const [reclassDate, setReclassDate] = useState(lagosToday());
  const [targetType, setTargetType] = useState<'customer_ar' | 'account'>('customer_ar');
  const [contactId, setContactId] = useState('');
  const [accountId, setAccountId] = useState('');
  const [note, setNote] = useState('');

  const q = useApi<UnidentifiedResponse>('/accounting/treasury/unidentified-receipts', undefined, {
    enabled: allowed,
  });
  const banksQ = useApi<{ bankAccounts: Array<{ id: string; name: string }> }>(
    '/accounting/bank-accounts',
    undefined,
    { enabled: allowed },
  );
  const customersQ = useApi<{ contacts: Array<{ id: string; name: string }> }>(
    '/accounting/contacts?kind=customer',
    undefined,
    { enabled: Boolean(reclassTarget) && targetType === 'customer_ar' },
  );
  const accountsQ = useApi<{ accounts: Array<{ id: string; code: string; name: string }> }>(
    '/accounting/reports/ledger-accounts',
    undefined,
    { enabled: Boolean(reclassTarget) && targetType === 'account' },
  );

  if (!allowed) {
    return <Alert tone="warning">You do not have permission to view unidentified receipts.</Alert>;
  }

  async function handleCreate(e: FormEvent) {
    e.preventDefault();
    const kobo = parseNairaToKobo(amount);
    if (!kobo || kobo <= 0n) {
      toast('Enter a valid amount greater than zero', 'danger');
      return;
    }
    setBusy(true);
    try {
      await api('/accounting/treasury/unidentified-receipts', {
        method: 'POST',
        body: {
          date,
          amountKobo: kobo.toString(),
          bankAccountId: bankAccountId || undefined,
          reference: reference.trim() || undefined,
          description: description.trim(),
          ownerId: ownerId || undefined,
        },
      });
      toast('Unidentified receipt recorded in suspense (2604)', 'success');
      setCreateOpen(false);
      setAmount('');
      setReference('');
      setDescription('');
      await qc.invalidateQueries();
    } catch (err) {
      toast((err as Error).message, 'danger');
    } finally {
      setBusy(false);
    }
  }

  async function handleReclassify(e: FormEvent) {
    e.preventDefault();
    if (!reclassTarget) return;
    setBusy(true);
    try {
      await api(`/accounting/treasury/unidentified-receipts/${reclassTarget.id}/reclassify`, {
        method: 'POST',
        body: {
          date: reclassDate,
          targetType,
          contactId: targetType === 'customer_ar' ? contactId : undefined,
          accountId: targetType === 'account' ? accountId : undefined,
          note: note.trim(),
        },
      });
      toast('Receipt reclassified out of suspense without duplicate cash posting', 'success');
      setReclassTarget(null);
      setNote('');
      await qc.invalidateQueries();
    } catch (err) {
      toast((err as Error).message, 'danger');
    } finally {
      setBusy(false);
    }
  }

  const openItems = (q.data?.receipts ?? []).filter((r) => r.status === 'open');

  return (
    <>
      <PageHead
        title="Unidentified Receipts (2604)"
        sub="Hold unidentified bank/cash inflows in suspense liability (TX013) until party ownership is verified and reclassified (TX014)."
        actions={
          can('accounting:payment:create') ? (
            <Button small onClick={() => setCreateOpen(true)}>
              Record unidentified receipt
            </Button>
          ) : undefined
        }
      />

      {q.isPending ? (
        <Skeleton lines={5} />
      ) : q.isError ? (
        <Alert tone="danger">{q.error.message}</Alert>
      ) : (
        <>
          <div className="stats stack">
            <Stat icon="clock" label="Open suspense items" value={String(openItems.length)} />
            <Stat
              icon="receipt"
              label="Open register total"
              value={<Money kobo={q.data.openTotalKobo} />}
            />
            <Stat
              icon="landmark"
              label="GL 2604 suspense balance"
              value={<Money kobo={q.data.glSuspenseBalanceKobo} />}
            />
          </div>

          <Card title="Suspense register">
            {q.data.receipts.length === 0 ? (
              <EmptyState title="No unidentified receipts">
                Record any bank inflow whose sender is not yet known so it never inflates revenue.
              </EmptyState>
            ) : (
              <div className="table-wrap" tabIndex={0}>
                <table className="table">
                  <thead>
                    <tr>
                      <th>Number</th>
                      <th>Date</th>
                      <th>Bank</th>
                      <th>Description</th>
                      <th>Owner</th>
                      <th>Age</th>
                      <th className="num-col">Amount</th>
                      <th>Status</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {q.data.receipts.map((r) => (
                      <tr key={r.id}>
                        <td>
                          <strong>{r.number}</strong>
                          {r.reference && <div className="muted small">{r.reference}</div>}
                        </td>
                        <td>{showDate(r.date)}</td>
                        <td>{r.bankName}</td>
                        <td>
                          {r.description}
                          {r.reclassificationNote && (
                            <div className="muted small">
                              Reclassified to{' '}
                              {r.reclassifiedContactName ?? r.reclassifiedAccountLabel}:{' '}
                              {r.reclassificationNote}
                            </div>
                          )}
                        </td>
                        <td>{r.ownerName ?? 'Unassigned'}</td>
                        <td>{r.status === 'open' ? `${r.ageDays}d` : '—'}</td>
                        <td className="num-col">
                          <Money kobo={r.amountKobo} />
                        </td>
                        <td>
                          <Badge tone={r.status === 'open' ? 'warning' : 'success'}>
                            {r.status === 'open' ? 'Open' : 'Reclassified'}
                          </Badge>
                        </td>
                        <td>
                          {r.status === 'open' && can('accounting:payment:approve') && (
                            <Button
                              small
                              variant="secondary"
                              onClick={() => {
                                setReclassTarget(r);
                                setReclassDate(lagosToday());
                                setTargetType('customer_ar');
                                setContactId('');
                                setAccountId('');
                                setNote('');
                              }}
                            >
                              Reclassify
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
        </>
      )}

      <Modal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        title="Record Unidentified Receipt (TX013)"
      >
        <form onSubmit={handleCreate} style={{ display: 'grid', gap: 12 }}>
          <TextField
            label="Date received"
            type="date"
            required
            value={date}
            onChange={(e) => setDate(e.target.value)}
          />
          <MoneyField
            label="Amount"
            required
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
          />
          <SelectField
            label="Bank account"
            value={bankAccountId}
            onChange={(e) => setBankAccountId(e.target.value)}
          >
            <option value="">Default bank account</option>
            {(banksQ.data?.bankAccounts ?? []).map((b) => (
              <option key={b.id} value={b.id}>
                {b.name}
              </option>
            ))}
          </SelectField>
          <TextField
            label="Bank reference"
            value={reference}
            onChange={(e) => setReference(e.target.value)}
          />
          <TextAreaField
            label="Bank narration / description"
            required
            rows={2}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
          />
          <SelectField
            label="Investigating owner"
            value={ownerId}
            onChange={(e) => setOwnerId(e.target.value)}
          >
            <option value="">Unassigned</option>
            {(q.data?.people ?? []).map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </SelectField>
          <div className="actions" style={{ justifyContent: 'flex-end' }}>
            <Button type="button" variant="secondary" onClick={() => setCreateOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" loading={busy}>
              Post to suspense (2604)
            </Button>
          </div>
        </form>
      </Modal>

      <Modal
        open={Boolean(reclassTarget)}
        onClose={() => setReclassTarget(null)}
        title={`Reclassify ${reclassTarget?.number ?? ''} (TX014)`}
      >
        <form onSubmit={handleReclassify} style={{ display: 'grid', gap: 12 }}>
          <TextField
            label="Reclassification date"
            type="date"
            required
            value={reclassDate}
            onChange={(e) => setReclassDate(e.target.value)}
          />
          <SelectField
            label="Reclassify to"
            value={targetType}
            onChange={(e) => setTargetType(e.target.value as 'customer_ar' | 'account')}
          >
            <option value="customer_ar">Customer Receivable (1201 AR Control)</option>
            <option value="account">Specific GL Account</option>
          </SelectField>
          {targetType === 'customer_ar' ? (
            <SelectField
              label="Customer"
              required
              value={contactId}
              onChange={(e) => setContactId(e.target.value)}
            >
              <option value="">Select customer…</option>
              {(customersQ.data?.contacts ?? []).map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </SelectField>
          ) : (
            <SelectField
              label="Target GL account"
              required
              value={accountId}
              onChange={(e) => setAccountId(e.target.value)}
            >
              <option value="">Select account…</option>
              {(accountsQ.data?.accounts ?? []).map((a) => (
                <option key={a.id} value={a.id}>
                  {a.code} · {a.name}
                </option>
              ))}
            </SelectField>
          )}
          <TextAreaField
            label="Evidence / reclassification reason"
            required
            rows={2}
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
          <div className="actions" style={{ justifyContent: 'flex-end' }}>
            <Button type="button" variant="secondary" onClick={() => setReclassTarget(null)}>
              Cancel
            </Button>
            <Button type="submit" loading={busy}>
              Reclassify
            </Button>
          </div>
        </form>
      </Modal>
    </>
  );
}
