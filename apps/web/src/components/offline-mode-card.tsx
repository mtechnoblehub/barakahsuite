'use client';
import { Alert, Badge, Button, Card, useToast } from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';
import type { RoleRow } from '@/lib/types';
import { useSubmit } from '@/lib/use-submit';

interface OfflineSetting {
  enabled: boolean;
  roleIds: string[];
}

/**
 * Offline mode: the owner switches it on and picks the roles that use it. People in those roles keep
 * what they view on their device and can record sales, receipts, expenses, contacts and stock
 * movements without internet; everything is sent when the connection returns.
 */
export function OfflineModeCard() {
  const toast = useToast();
  const qc = useQueryClient();
  const { state, reload } = useSession();
  const isOwner = state.status === 'ready' && state.access?.role?.key === 'owner';
  const q = useApi<OfflineSetting>('/org/offline-mode');
  const roles = useApi<{ roles: RoleRow[] }>('/org/roles', undefined, { enabled: isOwner });
  const save = useSubmit();
  const [picked, setPicked] = useState<string[]>([]);
  useEffect(() => {
    if (q.data) setPicked(q.data.roleIds);
  }, [q.data]);

  const on = q.data?.enabled === true;
  const names = (ids: string[]) =>
    (roles.data?.roles ?? [])
      .filter((r) => ids.includes(r.id))
      .map((r) => r.name)
      .join(', ');

  const store = (enabled: boolean) =>
    save.run(async () => {
      if (enabled && picked.length === 0) {
        save.fail('Choose at least one role that may work offline.');
        return;
      }
      await api('/org/offline-mode', { method: 'PUT', body: { enabled, roleIds: picked } });
      await qc.invalidateQueries();
      await reload(); // this device follows the new setting straight away
      toast(
        enabled
          ? 'Offline mode is on for the roles you chose'
          : 'Offline mode is off. Devices clear their saved company data',
        'success',
      );
    });

  return (
    <Card>
      <div className="card-head">
        <h2>Offline mode</h2>
        <Badge tone={on ? 'success' : 'neutral'}>{on ? 'On' : 'Off'}</Badge>
      </div>
      <p className="muted small">
        For places where the internet drops. People in the roles you choose keep the pages they open
        on their device, and can record quick sales, receipts, expenses, contacts and stock
        movements without internet. These are sent, once each, when the connection returns.
        Approvals, payroll, journals and settings still need internet.
      </p>
      <p className="muted small">
        Company data stays in the browser of each device in offline mode. It is deleted when the
        person signs out, or when you turn offline mode off or remove their role.
      </p>
      {q.isError && <Alert tone="danger">{q.error.message}</Alert>}
      {!isOwner ? (
        <p className="small">
          {on ? 'On for some roles. ' : ''}Only the owner can change offline mode.
        </p>
      ) : (
        <>
          <fieldset className="form-panel">
            <legend className="small muted">Roles that may work offline</legend>
            {(roles.data?.roles ?? []).map((r) => (
              <label key={r.id} className="check">
                <input
                  type="checkbox"
                  checked={picked.includes(r.id)}
                  onChange={(e) =>
                    setPicked((p) =>
                      e.target.checked ? [...p, r.id] : p.filter((x) => x !== r.id),
                    )
                  }
                />{' '}
                {r.name}
              </label>
            ))}
          </fieldset>
          {on && q.data && (
            <p className="small muted">Now on for: {names(q.data.roleIds) || 'no role'}.</p>
          )}
          <div className="actions" style={{ justifyContent: 'flex-end' }}>
            {on && (
              <Button variant="secondary" loading={save.pending} onClick={() => void store(false)}>
                Turn off
              </Button>
            )}
            <Button loading={save.pending} disabled={q.isPending} onClick={() => void store(true)}>
              {on ? 'Save roles' : 'Turn on'}
            </Button>
          </div>
        </>
      )}
    </Card>
  );
}
