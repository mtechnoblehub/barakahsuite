'use client';
import { FUND_TREATMENT_LABEL, FUND_TREATMENTS, type FundTreatment } from '@barakah/contracts';
import { SelectField } from '@barakah/ui';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';

interface BankLite {
  id: string;
  name: string;
  isActive?: boolean;
}

export function useBanks(): BankLite[] {
  const { can } = useSession();
  const q = useApi<{ bankAccounts: BankLite[] }>('/accounting/bank-accounts', undefined, {
    enabled: can('accounting:bank_reconciliation:read'),
  });
  return (q.data?.bankAccounts ?? []).filter((b) => b.isActive !== false);
}

/** Whose money the fund holds. It decides whether the books show it as owed to others. */
export function TreatmentField({
  value,
  onChange,
}: {
  value: FundTreatment;
  onChange: (v: FundTreatment) => void;
}) {
  return (
    <SelectField
      label="Whose money is it?"
      value={value}
      onChange={(e) => onChange(e.target.value as FundTreatment)}
      hint={
        value === 'agency'
          ? 'You collect it and pass it on. The books show it as money you owe.'
          : 'You run this fund yourselves. The books show it as a fund of the organisation.'
      }
    >
      {FUND_TREATMENTS.map((t) => (
        <option key={t} value={t}>
          {FUND_TREATMENT_LABEL[t]}
        </option>
      ))}
    </SelectField>
  );
}

/** Where a fund's money is kept. Hidden from people who may not see bank accounts. */
export function FundBankField({
  value,
  onChange,
}: {
  value: string;
  onChange: (v: string) => void;
}) {
  const banks = useBanks();
  if (!banks.length) return null;
  return (
    <SelectField
      label="Where the money is kept"
      value={value}
      onChange={(e) => onChange(e.target.value)}
      hint="Choose a bank account only if this fund’s money is really in it"
    >
      <option value="">In an account of its own in the books</option>
      {banks.map((b) => (
        <option key={b.id} value={b.id}>
          {b.name}
        </option>
      ))}
    </SelectField>
  );
}

/** Which of the business's own accounts paid or received. */
export function PaidFromFields({
  label,
  method,
  onMethod,
  bankAccountId,
  onBank,
}: {
  label: string;
  method: 'cash' | 'bank_transfer';
  onMethod: (v: 'cash' | 'bank_transfer') => void;
  bankAccountId: string;
  onBank: (v: string) => void;
}) {
  const banks = useBanks();
  return (
    <div className="form-row">
      <SelectField
        label={label}
        value={method}
        onChange={(e) => onMethod(e.target.value as 'cash' | 'bank_transfer')}
      >
        <option value="bank_transfer">Bank transfer</option>
        <option value="cash">Cash</option>
      </SelectField>
      {method === 'bank_transfer' && banks.length > 0 && (
        <SelectField
          label="Bank account"
          value={bankAccountId}
          onChange={(e) => onBank(e.target.value)}
        >
          <option value="">Main bank account</option>
          {banks.map((b) => (
            <option key={b.id} value={b.id}>
              {b.name}
            </option>
          ))}
        </SelectField>
      )}
    </div>
  );
}
