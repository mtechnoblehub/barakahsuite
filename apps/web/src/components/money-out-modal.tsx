'use client';
import { Button, formatNaira, Modal, parseNairaToKobo, TextField } from '@barakah/ui';
import { type FormEvent, type ReactNode, useState } from 'react';
import { BankSelect } from '@/components/bank-select';
import { lagosToday } from '@/lib/invoice-form';
import { useSubmit } from '@/lib/use-submit';

export interface MoneyOut {
  amount: string;
  date: string;
  method: string;
  bankAccountId?: string;
  reference?: string;
}

/** Paying someone what they are owed. Mount it with a `key`, so each opening starts fresh. */
export function MoneyOutModal({
  title,
  max,
  children,
  onSave,
  onClose,
}: {
  title: string;
  /** kobo owed to them */
  max: string;
  children?: ReactNode;
  onSave: (m: MoneyOut) => Promise<void>;
  onClose: () => void;
}) {
  const s = useSubmit();
  const [amount, setAmount] = useState(formatNaira(max, { symbol: false }));
  const [date, setDate] = useState(lagosToday());
  const [method, setMethod] = useState('bank_transfer');
  const [bankId, setBankId] = useState('');
  const [reference, setReference] = useState('');
  const [tried, setTried] = useState(false);
  const kobo = parseNairaToKobo(amount);
  const problem =
    kobo === null || kobo <= 0n
      ? 'Enter an amount, for example 1,500.00.'
      : kobo > BigInt(max)
        ? `Not more than ${formatNaira(max)}.`
        : undefined;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setTried(true);
    if (problem || !date) return;
    void s.run(() =>
      onSave({
        amount: kobo!.toString(),
        date,
        method,
        ...(method !== 'cash' && bankId ? { bankAccountId: bankId } : {}),
        ...(reference.trim() ? { reference: reference.trim() } : {}),
      }),
    );
  };
  return (
    <Modal open onClose={onClose} title={title}>
      <form className="stack" onSubmit={submit} noValidate>
        <TextField
          label="Amount (₦)"
          inputMode="decimal"
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
          hint={`${formatNaira(max)} is owed.`}
          error={tried ? problem : undefined}
          required
        />
        {children}
        <BankSelect
          label="Paid from"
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
          maxLength={120}
        />
        <div className="actions" style={{ justifyContent: 'flex-end' }}>
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" loading={s.pending}>
            Record payment
          </Button>
        </div>
      </form>
    </Modal>
  );
}
