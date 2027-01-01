'use client';
import { SelectField } from '@barakah/ui';
import { useApi } from '@/lib/queries';

interface CostAccount {
  id: string;
  code: string;
  name: string;
  type: string;
  isGroup?: boolean;
  isActive?: boolean;
}

/** What the money is to be spent on, for the budget. Shows nothing to someone who may not see the accounts. */
export function CostAccountSelect({
  value,
  onChange,
}: {
  value: string;
  onChange: (id: string) => void;
}) {
  const q = useApi<{ accounts: CostAccount[] }>('/accounting/chart');
  const list = (q.data?.accounts ?? []).filter(
    (a) => a.type === 'expense' && !a.isGroup && a.isActive !== false,
  );
  if (list.length === 0) return null;
  return (
    <SelectField
      label="Account (optional)"
      value={value}
      hint="With a department too, it is held against that budget until it is paid."
      onChange={(e) => onChange(e.target.value)}
    >
      <option value="">Choose when paying</option>
      {list.map((a) => (
        <option key={a.id} value={a.id}>
          {a.code} {a.name}
        </option>
      ))}
    </SelectField>
  );
}
