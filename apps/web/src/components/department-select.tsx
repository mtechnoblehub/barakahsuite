'use client';
import { SelectField } from '@barakah/ui';
import { useApi } from '@/lib/queries';

/** Which department a cost belongs to. Shows nothing in a business that has no departments. */
export function DepartmentSelect({
  value,
  onChange,
}: {
  value: string;
  onChange: (id: string) => void;
}) {
  const q = useApi<{ departments: Array<{ id: string; name: string }> }>('/accounting/departments');
  const list = q.data?.departments ?? [];
  if (list.length === 0) return null;
  return (
    <SelectField
      label="Department (optional)"
      value={value}
      onChange={(e) => onChange(e.target.value)}
    >
      <option value="">Not for one department</option>
      {list.map((d) => (
        <option key={d.id} value={d.id}>
          {d.name}
        </option>
      ))}
    </SelectField>
  );
}
