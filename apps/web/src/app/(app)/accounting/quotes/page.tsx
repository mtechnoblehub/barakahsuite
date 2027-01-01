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
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { type FormEvent, useState } from 'react';
import { api } from '@/lib/api';
import { lagosToday, showDate } from '@/lib/invoice-form';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';

interface Quote {
  id: string;
  number: string;
  kind: 'quote' | 'proforma';
  contactId: string;
  contactName: string;
  issueDate: string;
  validUntil: string;
  currency: string;
  subtotalKobo: string;
  taxKobo: string;
  totalKobo: string;
  notes: string | null;
  status: 'draft' | 'sent' | 'accepted' | 'converted' | 'cancelled';
  convertedInvoiceId: string | null;
}

interface LineDraft {
  description: string;
  quantity: string;
  unitPrice: string;
  taxRateBp: number;
}

const STATUS_TONE: Record<Quote['status'], 'neutral' | 'info' | 'success' | 'warning' | 'danger'> =
  {
    draft: 'neutral',
    sent: 'info',
    accepted: 'success',
    converted: 'success',
    cancelled: 'danger',
  };

export default function QuotesPage() {
  const { can } = useSession();
  const toast = useToast();
  const qc = useQueryClient();
  const router = useRouter();
  const allowed = can('accounting:invoice:read');
  const canCreate = can('accounting:invoice:create');

  const [createOpen, setCreateOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [kind, setKind] = useState<'quote' | 'proforma'>('quote');
  const [contactId, setContactId] = useState('');
  const [issueDate, setIssueDate] = useState(lagosToday());
  const [validUntil, setValidUntil] = useState(lagosToday());
  const [notes, setNotes] = useState('');
  const [lines, setLines] = useState<LineDraft[]>([
    { description: '', quantity: '1', unitPrice: '', taxRateBp: 750 },
  ]);

  const q = useApi<{ quotes: Quote[] }>('/accounting/quotes', undefined, { enabled: allowed });
  const customersQ = useApi<{ contacts: Array<{ id: string; name: string }> }>(
    '/accounting/contacts?kind=customer',
    undefined,
    { enabled: createOpen },
  );

  if (!allowed) {
    return <Alert tone="warning">You do not have permission to view quotes and proforma.</Alert>;
  }

  async function handleCreate(e: FormEvent) {
    e.preventDefault();
    if (!contactId) {
      toast('Select a customer', 'danger');
      return;
    }
    const parsedLines = lines.map((l) => {
      const kobo = parseNairaToKobo(l.unitPrice);
      return {
        description: l.description.trim(),
        quantity: l.quantity.trim() || '1',
        unitPrice: kobo ? kobo.toString() : '0',
        taxRateBp: l.taxRateBp,
      };
    });
    if (parsedLines.some((l) => !l.description || BigInt(l.unitPrice) <= 0n)) {
      toast('Each line needs a description and unit price greater than zero', 'danger');
      return;
    }
    setBusy(true);
    try {
      await api('/accounting/quotes', {
        method: 'POST',
        body: {
          kind,
          contactId,
          issueDate,
          validUntil,
          currency: 'NGN',
          notes: notes.trim() || undefined,
          lines: parsedLines,
        },
      });
      toast(
        `${kind === 'proforma' ? 'Proforma invoice' : 'Quote'} created (non-posting)`,
        'success',
      );
      setCreateOpen(false);
      setNotes('');
      setLines([{ description: '', quantity: '1', unitPrice: '', taxRateBp: 750 }]);
      await qc.invalidateQueries();
    } catch (err) {
      toast((err as Error).message, 'danger');
    } finally {
      setBusy(false);
    }
  }

  async function updateStatus(id: string, status: 'sent' | 'accepted' | 'cancelled') {
    setBusy(true);
    try {
      await api(`/accounting/quotes/${id}/status`, { method: 'PATCH', body: { status } });
      toast(`Marked as ${status}`, 'success');
      await qc.invalidateQueries();
    } catch (err) {
      toast((err as Error).message, 'danger');
    } finally {
      setBusy(false);
    }
  }

  async function convert(id: string) {
    setBusy(true);
    try {
      const res = await api<{ invoiceId: string }>(`/accounting/quotes/${id}/convert`, {
        method: 'POST',
        body: {},
      });
      toast('Converted to draft sales invoice', 'success');
      await qc.invalidateQueries();
      router.push(`/accounting/invoices/${res.invoiceId}`);
    } catch (err) {
      toast((err as Error).message, 'danger');
    } finally {
      setBusy(false);
    }
  }

  const quotes = q.data?.quotes ?? [];
  const openQuotes = quotes.filter((x) => x.status !== 'converted' && x.status !== 'cancelled');
  const openValue = openQuotes.reduce((acc, x) => acc + BigInt(x.totalKobo), 0n);

  return (
    <>
      <PageHead
        title="Quotes & proforma"
        sub="Non-posting customer quotes and proforma invoices (TX206). Convert to a draft sales invoice when accepted."
        actions={
          canCreate ? (
            <Button onClick={() => setCreateOpen(true)}>New quote / proforma</Button>
          ) : undefined
        }
      />

      <div className="stats">
        <Stat
          label="Open quotes & proforma"
          icon="file-text"
          value={openQuotes.length}
          hint="Zero impact on the general ledger"
        />
        <Stat
          label="Open pipeline value"
          icon="wallet"
          value={<Money kobo={openValue.toString()} />}
          hint="Draft, sent, and accepted"
        />
        <Stat
          label="Converted to invoices"
          icon="circle-check"
          value={quotes.filter((x) => x.status === 'converted').length}
          hint="Now tracked in sales invoices"
        />
      </div>

      {q.isPending ? (
        <Skeleton lines={5} />
      ) : q.isError ? (
        <Alert tone="danger">{q.error.message}</Alert>
      ) : quotes.length === 0 ? (
        <EmptyState title="No quotes or proforma invoices yet">
          Create a non-posting quote or proforma invoice for a customer, then convert it to a real
          invoice once approved.
        </EmptyState>
      ) : (
        <Card>
          <div className="table-wrap" tabIndex={0} role="region" aria-label="Quotes and proforma">
            <table className="table">
              <thead>
                <tr>
                  <th>Number</th>
                  <th>Type</th>
                  <th>Customer</th>
                  <th>Issue date</th>
                  <th>Valid until</th>
                  <th className="num-col">Total</th>
                  <th>Status</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {quotes.map((item) => (
                  <tr key={item.id}>
                    <td>
                      <strong>{item.number}</strong>
                    </td>
                    <td>{item.kind === 'proforma' ? 'Proforma' : 'Quote'}</td>
                    <td>{item.contactName}</td>
                    <td>{showDate(item.issueDate)}</td>
                    <td>{showDate(item.validUntil)}</td>
                    <td className="num-col">
                      <Money kobo={item.totalKobo} />
                    </td>
                    <td>
                      <Badge tone={STATUS_TONE[item.status]}>{item.status}</Badge>
                    </td>
                    <td>
                      <div className="actions">
                        {item.convertedInvoiceId ? (
                          <Link
                            className="link"
                            href={`/accounting/invoices/${item.convertedInvoiceId}`}
                          >
                            View invoice
                          </Link>
                        ) : (
                          canCreate &&
                          item.status !== 'cancelled' && (
                            <>
                              {item.status === 'draft' && (
                                <Button
                                  small
                                  variant="ghost"
                                  disabled={busy}
                                  onClick={() => void updateStatus(item.id, 'sent')}
                                >
                                  Mark sent
                                </Button>
                              )}
                              {(item.status === 'draft' || item.status === 'sent') && (
                                <Button
                                  small
                                  variant="secondary"
                                  disabled={busy}
                                  onClick={() => void updateStatus(item.id, 'accepted')}
                                >
                                  Accept
                                </Button>
                              )}
                              <Button small disabled={busy} onClick={() => void convert(item.id)}>
                                Convert to invoice
                              </Button>
                            </>
                          )
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      <Modal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        title="New quote or proforma invoice"
      >
        <form className="stack" onSubmit={(e) => void handleCreate(e)}>
          <div className="form-grid">
            <SelectField
              label="Document type"
              value={kind}
              onChange={(e) => setKind(e.target.value as 'quote' | 'proforma')}
            >
              <option value="quote">Quote (QTE-)</option>
              <option value="proforma">Proforma invoice (PRF-)</option>
            </SelectField>
            <SelectField
              label="Customer"
              value={contactId}
              onChange={(e) => setContactId(e.target.value)}
              required
            >
              <option value="">Select customer…</option>
              {(customersQ.data?.contacts ?? []).map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </SelectField>
            <TextField
              label="Issue date"
              type="date"
              value={issueDate}
              onChange={(e) => setIssueDate(e.target.value)}
              required
            />
            <TextField
              label="Valid until"
              type="date"
              value={validUntil}
              onChange={(e) => setValidUntil(e.target.value)}
              required
            />
          </div>

          {lines.map((line, idx) => (
            <div className="form-grid" key={idx}>
              <TextField
                label="Description"
                value={line.description}
                onChange={(e) =>
                  setLines((prev) =>
                    prev.map((x, i) => (i === idx ? { ...x, description: e.target.value } : x)),
                  )
                }
                required
              />
              <TextField
                label="Qty"
                value={line.quantity}
                onChange={(e) =>
                  setLines((prev) =>
                    prev.map((x, i) => (i === idx ? { ...x, quantity: e.target.value } : x)),
                  )
                }
                required
              />
              <MoneyField
                label="Unit price (₦)"
                value={line.unitPrice}
                onChange={(e) =>
                  setLines((prev) =>
                    prev.map((x, i) => (i === idx ? { ...x, unitPrice: e.target.value } : x)),
                  )
                }
                required
              />
              <SelectField
                label="VAT"
                value={String(line.taxRateBp)}
                onChange={(e) =>
                  setLines((prev) =>
                    prev.map((x, i) =>
                      i === idx ? { ...x, taxRateBp: Number(e.target.value) } : x,
                    ),
                  )
                }
              >
                <option value="750">7.5% VAT</option>
                <option value="0">0% / Exempt</option>
              </SelectField>
            </div>
          ))}

          <div className="actions">
            <Button
              type="button"
              variant="ghost"
              small
              onClick={() =>
                setLines((prev) => [
                  ...prev,
                  { description: '', quantity: '1', unitPrice: '', taxRateBp: 750 },
                ])
              }
            >
              + Add line
            </Button>
          </div>

          <TextAreaField
            label="Notes"
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            placeholder="Delivery terms, validity, or bank details"
          />

          <div className="modal-actions">
            <Button type="button" variant="ghost" onClick={() => setCreateOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" loading={busy}>
              Save {kind === 'proforma' ? 'proforma' : 'quote'}
            </Button>
          </div>
        </form>
      </Modal>
    </>
  );
}
