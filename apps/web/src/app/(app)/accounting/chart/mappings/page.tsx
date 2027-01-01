'use client';
import {
  Alert,
  Button,
  Modal,
  Money,
  PageHead,
  SelectField,
  Skeleton,
  TextField,
  useToast,
} from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useState } from 'react';
import { type MaybeRequested, PostingRequests } from '@/components/posting-requests';
import { api } from '@/lib/api';
import { lagosToday, showDate } from '@/lib/invoice-form';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';
import type { ChartAccount } from '@/lib/types';
import { useSubmit } from '@/lib/use-submit';

interface Version {
  id: string;
  account: string;
  from: string | null;
  waiting: boolean;
  reason: string | null;
  requestedBy: string | null;
  approvedBy: string | null;
}
interface Mapping {
  key: string;
  label: string;
  types: Array<ChartAccount['type']>;
  account: { id: string; code: string; name: string } | null;
  locked: boolean;
  datable: boolean;
  versions: Version[];
}

export default function MappingsPage() {
  const { can } = useSession();
  const [editing, setEditing] = useState<Mapping | null>(null);
  const [history, setHistory] = useState<string | null>(null);
  const q = useApi<{ mappings: Mapping[] }>(
    '/accounting/account-mappings',
    {},
    { enabled: can('accounting:account:read') },
  );
  if (!can('accounting:account:read'))
    return <Alert tone="warning">You do not have permission to see posting accounts.</Alert>;
  const edit = can('accounting:account:edit');
  const open = q.data?.mappings.find((m) => m.key === history);
  return (
    <>
      <PageHead
        title="Posting accounts"
        sub="The account each automatic posting goes to. An entry uses the account that applies on its own date, so a change never touches what came before."
      />
      {edit && <PostingRequests kinds={['posting_rule']} />}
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
                  <span className="visually-hidden">Actions</span>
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
                    {m.versions
                      .filter((v) => v.waiting)
                      .map((v) => (
                        <div className="muted small" key={v.id}>
                          {v.account} from {showDate(v.from!)}
                        </div>
                      ))}
                  </td>
                  <td>
                    <div className="actions" style={{ justifyContent: 'flex-end' }}>
                      {m.versions.length > 0 && (
                        <Button
                          allowReadOnly
                          small
                          variant="ghost"
                          aria-label={`Changes to ${m.label}`}
                          onClick={() => setHistory(m.key)}
                        >
                          Changes
                        </Button>
                      )}
                      {m.locked ? (
                        <span className="muted small">Fixed: it already holds entries</span>
                      ) : (
                        edit && (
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
                    </div>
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
      {open && <Versions mapping={open} onClose={() => setHistory(null)} />}
    </>
  );
}

function Versions({ mapping, onClose }: { mapping: Mapping; onClose: () => void }) {
  const { can } = useSession();
  const toast = useToast();
  const qc = useQueryClient();
  const s = useSubmit();
  return (
    <Modal open onClose={onClose} title={mapping.label}>
      <ul className="list" aria-label="Changes to this posting account">
        {mapping.versions.map((v) => (
          <li key={v.id}>
            <span>
              <strong>{v.account}</strong>
              <br />
              <span className="muted small">
                {[
                  v.from ? `From ${showDate(v.from)}` : 'For every earlier date',
                  v.reason,
                  v.requestedBy && `Asked by ${v.requestedBy}`,
                  v.approvedBy && `Approved by ${v.approvedBy}`,
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </span>
            </span>
            {v.waiting && can('accounting:account:edit') && (
              <Button
                small
                variant="ghost"
                loading={s.pending}
                onClick={() =>
                  void s.run(async () => {
                    await api(`/accounting/posting-rules/${v.id}/cancel`, {
                      method: 'POST',
                      body: {},
                    });
                    await qc.invalidateQueries();
                    toast('Planned change cancelled');
                  })
                }
              >
                Cancel this change
              </Button>
            )}
          </li>
        ))}
      </ul>
    </Modal>
  );
}

function MappingForm({ mapping, onClose }: { mapping: Mapping; onClose: () => void }) {
  const toast = useToast();
  const qc = useQueryClient();
  const s = useSubmit();
  const today = lagosToday();
  const [accountId, setAccountId] = useState(mapping.account?.id ?? '');
  const [from, setFrom] = useState(today);
  const [reason, setReason] = useState('');
  const [tried, setTried] = useState(false);
  const chart = useApi<{ accounts: ChartAccount[] }>('/accounting/chart');
  const moved = Boolean(accountId) && accountId !== mapping.account?.id;
  const trial = useApi<{ from: string | null; to: string; entries: number; amountKobo: string }>(
    `/accounting/account-mappings/${mapping.key}/trial`,
    { accountId },
    { enabled: moved },
  );
  const options = (chart.data?.accounts ?? []).filter(
    (a) => !a.isGroup && a.isActive && mapping.types.includes(a.type),
  );
  const badDate = mapping.datable && (!from || from < today);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setTried(true);
    if (!accountId || badDate || reason.trim().length < 3) return;
    void s.run(async () => {
      const r = await api<MaybeRequested>(`/accounting/account-mappings/${mapping.key}`, {
        method: 'PUT',
        body: {
          accountId,
          reason: reason.trim(),
          ...(mapping.datable ? { effectiveFrom: from } : {}),
        },
      });
      await qc.invalidateQueries();
      toast(
        r?.requestId
          ? 'Sent for approval. It applies once someone else approves it.'
          : 'Posting account changed',
      );
      onClose();
    });
  };
  return (
    <Modal open onClose={onClose} title={mapping.label}>
      <form className="stack" onSubmit={submit} noValidate>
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
        {mapping.datable && (
          <TextField
            label="Applies from"
            type="date"
            min={today}
            value={from}
            onChange={(e) => setFrom(e.target.value)}
            hint="Entries dated before this day keep the present account."
            error={tried && badDate ? 'Choose today or a later day.' : undefined}
          />
        )}
        <TextField
          label="Reason"
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          maxLength={300}
          required
          error={tried && reason.trim().length < 3 ? 'Say why it changes.' : undefined}
        />
        {moved && trial.isError && <Alert tone="danger">{trial.error.message}</Alert>}
        {moved && trial.data && (
          <Alert tone="info">
            {trial.data.entries === 0 ? (
              'Nothing was posted automatically to the present account in the last 90 days.'
            ) : (
              <>
                In the last 90 days {trial.data.entries}{' '}
                {trial.data.entries === 1 ? 'entry' : 'entries'} adding up to{' '}
                <Money kobo={trial.data.amountKobo.replace('-', '')} /> went to {trial.data.from}.
                Entries like these will go to {trial.data.to}.
              </>
            )}
          </Alert>
        )}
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
