'use client';
import { Button, Modal, SelectField, TextField, useToast } from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useEffect, useRef, useState } from 'react';
import { api } from '@/lib/api';
import { METHOD_LABEL } from '@/lib/methods';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';
import { useSubmit } from '@/lib/use-submit';

export interface PaymentMethodOption {
  id: string;
  name: string;
  kind: string;
  description: string | null;
  isActive: boolean;
  isDefault: boolean;
  timesUsed: number;
}
/** What a form records: the business's method (empty when the list is not available) and the kind it posts as. */
export interface PickedMethod {
  id: string;
  kind: string;
}

export function usePaymentMethods() {
  return useApi<{ methods: PaymentMethodOption[] }>('/accounting/payment-methods', undefined, {
    staleTime: 5 * 60_000,
  });
}

/** The name to show for a recorded payment: the business's own name when there is one. */
export const methodName = (p: { method: string; methodName?: string | null }) =>
  p.methodName ?? METHOD_LABEL[p.method] ?? p.method;

/**
 * Picks one of the business's own payment methods, starting a new payment from the business's default. It follows `kind` too: when another control changes the kind (the
 * "Cash on hand" choice under Paid into), it moves to the business's method of that kind. Without the list (offline,
 * or not loaded yet) it offers the built-in kinds, which the API accepts as they are.
 */
export function PaymentMethodSelect({
  value,
  kind,
  onChange,
  label = 'Paid by',
  startFrom = 'default',
}: {
  value: string;
  kind: string;
  onChange: (m: PickedMethod) => void;
  label?: string;
  /** Where a new payment starts: the business's default method, or its method of the `kind` passed (the till starts on cash). */
  startFrom?: 'default' | 'kind';
}) {
  const { can } = useSession();
  const toast = useToast();
  const qc = useQueryClient();
  const [addOpen, setAddOpen] = useState(false);
  const [newName, setNewName] = useState('');
  const [newKind, setNewKind] = useState('bank_transfer');
  const addS = useSubmit();
  const q = usePaymentMethods();
  const methods = q.data?.methods ?? [];

  const createMethod = (e: FormEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (!newName.trim()) {
      toast('Enter a payment method name', 'danger');
      return;
    }
    void addS.run(async () => {
      const created = await api<PaymentMethodOption>('/accounting/payment-methods', {
        method: 'POST',
        body: { name: newName.trim(), kind: newKind, description: null },
      });
      await qc.invalidateQueries({
        predicate: (k) => JSON.stringify(k.queryKey).includes('payment-methods'),
      });
      onChange({ id: created.id, kind: created.kind });
      setNewName('');
      setNewKind('bank_transfer');
      setAddOpen(false);
      toast(`Payment method "${created.name}" added`, 'success');
    });
  };

  const started = useRef(false);
  useEffect(() => {
    if (!methods.length) return;
    // a new payment starts from the business's default method
    if (startFrom === 'default' && !started.current && !value) {
      started.current = true;
      const d = methods.find((m) => m.isDefault) ?? methods[0]!;
      onChange({ id: d.id, kind: d.kind });
      return;
    }
    const current = methods.find((m) => m.id === value);
    if (current && current.kind === kind) {
      started.current = true;
      return;
    }
    // move to a method of the kind wanted: the default if it is that kind, else the first
    const match =
      methods.find((m) => m.isDefault && m.kind === kind) ?? methods.find((m) => m.kind === kind);
    if (match) {
      started.current = true;
      onChange({ id: match.id, kind: match.kind });
    } else if (value) {
      // the business has no method of this kind: record the kind as it is
      onChange({ id: '', kind });
    }
  }, [methods, value, kind, onChange, startFrom]);

  if (!methods.length)
    return (
      <SelectField
        label={label}
        value={kind}
        onChange={(e) => onChange({ id: '', kind: e.target.value })}
      >
        {Object.entries(METHOD_LABEL).map(([v, l]) => (
          <option key={v} value={v}>
            {l}
          </option>
        ))}
      </SelectField>
    );
  return (
    <div>
      <SelectField
        label={label}
        value={value}
        onChange={(e) => {
          const m = methods.find((x) => x.id === e.target.value);
          if (m) onChange({ id: m.id, kind: m.kind });
        }}
      >
        {!value && <option value="">{METHOD_LABEL[kind] ?? kind}</option>}
        {methods.map((m) => (
          <option key={m.id} value={m.id}>
            {m.name}
          </option>
        ))}
      </SelectField>
      {can('org:settings:edit') && (
        <div style={{ marginBlockStart: 4 }}>
          <Button type="button" variant="ghost" small onClick={() => setAddOpen(true)}>
            + New payment method
          </Button>
        </div>
      )}
      <Modal open={addOpen} onClose={() => setAddOpen(false)} title="New payment method">
        <form onSubmit={createMethod} noValidate>
          <div className="form-grid">
            <TextField
              label="Method name"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="e.g. OPay POS"
              required
              maxLength={80}
            />
            <SelectField label="Kind" value={newKind} onChange={(e) => setNewKind(e.target.value)}>
              {Object.entries(METHOD_LABEL).map(([v, l]) => (
                <option key={v} value={v}>
                  {l}
                </option>
              ))}
            </SelectField>
          </div>
          <div className="form-actions submit-first">
            <Button type="submit" loading={addS.pending}>
              Add method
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
