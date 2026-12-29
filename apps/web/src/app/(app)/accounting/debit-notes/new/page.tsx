'use client';
import {
  Alert,
  Button,
  Card,
  formatNaira,
  Icon,
  PageHead,
  Skeleton,
  TextAreaField,
  TextField,
  useToast,
} from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { type FormEvent, Suspense, useState } from 'react';
import { VatToggle } from '@/components/vat-toggle';
import { api } from '@/lib/api';
import { blankLine, type FormLine, lagosToday, previewTotals } from '@/lib/invoice-form';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';
import type { Invoice } from '@/lib/types';
import { useSubmit } from '@/lib/use-submit';

function NewDebitNote() {
  const { can } = useSession();
  const invoiceId = useSearchParams().get('invoiceId') ?? '';
  const router = useRouter();
  const toast = useToast();
  const qc = useQueryClient();
  const s = useSubmit();
  const allowed = can('accounting:invoice:create');
  const inv = useApi<Invoice>(`/accounting/invoices/${invoiceId}`, undefined, {
    enabled: allowed && Boolean(invoiceId),
  });
  const [lines, setLines] = useState<FormLine[]>(() => [blankLine()]);
  const [date, setDate] = useState(lagosToday());
  const [dueDate, setDueDate] = useState('');
  const [reason, setReason] = useState('');
  const [tried, setTried] = useState(false);
  if (!allowed)
    return (
      <Alert tone="warning">
        You do not have permission to make debit notes. Ask the owner or an administrator.
      </Alert>
    );
  if (!invoiceId)
    return <Alert tone="warning">Open an issued invoice and choose “Debit note”.</Alert>;
  if (inv.isPending) return <Skeleton lines={4} />;
  if (inv.isError) return <Alert tone="danger">{inv.error.message}</Alert>;
  const i = inv.data;
  const { checks, totals, allValid } = previewTotals(lines);
  const early = date < i.issueDate;
  const dueEarly = dueDate !== '' && dueDate < date;
  const patch = (key: string, p: Partial<FormLine>) =>
    setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...p } : l)));
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setTried(true);
    if (!allValid || early || dueEarly || reason.trim().length < 3) return;
    void s.run(async () => {
      const made = await api<Invoice>('/accounting/debit-notes', {
        method: 'POST',
        body: {
          invoiceId,
          issueDate: date,
          ...(dueDate ? { dueDate } : {}),
          reason: reason.trim(),
          lines: checks.map((c) => c.payload!),
        },
      });
      await qc.invalidateQueries();
      toast('Debit note saved as a draft');
      router.push(`/accounting/invoices/${made.id}`);
    });
  };
  return (
    <>
      <PageHead
        title="Debit note"
        sub={`An extra charge to ${i.contact.name}, on top of invoice ${i.number}. The invoice itself does not change.`}
      />
      <Card>
        <form onSubmit={submit} noValidate>
          <div className="table-wrap" tabIndex={0} role="region" aria-label="Extra charges">
            <table className="table doc-lines">
              <caption className="visually-hidden">Extra charges</caption>
              <thead>
                <tr>
                  <th>Description</th>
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
                {lines.map((l, n) => {
                  const c = checks[n]!;
                  return (
                    <tr key={l.key}>
                      <td style={{ minInlineSize: 200 }}>
                        <input
                          className="input"
                          aria-label={`Description, line ${n + 1}`}
                          placeholder="What is the charge for?"
                          value={l.description}
                          onChange={(e) => patch(l.key, { description: e.target.value })}
                          aria-invalid={(tried && !c.ok) || undefined}
                        />
                        {tried && !c.ok && (
                          <small role="alert" style={{ color: 'var(--danger-text)' }}>
                            {c.problem}
                          </small>
                        )}
                      </td>
                      <td>
                        <input
                          className="input"
                          inputMode="decimal"
                          aria-label={`Quantity, line ${n + 1}`}
                          value={l.quantity}
                          onChange={(e) => patch(l.key, { quantity: e.target.value })}
                          style={{ inlineSize: 80 }}
                        />
                      </td>
                      <td>
                        <input
                          className="input"
                          inputMode="decimal"
                          aria-label={`Price, line ${n + 1}`}
                          value={l.unitPrice}
                          onChange={(e) => patch(l.key, { unitPrice: e.target.value })}
                          style={{ inlineSize: 120 }}
                        />
                      </td>
                      <td>
                        <VatToggle
                          label={`VAT, line ${n + 1}`}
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
                          aria-label={`Remove line ${n + 1}`}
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
            <strong aria-live="polite">Total: {formatNaira(totals.total)}</strong>
          </div>
          <div className="form-grid">
            <TextField
              label="Date"
              type="date"
              value={date}
              onChange={(e) => setDate(e.target.value)}
              error={early ? 'This is before the invoice.' : undefined}
              required
            />
            <TextField
              label="Due date"
              type="date"
              value={dueDate}
              onChange={(e) => setDueDate(e.target.value)}
              hint="Leave blank to use the customer’s payment terms."
              error={dueEarly ? 'This is before the date of the debit note.' : undefined}
            />
          </div>
          <TextAreaField
            label="Reason"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            maxLength={500}
            hint="Printed on the debit note."
            error={tried && reason.trim().length < 3 ? 'Say why you are charging more.' : undefined}
            required
          />
          <div className="form-actions submit-first">
            <Button type="submit" loading={s.pending}>
              Save debit note
            </Button>
            <Link className="btn btn-ghost" href={`/accounting/invoices/${i.id}`}>
              Cancel
            </Link>
          </div>
        </form>
      </Card>
    </>
  );
}

export default function NewDebitNotePage() {
  return (
    <Suspense fallback={null}>
      <NewDebitNote />
    </Suspense>
  );
}
