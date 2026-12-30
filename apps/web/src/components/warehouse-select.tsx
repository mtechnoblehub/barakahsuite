'use client';
import { SelectField } from '@barakah/ui';
import { useState } from 'react';
import { getActiveBranchId } from '@/lib/api';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';

interface Option {
  id: string;
  name: string;
  branchId: string | null;
  branchName: string | null;
}

/**
 * The warehouse a sale takes goods from, or a bill puts them into. `branchId` is the branch of the document; blank
 * means the one the person works in. Until something is picked, it is the warehouse the server would use.
 */
export function useWarehouse(branchId: string, before?: string | null) {
  const { state, can } = useSession();
  const q = useApi<{ warehouses: Option[] }>('/accounting/warehouse-options', undefined, {
    enabled:
      state.status === 'ready' &&
      [
        'accounting:quick_sale:create',
        'accounting:invoice:create',
        'accounting:invoice:edit',
        'accounting:bill:create',
        'accounting:bill:edit',
      ].some(can),
  });
  const list = q.data?.warehouses ?? [];
  const [picked, setPicked] = useState(before ?? '');
  const branch = branchId || getActiveBranchId() || '';
  const own = branch ? list.filter((w) => w.branchId === branch) : [];
  // a branch with no warehouse of its own sells from any of them
  const usable = own.length ? own : list;
  const chosen = usable.find((w) => w.id === picked) ?? usable[0];
  return { list, chosen, pick: setPicked, branchHasOwn: own.length > 0 };
}

export function WarehouseSelect({
  w,
  label,
  hint,
  onBranch,
}: {
  w: ReturnType<typeof useWarehouse>;
  label: string;
  hint: string;
  /** the warehouse picked belongs to this other branch, so the document does too */
  onBranch?: (branchId: string) => void;
}) {
  // with one warehouse there is nothing to choose
  if (w.list.length < 2 || !w.chosen) return null;
  const branches = new Set(w.list.map((x) => x.branchId)).size > 1;
  return (
    <SelectField
      label={label}
      value={w.chosen.id}
      onChange={(e) => {
        const next = w.list.find((x) => x.id === e.target.value);
        if (!next) return;
        w.pick(next.id);
        if (next.branchId) onBranch?.(next.branchId);
      }}
      hint={hint}
    >
      {w.list.map((x) => (
        <option key={x.id} value={x.id}>
          {x.name}
          {branches && x.branchName ? ` (${x.branchName})` : ''}
        </option>
      ))}
    </SelectField>
  );
}
