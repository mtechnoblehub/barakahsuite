'use client';
import {
  Alert,
  Badge,
  Button,
  Card,
  Modal,
  Money,
  parseNairaToKobo,
  SelectField,
  TextField,
  useToast,
} from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { type FormEvent, useState } from 'react';
import { BankSelect } from '@/components/bank-select';
import { api } from '@/lib/api';
import { lagosToday, showDate } from '@/lib/invoice-form';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';
import type { InvoiceRow } from '@/lib/types';
import { useSubmit } from '@/lib/use-submit';

interface ExternalCommissionRow {
  id: string;
  number: string;
  payeeName: string;
  payeePhone: string | null;
  invoiceId: string;
  invoiceNumber: string;
  amountKobo: string;
  date: string;
  method: string;
  notes: string | null;
}

export function ExternalCommissionsCard() {
  const { can } = useSession();
  const toast = useToast();
  const qc = useQueryClient();
  const submit = useSubmit();

  const canRead = can('accounting:expense:read');
  const canCreate = can('accounting:expense:create');

  const q = useApi<{ commissions: ExternalCommissionRow[] }>(
    '/accounting/external-commissions',
    undefined,
    { enabled: canRead },
  );
  const invQ = useApi<{ invoices: InvoiceRow[] }>(
    '/accounting/invoices',
    { limit: 100 },
    { enabled: canCreate },
  );

  const [open, setOpen] = useState(false);
  const [payeeName, setPayeeName] = useState('');
  const [payeePhone, setPayeePhone] = useState('');
  const [invoiceId, setInvoiceId] = useState('');
  const [amount, setAmount] = useState('');
  const [date, setDate] = useState(lagosToday());
  const [method, setMethod] = useState('bank_transfer');
  const [bankId, setBankId] = useState('');
  const [notes, setNotes] = useState('');

  if (!canRead) return null;

  const save = (e: FormEvent) => {
    e.preventDefault();
    const kobo = parseNairaToKobo(amount);
    if (!payeeName.trim() || !invoiceId || kobo === null || kobo <= 0n) return;
    void submit.run(async () => {
      await api('/accounting/external-commissions', {
        method: 'POST',
        body: {
          payeeName: payeeName.trim(),
          payeePhone: payeePhone.trim() || undefined,
          invoiceId,
          amountKobo: kobo.toString(),
          paymentDate: date,
          method,
          ...(method !== 'cash' && bankId ? { bankAccountId: bankId } : {}),
          notes: notes.trim() || undefined,
        },
      });
      toast('External commission recorded as an expense');
      setOpen(false);
      setPayeeName('');
      setPayeePhone('');
      setInvoiceId('');
      setAmount('');
      setNotes('');
      await qc.invalidateQueries();
    });
  };

  return (
    <Card title="External person commissions (attached to invoice)">
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          gap: 12,
          flexWrap: 'wrap',
          marginBottom: 12,
        }}
      >
        <p className="muted small" style={{ margin: 0 }}>
          Record commission paid to someone not on the system. It must be attached to a specific
          sales invoice and posts directly as an Expense.
        </p>
        {canCreate && (
          <Button type="button" small variant="primary" onClick={() => setOpen(true)}>
            + Record external commission
          </Button>
        )}
      </div>

      {q.data && q.data.commissions.length > 0 ? (
        <div className="table-wrap stack">
          <table className="table">
            <thead>
              <tr>
                <th>Ref</th>
                <th>Payee</th>
                <th>Invoice</th>
                <th>Date</th>
                <th className="num-col">Amount</th>
              </tr>
            </thead>
            <tbody>
              {q.data.commissions.map((c) => (
                <tr key={c.id}>
                  <td>{c.number}</td>
                  <td>
                    <strong>{c.payeeName}</strong>
                    {c.payeePhone && <div className="muted small">{c.payeePhone}</div>}
                  </td>
                  <td>
                    <Link className="link" href={`/accounting/invoices/${c.invoiceId}`}>
                      {c.invoiceNumber}
                    </Link>{' '}
                    <Badge tone="neutral">Expense</Badge>
                  </td>
                  <td>{showDate(c.date)}</td>
                  <td className="num-col">
                    <Money kobo={c.amountKobo} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="muted small" style={{ margin: 0 }}>
          No external commissions recorded yet.
        </p>
      )}

      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title="Record commission for external person"
      >
        {submit.message && <Alert tone="danger">{submit.message}</Alert>}
        <form onSubmit={save}>
          <div className="form-grid">
            <TextField
              label="Person's name (not on system)"
              value={payeeName}
              onChange={(e) => setPayeeName(e.target.value)}
              required
            />
            <TextField
              label="Phone (optional)"
              value={payeePhone}
              onChange={(e) => setPayeePhone(e.target.value)}
            />
            <SelectField
              label="Attached invoice"
              value={invoiceId}
              onChange={(e) => setInvoiceId(e.target.value)}
              required
              hint="Required for people not on the system."
            >
              <option value="">Choose an invoice…</option>
              {(invQ.data?.invoices ?? []).map((inv) => (
                <option key={inv.id} value={inv.id}>
                  {inv.number ?? 'Draft'} — {inv.contact.name}
                </option>
              ))}
            </SelectField>
            <TextField
              label="Commission amount (₦)"
              inputMode="decimal"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              required
            />
            <BankSelect
              label="Paid from"
              method={method}
              value={bankId}
              onChange={setBankId}
              onMethod={setMethod}
            />
            <TextField
              label="Payment date"
              type="date"
              value={date}
              onChange={(e) => setDate(e.target.value)}
              required
            />
            <div className="full">
              <TextField
                label="Notes (optional)"
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
              />
            </div>
          </div>
          <div className="modal-actions">
            <Button type="button" variant="secondary" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" loading={submit.pending}>
              Save as expense
            </Button>
          </div>
        </form>
      </Modal>
    </Card>
  );
}
