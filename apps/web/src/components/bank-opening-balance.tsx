'use client';
import {
  Alert,
  Button,
  Card,
  Modal,
  parseNairaToKobo,
  TextAreaField,
  TextField,
  useToast,
} from '@barakah/ui';
import {
  AccountCurrencyProvider,
  Amount,
  RateField,
  useAccountMoney,
} from '@/components/currency-fields';
import { useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useState } from 'react';
import { api, ApiError } from '@/lib/api';
import { lagosToday, showDate } from '@/lib/invoice-form';
import { useApi } from '@/lib/queries';
import { useSubmit } from '@/lib/use-submit';
import { SignedTextField } from '@/components/signed-input';

interface Opening {
  amount: string;
  date: string | null;
  corrections: Array<{
    from: { amount: string; date: string | null };
    to: { amount: string; date: string };
    reason: string;
    by: string | null;
    at: string;
  }>;
}

const nairaText = (kobo: string) => {
  const k = BigInt(kobo);
  const neg = k < 0n;
  const abs = neg ? -k : k;
  const whole = (abs / 100n).toString();
  const cents = (abs % 100n).toString().padStart(2, '0');
  return `${neg ? '-' : ''}${whole}${cents === '00' ? '' : `.${cents}`}`;
};

/**
 * A bank account's opening balance, and a way to correct it. A correction reverses the opening entry in force and
 * posts the new one, so the books keep both; every correction is listed with who made it and why.
 */
export function BankOpeningBalance({
  accountId,
  canEdit,
  currency = 'NGN',
}: {
  accountId: string;
  canEdit: boolean;
  currency?: string;
}) {
  const q = useApi<Opening>(`/accounting/bank-accounts/${accountId}/opening-balance`);
  const [open, setOpen] = useState(false);
  if (!q.data) return null;
  const o = q.data;
  return (
    <AccountCurrencyProvider currency={currency}>
      <Card title="Opening balance">
        <p style={{ margin: 0 }}>
          <strong>
            <Amount kobo={o.amount} />
          </strong>
          {o.date ? <span className="muted"> on {showDate(o.date)}</span> : null}
          {BigInt(o.amount) < 0n && <span className="muted"> (overdrawn)</span>}
        </p>
        <p className="muted small">
          What the account held on the day you started recording it in Barakah Suite.
        </p>
        {canEdit && (
          <div className="actions">
            <Button variant="secondary" small onClick={() => setOpen(true)}>
              Correct opening balance
            </Button>
          </div>
        )}
        {o.corrections.length > 0 && (
          <details>
            <summary className="small">
              Corrected {o.corrections.length} time{o.corrections.length === 1 ? '' : 's'}
            </summary>
            <ul className="small" style={{ paddingInlineStart: 18 }}>
              {o.corrections.map((c) => (
                <li key={c.at}>
                  <Amount kobo={c.from.amount} /> to <Amount kobo={c.to.amount} /> on{' '}
                  {showDate(c.to.date)}
                  {c.by ? `, by ${c.by}` : ''}, {showDate(c.at.slice(0, 10))}. {c.reason}
                </li>
              ))}
            </ul>
          </details>
        )}
        <Modal open={open} onClose={() => setOpen(false)} title="Correct the opening balance">
          {open && <CorrectForm accountId={accountId} current={o} onDone={() => setOpen(false)} />}
        </Modal>
      </Card>
    </AccountCurrencyProvider>
  );
}

function CorrectForm({
  accountId,
  current,
  onDone,
}: {
  accountId: string;
  current: Opening;
  onDone: () => void;
}) {
  const toast = useToast();
  const qc = useQueryClient();
  const s = useSubmit();
  const money = useAccountMoney();
  const [rate, setRate] = useState('');
  const [amount, setAmount] = useState(nairaText(current.amount));
  const [date, setDate] = useState(current.date ?? lagosToday());
  const [reason, setReason] = useState('');
  const kobo = amount.trim() ? parseNairaToKobo(amount, { allowNegative: true }) : 0n;
  const field = (p: string) => (s.error instanceof ApiError ? s.error.field(p) : undefined);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (kobo === null) return;
    void s.run(async () => {
      await api(`/accounting/bank-accounts/${accountId}/opening-balance`, {
        method: 'PUT',
        body: {
          amount: kobo.toString(),
          date,
          reason: reason.trim(),
          ...(rate.trim() ? { rate: rate.trim() } : {}),
        },
      });
      await qc.invalidateQueries();
      toast('Opening balance corrected');
      onDone();
    });
  };
  return (
    <form onSubmit={submit} noValidate style={{ display: 'grid', gap: 12 }}>
      <p className="muted small" style={{ margin: 0 }}>
        The current opening entry is reversed and the new amount is posted, so your books show both.
        Put a minus sign in front if the account was overdrawn; 0 removes the opening balance.
      </p>
      <SignedTextField
        label={`Opening balance (${money.symbol.trim()})`}
        value={amount}
        onChange={setAmount}
        error={kobo === null ? 'Enter an amount, such as 125,000.50' : field('amount')}
      />
      <TextField
        label="As of"
        type="date"
        max={lagosToday()}
        value={date}
        onChange={(e) => setDate(e.target.value)}
        error={field('date')}
      />
      <RateField code={money.code} value={rate} onChange={setRate} />
      <TextAreaField
        label="Reason"
        rows={3}
        maxLength={300}
        value={reason}
        onChange={(e) => setReason(e.target.value)}
        hint="Kept with the correction in the audit log."
        error={field('reason')}
      />
      {s.error instanceof Error && !field('amount') && !field('date') && !field('reason') && (
        <Alert tone="danger">{s.error.message}</Alert>
      )}
      <div className="modal-actions">
        <Button type="button" variant="secondary" onClick={onDone}>
          Cancel
        </Button>
        <Button
          type="submit"
          loading={s.pending}
          disabled={kobo === null || reason.trim().length < 5}
        >
          Save correction
        </Button>
      </div>
    </form>
  );
}
