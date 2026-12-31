'use client';
import { useEffect } from 'react';
import { SelectField } from '@barakah/ui';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';

export function SalesPersonSelect({
  value,
  onChange,
  hint = 'Optional. The name is put on the receipt.',
  required,
  error,
}: {
  value: string;
  onChange: (id: string) => void;
  hint?: string;
  required?: boolean;
  error?: string;
}) {
  const { can, state } = useSession();
  const team = useApi<{ people: Array<{ id: string; name: string }> }>(
    '/accounting/sales-people',
    undefined,
    {
      enabled:
        can('accounting:quick_sale:create') ||
        can('accounting:payment:create') ||
        can('accounting:invoice:create'),
    },
  );
  const currentUserId = state.status === 'ready' ? state.me.id : undefined;
  useEffect(() => {
    if (!required || value || !team.data?.people.length) return;
    const self = team.data.people.find((p) => p.id === currentUserId);
    onChange((self ?? team.data.people[0])!.id);
  }, [required, value, team.data, currentUserId, onChange]);
  if (!team.data) return null;
  return (
    <SelectField
      label="Sales person"
      value={value}
      onChange={(e) => onChange(e.target.value)}
      hint={hint}
      required={required}
      error={error}
    >
      <option value="">{required ? 'Choose a sales person…' : 'None'}</option>
      {team.data.people.map((p) => (
        <option key={p.id} value={p.id}>
          {p.name}
        </option>
      ))}
    </SelectField>
  );
}
