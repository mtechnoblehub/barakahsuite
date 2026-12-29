'use client';
import {
  Badge,
  Button,
  Card,
  formatNaira,
  Modal,
  Money,
  parseNairaToKobo,
  TextField,
  useToast,
} from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { BankSelect } from '@/components/bank-select';
import { api } from '@/lib/api';
import { lagosToday, showDate } from '@/lib/invoice-form';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';
import { useSubmit } from '@/lib/use-submit';

interface Refund {
  id: string;
  number: string;
  date: string;
  amount: string;
  status: 'posted' | 'reversed';
}

/** Credit left on a receipt, credit note or supplier payment: give it back as money, and what was given back so far. */
export function CreditRefund({
  sourceType,
  sourceId,
  left,
  party,
}: {
  sourceType: 'receipt' | 'credit_note' | 'payment' | 'supplier_credit_note';
  sourceId: string;
  /** kobo not yet used */
  left: string;
  party: string;
}) {
  const { can } = useSession();
  const qc = useQueryClient();
  const toast = useToast();
  const act = useSubmit();
  const fromSupplier = sourceType === 'payment' || sourceType === 'supplier_credit_note';
  const list = useApi<{ refunds: Refund[] }>(
    '/accounting/refunds',
    { sourceType, sourceId },
    { enabled: can('accounting:payment:read') },
  );
  const [open, setOpen] = useState(false);
  const [undo, setUndo] = useState<Refund | null>(null);
  const [reason, setReason] = useState('');
  const [amount, setAmount] = useState('');
  const [method, setMethod] = useState('bank_transfer');
  const [bankId, setBankId] = useState('');
  const [date, setDate] = useState(lagosToday());
  const [reference, setReference] = useState('');
  const kobo = parseNairaToKobo(amount);
  const tooMuch = kobo !== null && kobo > BigInt(left);
  const refunds = list.data?.refunds ?? [];
  const mayRefund = can('accounting:payment:approve');
  const hasCredit = BigInt(left) > 0n;
  if (!refunds.length && !(hasCredit && mayRefund)) return null;

  const save = () =>
    void act.run(async () => {
      await api('/accounting/refunds', {
        method: 'POST',
        body: {
          sourceType,
          sourceId,
          date,
          amount: kobo!.toString(),
          method,
          ...(method !== 'cash' && bankId ? { bankAccountId: bankId } : {}),
          ...(reference.trim() ? { reference: reference.trim() } : {}),
        },
      });
      await qc.invalidateQueries();
      setOpen(false);
      toast('Refund recorded', 'success');
    });
  const reverse = () =>
    void act.run(async () => {
      await api(`/accounting/refunds/${undo!.id}/reverse`, {
        method: 'POST',
        body: { reason: reason.trim() },
      });
      await qc.invalidateQueries();
      setUndo(null);
      toast('Refund reversed', 'success');
    });

  return (
    <Card title="Refunds">
      {refunds.length > 0 && (
        <ul className="list">
          {refunds.map((r) => (
            <li key={r.id}>
              <span>
                {r.number} · {showDate(r.date)}{' '}
                {r.status === 'reversed' && <Badge tone="neutral">Reversed</Badge>}
              </span>
              <span style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                <Money kobo={r.amount} />
                {r.status === 'posted' && mayRefund && (
                  <Button
                    small
                    variant="ghost"
                    onClick={() => {
                      setReason('');
                      setUndo(r);
                    }}
                  >
                    Reverse
                  </Button>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}
      {hasCredit && mayRefund && (
        <>
          <p className="muted small">
            {fromSupplier
              ? `${party} still holds ${formatNaira(left)} of your money.`
              : `You still hold ${formatNaira(left)} of ${party}'s money.`}
          </p>
          <Button
            variant="secondary"
            onClick={() => {
              setAmount(formatNaira(left, { symbol: false }));
              setOpen(true);
            }}
          >
            {fromSupplier ? 'Record money returned' : 'Refund customer'}
          </Button>
        </>
      )}
      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title={fromSupplier ? `Money returned by ${party}` : `Refund ${party}`}
      >
        <div className="stack">
          <TextField
            label="Amount (₦)"
            inputMode="decimal"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            error={tooMuch ? `Not more than ${formatNaira(left)}.` : undefined}
            required
          />
          <BankSelect
            label={fromSupplier ? 'Paid into' : 'Paid from'}
            method={method}
            value={bankId}
            onChange={setBankId}
            onMethod={setMethod}
          />
          <TextField
            label="Date"
            type="date"
            value={date}
            onChange={(e) => setDate(e.target.value)}
            required
          />
          <TextField
            label="Reference"
            value={reference}
            onChange={(e) => setReference(e.target.value)}
            hint="Optional."
          />
          <div className="actions" style={{ justifyContent: 'flex-end' }}>
            <Button variant="ghost" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button
              loading={act.pending}
              disabled={kobo === null || kobo <= 0n || tooMuch || !date}
              onClick={save}
            >
              Record refund
            </Button>
          </div>
        </div>
      </Modal>
      <ReasonModal
        open={undo !== null}
        title={`Reverse refund ${undo?.number ?? ''}`}
        text="Use this when the refund was recorded by mistake. The credit becomes available again."
        reason={reason}
        onReason={setReason}
        onClose={() => setUndo(null)}
        onConfirm={reverse}
        pending={act.pending}
      />
    </Card>
  );
}

/** Asks why before something recorded is reversed or cancelled. */
export function ReasonModal({
  open,
  title,
  text,
  reason,
  onReason,
  onClose,
  onConfirm,
  pending,
  confirmLabel = 'Confirm reversal',
  minLength = 2,
}: {
  open: boolean;
  title: string;
  text: string;
  reason: string;
  onReason: (v: string) => void;
  onClose: () => void;
  onConfirm: () => void;
  pending: boolean;
  confirmLabel?: string;
  minLength?: number;
}) {
  return (
    <Modal open={open} onClose={onClose} title={title}>
      <div className="stack">
        <p className="small muted">{text}</p>
        <TextField
          label="Reason"
          value={reason}
          onChange={(e) => onReason(e.target.value)}
          required
        />
        <div className="actions" style={{ justifyContent: 'flex-end' }}>
          <Button variant="ghost" onClick={onClose}>
            Close
          </Button>
          <Button
            variant="danger"
            loading={pending}
            disabled={reason.trim().length < minLength}
            onClick={onConfirm}
          >
            {confirmLabel}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
