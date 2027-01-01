'use client';
import { methodName } from '@/components/payment-method-select';
import {
  Alert,
  Badge,
  Button,
  Card,
  formatNaira,
  Modal,
  Money,
  PageHead,
  parseNairaToKobo,
  SelectField,
  Skeleton,
  TextField,
  useToast,
} from '@barakah/ui';
import { ForeignPaid } from '@/components/currency-fields';
import { useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { use, useState } from 'react';
import { api, apiFile, saveFile } from '@/lib/api';
import { showDate } from '@/lib/invoice-form';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';
import type { InvoiceRow, Receipt } from '@/lib/types';
import { useSubmit } from '@/lib/use-submit';
import { whatsappUrl } from '@/lib/whatsapp';
import {
  AdjustmentModal,
  DocumentAdjustments,
  type NewAdjustment,
  useAdjustments,
} from '@/components/adjustments';
import { ActionForm, type FormAction } from '@/components/action-form';
import { CreditRefund } from '@/components/credit-refund';
import { ReceiptPrintButton } from '@/components/receipt-print';

export default function ReceiptPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const toast = useToast();
  const qc = useQueryClient();
  const { can } = useSession();
  const q = useApi<Receipt>(`/accounting/receipts/${id}`);
  const adjustments = useAdjustments({ receiptId: id });
  const [disputing, setDisputing] = useState<NewAdjustment | null>(null);
  const isReversed = q.data?.status === 'reversed';
  const hasLeft = q.data ? !isReversed && q.data.unallocated !== '0' : false;
  const open = useApi<{ invoices: InvoiceRow[] }>(
    '/accounting/invoices',
    { contactId: q.data?.contact.id, limit: 100 },
    {
      enabled:
        (hasLeft && can('accounting:payment:create')) ||
        (q.data?.status !== 'reversed' && can('accounting:payment:approve')),
    },
  );
  const [invoiceId, setInvoiceId] = useState('');
  const [amount, setAmount] = useState('');
  const [moving, setMoving] = useState<FormAction | null>(null);
  const [reverseOpen, setReverseOpen] = useState(false);
  const [reverseReason, setReverseReason] = useState('');
  const act = useSubmit();
  if (q.isPending) return <Skeleton lines={5} />;
  if (q.isError)
    return (
      <Alert tone="danger">
        {q.error.status === 404 ? 'That receipt was not found.' : q.error.message}
      </Alert>
    );
  const r = q.data;
  // the bank can only take back card and online money that it has already paid out
  const card = r.settlement
    ? r.settlement.channel !== 'virtual_account' && Boolean(r.settlement.number)
    : ['card', 'pos'].includes(r.method);
  const owing = (open.data?.invoices ?? []).filter((i) =>
    ['submitted', 'partially_paid', 'overdue'].includes(i.status),
  );
  const move = (from: Receipt['allocations'][number]): FormAction => ({
    title: `Move money off invoice ${from.invoice}`,
    intro: `${formatNaira(from.amount)} of this receipt is on invoice ${from.invoice}. What you move off is owed again there.`,
    path: `/accounting/receipts/${r.id}/move`,
    extra: { fromInvoiceId: from.invoiceId },
    submit: 'Move it',
    done: 'Receipt moved',
    fields: [
      {
        name: 'toInvoiceId',
        label: 'Move it to',
        kind: 'select',
        optional: true,
        hint: 'Choose None to keep the money as the customer’s credit.',
        options: owing
          .filter((i) => i.id !== from.invoiceId)
          .map((i) => ({ value: i.id, label: `${i.number}, owing ${formatNaira(i.outstanding)}` })),
      },
      {
        name: 'amount',
        label: 'Amount (₦)',
        kind: 'money',
        value: formatNaira(from.amount, { symbol: false }),
      },
      { name: 'reason', label: 'Reason', min: 3 },
    ],
  });
  const chosen = owing.find((i) => i.id === invoiceId);
  const kobo = parseNairaToKobo(amount);
  const max = chosen
    ? BigInt(chosen.outstanding) < BigInt(r.unallocated)
      ? BigInt(chosen.outstanding)
      : BigInt(r.unallocated)
    : 0n;
  const tooMuch = kobo !== null && kobo > max;
  const canExportReceipt = can('accounting:payment:export') || can('accounting:invoice:export');
  const receiptWhatsAppHref = whatsappUrl(
    r.contact.phone,
    [
      `Hello ${r.contact.name},`,
      `Payment Receipt ${r.number} (${showDate(r.date)})`,
      `Amount received: ${formatNaira(r.amount)} via ${methodName(r)}.`,
      r.allocations.length
        ? `Applied to: ${r.allocations.map((a) => `Invoice ${a.invoice}`).join(', ')}.`
        : 'Held as customer credit.',
    ].join('\n'),
  );
  return (
    <>
      <PageHead
        title={`Receipt ${r.number}`}
        sub={r.contact.name}
        actions={
          <>
            {isReversed && <Badge tone="danger">Reversed</Badge>}
            <ReceiptPrintButton receipt={r} />
            {canExportReceipt && (
              <>
                <Button
                  allowReadOnly
                  variant="secondary"
                  onClick={() =>
                    void act.run(async () => {
                      const f = await apiFile(`/accounting/receipts/${r.id}/pdf`);
                      saveFile(f.blob, f.fileName);
                    })
                  }
                >
                  Download PDF
                </Button>
                {!isReversed && (
                  <>
                    <Button
                      variant="secondary"
                      loading={act.pending}
                      onClick={() =>
                        void act.run(async () => {
                          const res = await api<{ sentTo: string }>(
                            `/accounting/receipts/${r.id}/send`,
                            {
                              method: 'POST',
                              body: {},
                            },
                          );
                          toast(`Receipt emailed to ${res.sentTo}`, 'success');
                        })
                      }
                    >
                      E-mail receipt
                    </Button>
                    <a
                      className="btn btn-secondary"
                      href={receiptWhatsAppHref}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      Send via WhatsApp
                    </a>
                  </>
                )}
              </>
            )}
            {!isReversed && card && can('accounting:payment:create') && (
              <Button
                variant="secondary"
                onClick={() =>
                  setDisputing({
                    kind: 'chargeback_opened',
                    max: r.amount,
                    about: { receiptId: r.id },
                  })
                }
              >
                Record a dispute
              </Button>
            )}
            {!isReversed && can('accounting:payment:approve') && (
              <Button
                variant="danger"
                onClick={() => {
                  setReverseReason('');
                  setReverseOpen(true);
                }}
              >
                Reverse receipt
              </Button>
            )}
          </>
        }
      />
      {isReversed && (
        <Alert tone="warning">
          <strong>This receipt has been reversed</strong>
          {r.reversedAt ? ` on ${showDate(r.reversedAt)}` : ''}
          {r.reversedBy ? ` by ${r.reversedBy}` : ''}.
          {r.reversalReason ? ` Reason: ${r.reversalReason}` : ''} Its journal entry has been
          reversed in the ledger and any linked invoice balances have been restored.
        </Alert>
      )}
      <section className="approval-summary" aria-label="Summary">
        <div>
          <span className="muted small">Amount received</span>
          <strong className="approval-big">
            <Money kobo={r.amount} />
          </strong>
          {r.foreign && <ForeignPaid f={r.foreign} />}
        </div>
        <div>
          <span className="muted small">Customer</span>
          <strong>
            <Link className="link" href={`/accounting/customers/${r.contact.id}`}>
              {r.contact.name}
            </Link>
          </strong>
        </div>
        <div>
          <span className="muted small">Date</span>
          <strong>{showDate(r.date)}</strong>
        </div>
        {r.salesPerson && (
          <div>
            <span className="muted small">Sales person</span>
            <strong>{r.salesPerson.name}</strong>
          </div>
        )}
        <div>
          <span className="muted small">Paid into</span>
          <strong>
            {r.settlement?.channel === 'virtual_account'
              ? 'Virtual account'
              : r.settlement
                ? r.settlement.number
                  ? `Paid out ${showDate(r.settlement.date!)}`
                  : 'Waiting to be paid out'
                : (r.bank?.name ?? 'Cash')}
          </strong>
          {r.settlement?.number && <span className="muted small">{r.settlement.number}</span>}
        </div>
        <div>
          <span className="muted small">Paid by</span>
          <strong>{methodName(r)}</strong>
          {r.reference && <span className="muted small">{r.reference}</span>}
        </div>
        <div>
          <span className="muted small">Not yet applied to an invoice</span>
          <strong data-testid="unapplied">
            <Money kobo={r.unallocated} />
          </strong>
        </div>
      </section>
      <Card title="Applied to">
        {r.allocations.length === 0 && (
          <p className="muted small">Not applied to any invoice yet.</p>
        )}
        {r.allocations.length > 0 && (
          <ul className="list">
            {r.allocations.map((a) => (
              <li key={a.invoiceId}>
                <Link className="link" href={`/accounting/invoices/${a.invoiceId}`}>
                  Invoice {a.invoice}
                </Link>
                <span style={{ display: 'inline-flex', gap: 8, alignItems: 'center' }}>
                  <Money kobo={a.amount} />
                  {!isReversed && !r.foreign && can('accounting:payment:approve') && (
                    <Button
                      small
                      variant="ghost"
                      aria-label={`Move money off invoice ${a.invoice}`}
                      onClick={() => setMoving(move(a))}
                    >
                      Move
                    </Button>
                  )}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Card>
      {hasLeft && can('accounting:payment:create') && (
        <Card title="Use what is left on an invoice">
          {owing.length === 0 ? (
            <p className="muted">
              {open.isPending
                ? 'Looking for unpaid invoices…'
                : `${r.contact.name} has no unpaid invoices at the moment. The money stays here as their credit.`}
            </p>
          ) : (
            <>
              <div className="form-grid">
                <SelectField
                  label="Invoice"
                  value={invoiceId}
                  onChange={(e) => {
                    setInvoiceId(e.target.value);
                    const i = owing.find((x) => x.id === e.target.value);
                    if (i)
                      setAmount(
                        formatNaira(
                          BigInt(i.outstanding) < BigInt(r.unallocated)
                            ? i.outstanding
                            : r.unallocated,
                          { symbol: false },
                        ),
                      );
                  }}
                >
                  <option value="">Choose an invoice…</option>
                  {owing.map((i) => (
                    <option key={i.id} value={i.id}>
                      {i.number} · owing {formatNaira(i.outstanding)}
                    </option>
                  ))}
                </SelectField>
                <TextField
                  label="Amount (₦)"
                  inputMode="decimal"
                  value={amount}
                  onChange={(e) => setAmount(e.target.value)}
                  error={tooMuch ? `Not more than ${formatNaira(max.toString())}.` : undefined}
                />
              </div>
              <Button
                loading={act.pending}
                disabled={!chosen || kobo === null || kobo <= 0n || tooMuch}
                onClick={() =>
                  void act.run(async () => {
                    await api(`/accounting/receipts/${r.id}/apply`, {
                      method: 'POST',
                      body: { allocations: [{ invoiceId, amount: kobo!.toString() }] },
                    });
                    await qc.invalidateQueries();
                    setInvoiceId('');
                    setAmount('');
                    toast('Applied to the invoice');
                  })
                }
              >
                Apply
              </Button>
            </>
          )}
        </Card>
      )}
      <DocumentAdjustments rows={adjustments.data?.adjustments ?? []} />
      {moving && <ActionForm action={moving} onClose={() => setMoving(null)} />}
      {disputing && <AdjustmentModal of={disputing} onClose={() => setDisputing(null)} />}
      {!isReversed && (
        <CreditRefund
          sourceType="receipt"
          sourceId={r.id}
          left={r.unallocated}
          party={r.contact.name}
        />
      )}
      <Modal
        open={reverseOpen}
        onClose={() => setReverseOpen(false)}
        title={`Reverse receipt ${r.number}`}
      >
        <div className="stack">
          <p className="small muted">
            This keeps <strong>{r.number}</strong> in your history as reversed, posts a reversing
            journal entry in your books, and restores the unpaid balance on any invoice it settled.
          </p>
          <TextField
            label="Reason for reversal"
            value={reverseReason}
            onChange={(e) => setReverseReason(e.target.value)}
            placeholder="e.g. Duplicate payment entry"
            required
          />
          <div className="actions" style={{ justifyContent: 'flex-end' }}>
            <Button variant="ghost" onClick={() => setReverseOpen(false)}>
              Keep receipt
            </Button>
            <Button
              variant="danger"
              loading={act.pending}
              disabled={reverseReason.trim().length < 2}
              onClick={() =>
                void act.run(async () => {
                  await api(`/accounting/receipts/${r.id}/reverse`, {
                    method: 'POST',
                    body: { reason: reverseReason.trim() },
                  });
                  await qc.invalidateQueries();
                  setReverseOpen(false);
                  toast('Receipt reversed and ledger updated', 'success');
                })
              }
            >
              Confirm reversal
            </Button>
          </div>
        </div>
      </Modal>
    </>
  );
}
