'use client';
import { SelectField } from '@barakah/ui';
import { useTranslations } from 'next-intl';
import { useEffect, useState } from 'react';
import { api } from '@/lib/api';

export interface PartnerBank {
  key: string;
  name: string;
}

/** The partner banks a new business can open its virtual account with. Empty while none is live. */
export function usePartnerBanks(): PartnerBank[] | null {
  const [banks, setBanks] = useState<PartnerBank[] | null>(null);
  useEffect(() => {
    let live = true;
    api<{ banks: PartnerBank[] }>('/virtual-account/banks', { anonymous: true })
      .then((r) => live && setBanks(r.banks))
      .catch(() => live && setBanks([])); // sign-up must still work if this cannot load; the server decides
    return () => {
      live = false;
    };
  }, []);
  return banks;
}

/**
 * Sign-up: the bank the business's virtual account is opened with. Shown only when at least one partner bank is
 * live, since the server asks for one only then.
 */
export function VirtualAccountBankField({
  banks,
  value,
  onChange,
  error,
}: {
  banks: PartnerBank[] | null;
  value: string;
  onChange: (key: string) => void;
  error?: string;
}) {
  const t = useTranslations('auth');
  if (!banks?.length) return null;
  return (
    <SelectField
      label={t('virtualAccountBank')}
      name="virtualAccountBank"
      value={value}
      onChange={(e) => onChange(e.target.value)}
      required
      hint={t('virtualAccountBankHint')}
      error={error}
    >
      <option value="" disabled>
        {t('virtualAccountBankChoose')}
      </option>
      {banks.map((b) => (
        <option key={b.key} value={b.key}>
          {b.name}
        </option>
      ))}
    </SelectField>
  );
}
