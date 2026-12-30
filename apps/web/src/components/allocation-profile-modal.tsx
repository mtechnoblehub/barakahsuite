'use client';
import {
  ALLOCATION_DRIVER_KEYS,
  ALLOCATION_DRIVERS,
  type AllocationDriver,
} from '@barakah/contracts';
import { Alert, Button, Modal, SelectField, TextField, useToast } from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api } from '@/lib/api';
import { useApi } from '@/lib/queries';
import { useSubmit } from '@/lib/use-submit';

const SHARE = /^\d{1,3}(\.\d{1,2})?$/;

/** How one shared cost is split between departments. The shares have to come to 100%. */
export function AllocationProfileModal({ onClose }: { onClose: () => void }) {
  const toast = useToast();
  const qc = useQueryClient();
  const s = useSubmit();
  const accounts = useApi<{
    accounts: Array<{
      id: string;
      code: string;
      name: string;
      type: string;
      isGroup?: boolean;
      isActive?: boolean;
    }>;
  }>('/accounting/chart');
  const departments = useApi<{ departments: Array<{ id: string; name: string }> }>(
    '/accounting/departments',
  );
  const [name, setName] = useState('');
  const [driver, setDriver] = useState<AllocationDriver>('fixed_bp');
  const [source, setSource] = useState('');
  const [lines, setLines] = useState([
    { key: 1, id: '', share: '' },
    { key: 2, id: '', share: '' },
  ]);
  const list = departments.data?.departments ?? [];
  const total = lines.reduce(
    (t, l) => t + (SHARE.test(l.share.trim()) ? Math.round(Number(l.share) * 100) : 0),
    0,
  );
  const ready =
    name.trim().length >= 2 &&
    source &&
    total === 10_000 &&
    lines.every((l) => l.id && Number(l.share) > 0) &&
    new Set(lines.map((l) => l.id)).size === lines.length;
  const patch = (key: number, p: Partial<{ id: string; share: string }>) =>
    setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...p } : l)));
  return (
    <Modal open onClose={onClose} title="New way to share a cost">
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          void s.run(async () => {
            await api('/accounting/management/allocations/profiles', {
              method: 'POST',
              body: {
                name: name.trim(),
                driver,
                sourceAccountId: source,
                targets: lines.map((l) => ({
                  departmentId: l.id,
                  label: list.find((d) => d.id === l.id)!.name,
                  weightBp: Math.round(Number(l.share) * 100),
                })),
              },
            });
            await qc.invalidateQueries();
            toast('Cost sharing saved', 'success');
            onClose();
          });
        }}
      >
        {(accounts.isError || departments.isError) && (
          <Alert tone="danger">Could not load your accounts and departments.</Alert>
        )}
        {departments.data && list.length < 2 && (
          <Alert tone="info">
            Add at least two departments first, to share a cost between them.
          </Alert>
        )}
        <TextField label="Name" value={name} onChange={(e) => setName(e.target.value)} required />
        <SelectField
          label="Cost account to share"
          value={source}
          onChange={(e) => setSource(e.target.value)}
          required
        >
          <option value="">Choose an account</option>
          {(accounts.data?.accounts ?? [])
            .filter((a) => a.type === 'expense' && !a.isGroup && a.isActive !== false)
            .map((a) => (
              <option key={a.id} value={a.id}>
                {a.code} {a.name}
              </option>
            ))}
        </SelectField>
        <SelectField
          label="Shared by"
          value={driver}
          onChange={(e) => setDriver(e.target.value as AllocationDriver)}
        >
          {ALLOCATION_DRIVER_KEYS.map((k) => (
            <option key={k} value={k}>
              {ALLOCATION_DRIVERS[k]}
            </option>
          ))}
        </SelectField>
        {lines.map((l, n) => (
          <div key={l.key} className="form-grid">
            <SelectField
              label={`Department ${n + 1}`}
              value={l.id}
              onChange={(e) => patch(l.key, { id: e.target.value })}
              required
            >
              <option value="">Choose a department</option>
              {list.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                </option>
              ))}
            </SelectField>
            <TextField
              label={`Share ${n + 1} (%)`}
              inputMode="decimal"
              value={l.share}
              onChange={(e) => patch(l.key, { share: e.target.value })}
              required
            />
            {lines.length > 2 && (
              <Button
                type="button"
                small
                variant="ghost"
                onClick={() => setLines((ls) => ls.filter((x) => x.key !== l.key))}
              >
                Remove department {n + 1}
              </Button>
            )}
          </div>
        ))}
        <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
          <Button
            type="button"
            small
            variant="secondary"
            disabled={lines.length >= 20}
            onClick={() =>
              setLines((ls) => [
                ...ls,
                { key: Math.max(...ls.map((x) => x.key)) + 1, id: '', share: '' },
              ])
            }
          >
            Add another department
          </Button>
          <span className="muted small">Total {(total / 100).toFixed(2)}% of 100%</span>
        </div>
        <div className="actions" style={{ justifyContent: 'flex-end' }}>
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" loading={s.pending} disabled={!ready}>
            Save
          </Button>
        </div>
      </form>
    </Modal>
  );
}
