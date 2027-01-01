'use client';
import { methodName } from '@/components/payment-method-select';
import {
  Alert,
  Button,
  buttonClass,
  Card,
  formatNaira,
  Modal,
  Money,
  PageHead,
  Skeleton,
  StatusBadge,
  TextField,
  useToast,
} from '@barakah/ui';
import { ForeignPaid } from '@/components/currency-fields';
import { useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { use, useState } from 'react';
import { InlineApproveButton } from '@/components/approval-actions';
import { ApprovalTrail } from '@/components/approval-trail';
import { Attachments } from '@/components/attachments';
import { CreditRefund } from '@/components/credit-refund';
import { UseCredit } from '@/components/use-credit';
import { ApprovalBanner } from '@/components/approval-banner';
import { api, apiFile, saveFile } from '@/lib/api';
import { showDate } from '@/lib/invoice-form';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';
import type { SupplierPayment } from '@/lib/types';
import { useSubmit } from '@/lib/use-submit';

export default function PaymentPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const toast = useToast();
  const qc = useQueryClient();
  const { can } = useSession();
  const q = useApi<SupplierPayment>(`/accounting/supplier-payments/${id}`);
  const act = useSubmit();
  const [reverseOpen, setReverseOpen] = useState(false);
  const [reason, setReason] = useState('');
  if (q.isPending) return <Skeleton lines={5} />;
  if (q.isError)
    return (
      <Alert tone="danger">
        {q.error.status === 404 ? 'That payment was not found.' : q.error.message}
      </Alert>
    );
  const p = q.data;
  const posted = p.status === 'posted';
  const reversed = p.status === 'reversed';
  const draft = !posted && !reversed;
  const waiting = draft && p.approval !== 'approved';
  return (
    <>
      <PageHead
        title={p.number ? `Payment ${p.number}` : 'Draft payment'}
        sub={p.contact.name}
        actions={
          <>
            <StatusBadge
              status={posted ? 'paid' : reversed ? 'reversed' : (p.approval ?? 'draft')}
            />
            {waiting && p.workflowId && <InlineApproveButton workflowId={p.workflowId} />}
            {p.workflowId && draft && (
              <Link className={buttonClass('secondary')} href={`/approvals/${p.workflowId}`}>
                {waiting ? 'Open approval request' : 'See approval'}
              </Link>
            )}
            {draft && p.approval === 'approved' && can('accounting:payment:create') && (
              <Button
                loading={act.pending}
                onClick={() =>
                  void act.run(async () => {
                    await api(`/accounting/supplier-payments/${p.id}/post`, {
                      method: 'POST',
                      body: {},
                    });
                    await qc.invalidateQueries();
                    toast('Payment made');
                  })
                }
              >
                Make payment
              </Button>
            )}
            {posted && (
              <Button
                allowReadOnly
                variant="secondary"
                loading={act.pending}
                onClick={() =>
                  void act.run(async () => {
                    const f = await apiFile(`/accounting/supplier-payments/${p.id}/remittance.pdf`);
                    saveFile(f.blob, f.fileName);
                  })
                }
              >
                Remittance PDF
              </Button>
            )}
            {posted && can('accounting:payment:approve') && (
              <Button
                variant="secondary"
                onClick={() => {
                  setReason('');
                  setReverseOpen(true);
                }}
              >
                Reverse payment
              </Button>
            )}
          </>
        }
      />
      {reversed && (
        <Alert tone="warning">
          Reversed{p.reversedAt ? ` on ${showDate(p.reversedAt.slice(0, 10))}` : ''}
          {p.reversedBy ? ` by ${p.reversedBy}` : ''}
          {p.reversalReason ? `: ${p.reversalReason}` : ''}
        </Alert>
      )}
      {waiting && <ApprovalBanner approval={p.approval} />}
      <section className="approval-summary" aria-label="Summary">
        <div>
          <span className="muted small">Amount</span>
          <strong className="approval-big">
            <Money kobo={p.amount} />
          </strong>
          {p.foreign && <ForeignPaid f={p.foreign} />}
        </div>
        {p.wht && p.wht !== '0' && (
          <div>
            <span className="muted small">Withholding tax kept back</span>
            <strong>
              <Money kobo={p.wht} />
            </strong>
            <span className="muted small">
              Supplier receives {formatNaira((BigInt(p.amount) - BigInt(p.wht)).toString())}
            </span>
          </div>
        )}
        <div>
          <span className="muted small">Supplier</span>
          <strong>
            <Link className="link" href={`/accounting/suppliers/${p.contact.id}`}>
              {p.contact.name}
            </Link>
          </strong>
        </div>
        <div>
          <span className="muted small">Date</span>
          <strong>{showDate(p.date)}</strong>
        </div>
        {p.expenseAccount && (
          <div>
            <span className="muted small">Paid for</span>
            <strong>{p.expenseAccount.name}</strong>
          </div>
        )}
        <div>
          <span className="muted small">Paid from</span>
          <strong>{p.bank?.name ?? 'Cash'}</strong>
        </div>
        <div>
          <span className="muted small">Method</span>
          <strong>{methodName(p)}</strong>
          {p.reference && <span className="muted small">{p.reference}</span>}
        </div>
        {posted && (
          <div>
            <span className="muted small">Not yet applied to a bill</span>
            <strong>
              <Money kobo={p.unallocated} />
            </strong>
          </div>
        )}
      </section>
      {!p.expenseAccount && (
        <Card title="Applied to">
          {reversed && (
            <p className="muted small">
              This payment was reversed, so the bills it settled are owed again.
            </p>
          )}
          {draft && <p className="muted small">Bills are settled once the payment is made.</p>}
          {posted && p.allocations.length === 0 && (
            <p className="muted small">Not applied to any bill yet.</p>
          )}
          {posted && p.allocations.length > 0 && (
            <ul className="list">
              {p.allocations.map((a) => (
                <li key={a.billId}>
                  <Link className="link" href={`/accounting/bills/${a.billId}`}>
                    Bill {a.bill ?? ''}
                  </Link>
                  <Money kobo={a.amount} />
                </li>
              ))}
            </ul>
          )}
        </Card>
      )}
      {posted && !p.expenseAccount && !p.foreign && (
        <UseCredit source="payment" id={p.id} left={p.unallocated} party={p.contact} />
      )}
      {posted && !p.expenseAccount && (
        <CreditRefund
          sourceType="payment"
          sourceId={p.id}
          left={p.unallocated}
          party={p.contact.name}
        />
      )}
      <Attachments type="supplier_payment" id={p.id} canAdd={can('accounting:payment:create')} />
      <ApprovalTrail workflowId={p.workflowId} />
      <Modal
        open={reverseOpen}
        onClose={() => setReverseOpen(false)}
        title={`Reverse payment ${p.number}`}
      >
        <div className="stack">
          <p className="small muted">
            Use this when the money came back or the payment was wrong. <strong>{p.number}</strong>{' '}
            stays in your history as reversed, an opposite entry is posted in your books, and any
            bill it settled is owed again.
          </p>
          <TextField
            label="Reason for reversal"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="e.g. Returned by the bank"
            required
          />
          <div className="actions" style={{ justifyContent: 'flex-end' }}>
            <Button variant="ghost" onClick={() => setReverseOpen(false)}>
              Keep payment
            </Button>
            <Button
              variant="danger"
              loading={act.pending}
              disabled={reason.trim().length < 3}
              onClick={() =>
                void act.run(async () => {
                  await api(`/accounting/supplier-payments/${p.id}/reverse`, {
                    method: 'POST',
                    body: { reason: reason.trim() },
                  });
                  await qc.invalidateQueries();
                  setReverseOpen(false);
                  toast('Payment reversed and books updated', 'success');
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
