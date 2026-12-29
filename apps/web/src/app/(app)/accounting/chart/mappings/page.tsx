'use client';
import { Alert, Button, Modal, PageHead, SelectField, Skeleton, useToast } from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useState } from 'react';
import { api } from '@/lib/api';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';
import type { ChartAccount } from '@/lib/types';
import { useSubmit } from '@/lib/use-submit';

interface Mapping {
  key: string;
  label: string;
  types: Array<ChartAccount['type']>;
  account: { id: string; code: string; name: string } | null;
  locked: boolean;
}

export default function MappingsPage() {
  const { can } = useSession();
  const [editing, setEditing] = useState<Mapping | null>(null);
  const q = useApi<{ mappings: Mapping[] }>(
    '/accounting/account-mappings',
    {},
    { enabled: can('accounting:account:read') },
  );
  if (!can('accounting:account:read'))
    return <Alert tone="warning">You do not have permission to see posting accounts.</Alert>;
  return (
    <>
      <PageHead
        title="Posting accounts"
        sub="The account each automatic posting goes to. A change applies to new entries only."
      />
      {q.isPending ? (
        <Skeleton lines={8} />
      ) : q.isError ? (
        <Alert tone="danger">{q.error.message}</Alert>
      ) : (
        <div className="table-wrap stack" tabIndex={0} role="region" aria-label="Posting accounts">
          <table className="table">
            <caption className="visually-hidden">Posting accounts</caption>
            <thead>
              <tr>
                <th>What is posted</th>
                <th>Account</th>
                <th>
                  <span className="visually-hidden">Change</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {q.data.mappings.map((m) => (
                <tr key={m.key}>
                  <td>{m.label}</td>
                  <td>
                    {m.account ? (
                      `${m.account.code} ${m.account.name}`
                    ) : (
                      <span className="muted">Not set</span>
                    )}
                  </td>
                  <td>
                    {m.locked ? (
                      <span className="muted small">Fixed: it already holds entries</span>
                    ) : (
                      can('accounting:account:edit') && (
                        <Button
                          small
                          variant="ghost"
                          aria-label={`Change the account for ${m.label}`}
                          onClick={() => setEditing(m)}
                        >
                          Change
                        </Button>
                      )
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {editing && (
        <MappingForm key={editing.key} mapping={editing} onClose={() => setEditing(null)} />
      )}
    </>
  );
}

function MappingForm({ mapping, onClose }: { mapping: Mapping; onClose: () => void }) {
  const toast = useToast();
  const qc = useQueryClient();
  const s = useSubmit();
  const [accountId, setAccountId] = useState(mapping.account?.id ?? '');
  const [tried, setTried] = useState(false);
  const chart = useApi<{ accounts: ChartAccount[] }>('/accounting/chart');
  const options = (chart.data?.accounts ?? []).filter(
    (a) => !a.isGroup && a.isActive && mapping.types.includes(a.type),
  );
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setTried(true);
    if (!accountId) return;
    void s.run(async () => {
      await api(`/accounting/account-mappings/${mapping.key}`, {
        method: 'PUT',
        body: { accountId },
      });
      await qc.invalidateQueries();
      toast('Posting account changed');
      onClose();
    });
  };
  return (
    <Modal open onClose={onClose} title={mapping.label}>
      <form onSubmit={submit} noValidate>
        <SelectField
          label="Account"
          value={accountId}
          onChange={(e) => setAccountId(e.target.value)}
          hint="Entries already posted stay where they are."
          error={tried && !accountId ? 'Choose an account.' : undefined}
        >
          <option value="">Choose…</option>
          {options.map((a) => (
            <option key={a.id} value={a.id}>
              {a.code} {a.name}
            </option>
          ))}
        </SelectField>
        <div className="modal-actions">
          <Button allowReadOnly type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" loading={s.pending}>
            Save
          </Button>
        </div>
      </form>
    </Modal>
  );
}
