'use client';
import { Button, Modal, SelectField, TextField, useToast } from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useState } from 'react';
import { api } from '@/lib/api';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';
import { useSubmit } from '@/lib/use-submit';

interface Option {
  id: string;
  name: string;
  bankName: string | null;
  last4: string | null;
  isDefault: boolean;
  currency: string;
}

export function BankSelect({
  method,
  value,
  onChange,
  onMethod,
  label,
  currency = 'NGN',
}: {
  method: string;
  value: string;
  onChange: (id: string) => void;

  onMethod?: (method: string) => void;
  label: string;
  /** what the money is in: accounts kept in naira are always offered, one in another currency only for that currency */
  currency?: string;
}) {
  const { can } = useSession();
  const toast = useToast();
  const qc = useQueryClient();
  const [addOpen, setAddOpen] = useState(false);
  const [name, setName] = useState('');
  const [bankName, setBankName] = useState('');
  const [accountNumber, setAccountNumber] = useState('');
  const addS = useSubmit();
  const banks = useApi<{ bankAccounts: Option[] }>('/accounting/bank-account-options', undefined, {
    enabled: can('accounting:payment:read') || can('accounting:quick_sale:read'),
  });
  const list = (banks.data?.bankAccounts ?? []).filter(
    (b) => b.currency === 'NGN' || b.currency === currency,
  );
  // nothing to choose from when the list could not be read (a person who may not see bank accounts), or, without the cash option, for cash
  if (!banks.isSuccess || (!onMethod && method === 'cash')) return null;
  const CASH = '__cash';
  const createBank = (e: FormEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (!name.trim()) {
      toast('Enter an account name', 'danger');
      return;
    }
    void addS.run(async () => {
      const created = await api<{ id: string; name: string }>('/accounting/bank-accounts', {
        method: 'POST',
        body: {
          name: name.trim(),
          accountType: 'bank',
          ...(currency !== 'NGN' ? { currency } : {}),
          ...(bankName.trim() ? { bankName: bankName.trim() } : {}),
          ...(accountNumber.trim() ? { accountNumber: accountNumber.trim() } : {}),
        },
      });
      await qc.invalidateQueries();
      if (method === 'cash') onMethod?.('bank_transfer');
      onChange(created.id);
      setName('');
      setBankName('');
      setAccountNumber('');
      setAddOpen(false);
      toast(`Bank account "${created.name}" added`, 'success');
    });
  };
  return (
    <div>
      <SelectField
        label={label}
        value={onMethod && method === 'cash' ? CASH : value}
        onChange={(e) => {
          const v = e.target.value;
          if (v === CASH) {
            onChange('');
            onMethod?.('cash');
            return;
          }
          if (method === 'cash') onMethod?.('bank_transfer');
          onChange(v);
        }}
      >
        {onMethod && <option value={CASH}>Cash on hand</option>}
        {list.map((b) => (
          <option key={b.id} value={b.isDefault ? '' : b.id}>
            {b.name}
            {b.bankName ? ` (${b.bankName}${b.last4 ? ` ····${b.last4}` : ''})` : ''}
            {b.currency !== 'NGN' ? ` - ${b.currency}` : ''}
            {b.isDefault ? ' - main' : ''}
          </option>
        ))}
      </SelectField>
      {can('accounting:account:create') && (
        <div style={{ marginBlockStart: 4 }}>
          <Button type="button" variant="ghost" small onClick={() => setAddOpen(true)}>
            + New bank account
          </Button>
        </div>
      )}
      <Modal open={addOpen} onClose={() => setAddOpen(false)} title="New bank account">
        <form onSubmit={createBank} noValidate>
          <div className="form-grid">
            <TextField
              label="Account name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. GTBank Main"
              required
              maxLength={120}
            />
            <TextField
              label="Bank name (optional)"
              value={bankName}
              onChange={(e) => setBankName(e.target.value)}
              placeholder="e.g. Guaranty Trust Bank"
              maxLength={120}
            />
            <TextField
              label="Account number (optional)"
              value={accountNumber}
              onChange={(e) => setAccountNumber(e.target.value)}
              placeholder="10-digit account number"
              maxLength={30}
            />
          </div>
          <div className="form-actions submit-first">
            <Button type="submit" loading={addS.pending}>
              Add bank account
            </Button>
            <Button type="button" variant="ghost" onClick={() => setAddOpen(false)}>
              Cancel
            </Button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
