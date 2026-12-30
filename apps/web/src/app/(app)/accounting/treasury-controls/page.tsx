'use client';
import {
  Alert,
  Badge,
  Button,
  Card,
  EmptyState,
  Modal,
  Money,
  PageHead,
  Skeleton,
  useToast,
} from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { ActionForm, type FormAction, reverseAction } from '@/components/action-form';
import { api } from '@/lib/api';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';
import { useSubmit } from '@/lib/use-submit';

interface TreasuryExtrasResponse {
  transitTransfers: Array<{
    id: string;
    number: string;
    sourceBankName: string;
    destinationBankName: string;
    dispatchDate: string;
    receivedDate: string | null;
    amountKobo: string;
    reference: string | null;
    status: 'in_transit' | 'received' | 'cancelled';
  }>;
  arApOffsets: Array<{
    id: string;
    number: string;
    contactName: string;
    date: string;
    amountKobo: string;
    agreementRef: string;
    status: 'posted' | 'reversed';
  }>;
}

interface BankAccountOption {
  id: string;
  name: string;
}

interface ContactOption {
  id: string;
  name: string;
  isCustomer?: boolean;
  isSupplier?: boolean;
}

const today = () => new Date().toISOString().slice(0, 10);

export default function TreasuryControlsPage() {
  const { can } = useSession();
  const toast = useToast();
  const qc = useQueryClient();
  const submit = useSubmit();

  const allowed = can('accounting:payment:read');
  const canCreate = can('accounting:payment:create');
  const canApprove = can('accounting:payment:approve');
  const [action, setAction] = useState<FormAction | null>(null);

  const q = useApi<TreasuryExtrasResponse>('/accounting/treasury/extras', undefined, {
    enabled: allowed,
  });
  const banksQ = useApi<{ accounts: BankAccountOption[] }>('/accounting/bank-accounts', undefined, {
    enabled: canCreate,
  });
  const contactsQ = useApi<{ contacts: ContactOption[] }>('/accounting/contacts', undefined, {
    enabled: canApprove,
  });

  const [showTransit, setShowTransit] = useState(false);
  const [srcBank, setSrcBank] = useState('');
  const [dstBank, setDstBank] = useState('');
  const [tDate, setTDate] = useState(today());
  const [tAmount, setTAmount] = useState('');
  const [tRef, setTRef] = useState('');

  const [showOffset, setShowOffset] = useState(false);
  const [contactId, setContactId] = useState('');
  const [oDate, setODate] = useState(today());
  const [oAmount, setOAmount] = useState('');
  const [agreementRef, setAgreementRef] = useState('');

  if (!allowed) {
    return <Alert tone="warning">You do not have permission to view treasury controls.</Alert>;
  }

  const dualContacts = (contactsQ.data?.contacts ?? []).filter((c) => c.isCustomer && c.isSupplier);

  return (
    <>
      <PageHead
        title="Cash-in-transit & AR/AP set-off"
        sub="Track bank-to-bank transfers through Cash-in-Transit clearing (TX041–TX042) and execute legally-authorised AR/AP set-offs for dual customer/supplier parties (TX028)."
        actions={
          <div className="actions">
            {canCreate && (
              <Button variant="primary" onClick={() => setShowTransit(true)}>
                Dispatch transit transfer
              </Button>
            )}
            {canApprove && (
              <Button variant="secondary" onClick={() => setShowOffset(true)}>
                Record AR/AP offset
              </Button>
            )}
          </div>
        }
      />

      {q.isPending ? (
        <Skeleton lines={5} />
      ) : q.isError ? (
        <Alert tone="danger">{q.error.message}</Alert>
      ) : (
        <div className="stack">
          <Card title="Cash transfers in transit (1107)">
            {q.data.transitTransfers.length === 0 ? (
              <EmptyState title="No transfers in transit">
                Dispatch a transfer between two owned bank accounts to hold it in 1107 Cash in
                transit until funds settle in the destination bank.
              </EmptyState>
            ) : (
              <div className="table-wrap" tabIndex={0} role="region" aria-label="Transit transfers">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Number</th>
                      <th>Route</th>
                      <th>Dates</th>
                      <th className="num-col">Amount</th>
                      <th>Status</th>
                      <th>
                        <span className="visually-hidden">Actions</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {q.data.transitTransfers.map((t) => (
                      <tr key={t.id}>
                        <td>
                          <strong>{t.number}</strong>
                          {t.reference && <div className="muted small">{t.reference}</div>}
                        </td>
                        <td>
                          {t.sourceBankName} → {t.destinationBankName}
                        </td>
                        <td className="small">
                          <div>Sent: {t.dispatchDate}</div>
                          {t.receivedDate && (
                            <div className="muted">Received: {t.receivedDate}</div>
                          )}
                        </td>
                        <td className="num-col">
                          <Money kobo={t.amountKobo} />
                        </td>
                        <td>
                          <Badge
                            tone={
                              t.status === 'received'
                                ? 'success'
                                : t.status === 'in_transit'
                                  ? 'warning'
                                  : 'neutral'
                            }
                          >
                            {t.status}
                          </Badge>
                        </td>
                        <td>
                          {t.status === 'in_transit' && canApprove && (
                            <Button
                              small
                              variant="primary"
                              loading={submit.pending}
                              onClick={() =>
                                void submit.run(async () => {
                                  await api(
                                    `/accounting/treasury/transit-transfers/${t.id}/receive`,
                                    {
                                      method: 'POST',
                                      body: { date: today() },
                                    },
                                  );
                                  await qc.invalidateQueries();
                                  toast(`${t.number} marked received`, 'success');
                                })
                              }
                            >
                              Confirm receipt
                            </Button>
                          )}
                          {t.status === 'in_transit' && canApprove && (
                            <Button
                              small
                              variant="ghost"
                              onClick={() =>
                                setAction({
                                  ...reverseAction(
                                    `Cancel ${t.number}`,
                                    `/accounting/treasury/transit-transfers/${t.id}/cancel`,
                                    `The money goes back to ${t.sourceBankName}.`,
                                    `${t.number} cancelled`,
                                  ),
                                  submit: 'Cancel transfer',
                                })
                              }
                            >
                              Cancel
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

          <Card title="Legally-permitted AR/AP set-offs (TX028)">
            {q.data.arApOffsets.length === 0 ? (
              <p className="muted small">
                No AR/AP offsets posted yet. Offsets require a dual customer/supplier contact and a
                written set-off agreement reference.
              </p>
            ) : (
              <div className="table-wrap" tabIndex={0} role="region" aria-label="AR/AP offsets">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Number</th>
                      <th>Date</th>
                      <th>Party</th>
                      <th>Agreement reference</th>
                      <th className="num-col">Amount</th>
                      <th>Status</th>
                      <th>
                        <span className="visually-hidden">Action</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {q.data.arApOffsets.map((o) => (
                      <tr key={o.id}>
                        <td>
                          <strong>{o.number}</strong>
                        </td>
                        <td>{o.date}</td>
                        <td>{o.contactName}</td>
                        <td className="small">{o.agreementRef}</td>
                        <td className="num-col">
                          <Money kobo={o.amountKobo} />
                        </td>
                        <td>
                          <Badge tone={o.status === 'posted' ? 'success' : 'neutral'}>
                            {o.status}
                          </Badge>
                        </td>
                        <td>
                          {o.status === 'posted' && canApprove && (
                            <Button
                              small
                              variant="ghost"
                              onClick={() =>
                                setAction(
                                  reverseAction(
                                    `Reverse ${o.number}`,
                                    `/accounting/treasury/ar-ap-offsets/${o.id}/reverse`,
                                    `What ${o.contactName} owes, and what you owe them, are both restored.`,
                                    `${o.number} reversed`,
                                  ),
                                )
                              }
                            >
                              Reverse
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
        </div>
      )}

      {showTransit && (
        <Modal open title="Dispatch cash transfer in transit" onClose={() => setShowTransit(false)}>
          <form
            className="stack"
            onSubmit={(e) => {
              e.preventDefault();
              void submit.run(async () => {
                await api('/accounting/treasury/transit-transfers', {
                  method: 'POST',
                  body: {
                    sourceBankId: srcBank,
                    destinationBankId: dstBank,
                    date: tDate,
                    amountKobo: String(Math.round((Number(tAmount) || 0) * 100)),
                    reference: tRef.trim() || undefined,
                  },
                });
                await qc.invalidateQueries();
                setShowTransit(false);
                setTAmount('');
                toast('Transfer dispatched to Cash in Transit', 'success');
              });
            }}
          >
            {submit.message && <Alert tone="danger">{submit.message}</Alert>}
            <label className="field" htmlFor="ct-src">
              <span>Source bank account</span>
              <select
                id="ct-src"
                className="input"
                required
                value={srcBank}
                onChange={(e) => setSrcBank(e.target.value)}
              >
                <option value="">Choose source bank</option>
                {(banksQ.data?.accounts ?? []).map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="field" htmlFor="ct-dst">
              <span>Destination bank account</span>
              <select
                id="ct-dst"
                className="input"
                required
                value={dstBank}
                onChange={(e) => setDstBank(e.target.value)}
              >
                <option value="">Choose destination bank</option>
                {(banksQ.data?.accounts ?? []).map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                  </option>
                ))}
              </select>
            </label>
            <div className="row" style={{ gap: '0.75rem' }}>
              <label className="field" htmlFor="ct-amt">
                <span>Amount (₦)</span>
                <input
                  id="ct-amt"
                  className="input"
                  type="number"
                  required
                  min="0.01"
                  step="0.01"
                  value={tAmount}
                  onChange={(e) => setTAmount(e.target.value)}
                />
              </label>
              <label className="field" htmlFor="ct-date">
                <span>Dispatch date</span>
                <input
                  id="ct-date"
                  className="input"
                  type="date"
                  required
                  value={tDate}
                  onChange={(e) => setTDate(e.target.value)}
                />
              </label>
            </div>
            <label className="field" htmlFor="ct-ref">
              <span>Reference (optional)</span>
              <input
                id="ct-ref"
                className="input"
                value={tRef}
                onChange={(e) => setTRef(e.target.value)}
              />
            </label>
            <div className="actions">
              <Button type="button" variant="secondary" onClick={() => setShowTransit(false)}>
                Cancel
              </Button>
              <Button type="submit" variant="primary" loading={submit.pending}>
                Dispatch transfer
              </Button>
            </div>
          </form>
        </Modal>
      )}

      {showOffset && (
        <Modal open title="Record AR/AP set-off" onClose={() => setShowOffset(false)}>
          <form
            className="stack"
            onSubmit={(e) => {
              e.preventDefault();
              void submit.run(async () => {
                await api('/accounting/treasury/ar-ap-offsets', {
                  method: 'POST',
                  body: {
                    contactId,
                    date: oDate,
                    amountKobo: String(Math.round((Number(oAmount) || 0) * 100)),
                    agreementRef: agreementRef.trim(),
                  },
                });
                await qc.invalidateQueries();
                setShowOffset(false);
                setOAmount('');
                setAgreementRef('');
                toast('AR/AP set-off posted', 'success');
              });
            }}
          >
            {submit.message && <Alert tone="danger">{submit.message}</Alert>}
            <label className="field" htmlFor="off-party">
              <span>Dual customer/supplier party</span>
              <select
                id="off-party"
                className="input"
                required
                value={contactId}
                onChange={(e) => setContactId(e.target.value)}
              >
                <option value="">Choose party</option>
                {dualContacts.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </label>
            <div className="row" style={{ gap: '0.75rem' }}>
              <label className="field" htmlFor="off-amt">
                <span>Offset amount (₦)</span>
                <input
                  id="off-amt"
                  className="input"
                  type="number"
                  required
                  min="0.01"
                  step="0.01"
                  value={oAmount}
                  onChange={(e) => setOAmount(e.target.value)}
                />
              </label>
              <label className="field" htmlFor="off-date">
                <span>Date</span>
                <input
                  id="off-date"
                  className="input"
                  type="date"
                  required
                  value={oDate}
                  onChange={(e) => setODate(e.target.value)}
                />
              </label>
            </div>
            <label className="field" htmlFor="off-ref">
              <span>Written agreement reference</span>
              <input
                id="off-ref"
                className="input"
                required
                minLength={3}
                value={agreementRef}
                onChange={(e) => setAgreementRef(e.target.value)}
                placeholder="e.g. SETOFF-AGR-2026-04"
              />
            </label>
            <div className="actions">
              <Button type="button" variant="secondary" onClick={() => setShowOffset(false)}>
                Cancel
              </Button>
              <Button type="submit" variant="primary" loading={submit.pending}>
                Post offset
              </Button>
            </div>
          </form>
        </Modal>
      )}
      {action && <ActionForm key={action.path} action={action} onClose={() => setAction(null)} />}
    </>
  );
}
