'use client';
import {
  Alert,
  Badge,
  Button,
  Card,
  Modal,
  Money,
  PageHead,
  parseNairaToKobo,
  SelectField,
  Skeleton,
  Stat,
  TextField,
  useToast,
} from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useState } from 'react';
import { api } from '@/lib/api';
import { lagosToday, showDate } from '@/lib/invoice-form';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';
import { useSubmit } from '@/lib/use-submit';

interface CoopOverview {
  enabled: boolean;
  membership: {
    id: string;
    memberNo: string | null;
    status: 'pending' | 'active' | 'suspended';
    joinedAt: string;
    notes: string | null;
  } | null;
  totals: {
    savingsKobo: string;
    ajoKobo: string;
    combinedKobo: string;
  };
  ajoGroups?: Array<{
    id: string;
    name: string;
    amountKobo: string;
    every: string;
    startsOn: string;
    status: string;
    myTurn: number;
    myContributedKobo: string;
    myPayoutKobo: string;
  }>;
  entries: Array<{
    id: string;
    kind: 'savings' | 'ajo_collection';
    amountKobo: string;
    date: string;
    reference: string | null;
    notes: string | null;
    status: string;
  }>;
}

export default function OrganizationCooperativePage() {
  const { can } = useSession();
  const toast = useToast();
  const qc = useQueryClient();
  const submit = useSubmit();

  const canRead = can('org:settings:read');
  const canEdit = can('org:settings:edit');

  const q = useApi<CoopOverview>('/accounting/cooperative-membership', undefined, {
    enabled: canRead,
  });

  const [joinNotes, setJoinNotes] = useState('');
  const [saveOpen, setSaveOpen] = useState(false);
  const [kind, setKind] = useState<'savings' | 'ajo_collection'>('savings');
  const [amount, setAmount] = useState('');
  const [date, setDate] = useState(lagosToday());
  const [reference, setReference] = useState('');
  const [notes, setNotes] = useState('');

  if (!canRead) {
    return <Alert tone="warning">You do not have permission to view Cooperative settings.</Alert>;
  }

  const join = (e: FormEvent) => {
    e.preventDefault();
    void submit.run(async () => {
      await api('/accounting/cooperative-membership/join', {
        method: 'POST',
        body: { notes: joinNotes.trim() || undefined },
      });
      toast('Cooperative membership request submitted');
      setJoinNotes('');
      await qc.invalidateQueries({ queryKey: ['/accounting/cooperative-membership'] });
    });
  };

  const recordSaving = (e: FormEvent) => {
    e.preventDefault();
    const kobo = parseNairaToKobo(amount);
    if (kobo === null || kobo <= 0n) return;
    void submit.run(async () => {
      await api('/accounting/cooperative-membership/savings', {
        method: 'POST',
        body: {
          kind,
          amountKobo: kobo.toString(),
          contributionDate: date,
          reference: reference.trim() || undefined,
          notes: notes.trim() || undefined,
        },
      });
      toast(
        kind === 'ajo_collection' ? 'Ajo collection recorded under Savings' : 'Saving recorded',
      );
      setSaveOpen(false);
      setAmount('');
      setReference('');
      setNotes('');
      await qc.invalidateQueries({ queryKey: ['/accounting/cooperative-membership'] });
    });
  };

  return (
    <>
      <PageHead
        title="Barakah Suite Cooperative"
        sub="Your organization's membership in the Barakah Suite Cooperative, including Savings and Ajo/Esusu collections."
        actions={
          canEdit && q.data?.enabled && q.data.membership ? (
            <Button variant="primary" onClick={() => setSaveOpen(true)}>
              Record saving / Ajo
            </Button>
          ) : undefined
        }
      />

      {q.isPending ? (
        <Skeleton lines={5} />
      ) : q.isError ? (
        <Alert tone="danger">Could not load cooperative membership.</Alert>
      ) : !q.data.enabled ? (
        <Alert tone="info">
          Barakah Suite Cooperative is currently turned off for your organization. Contact Barakah
          Suite Admin to enable Cooperative access.
        </Alert>
      ) : !q.data.membership ? (
        <Card title="Join Barakah Suite Cooperative as a member">
          <p className="muted">
            Barakah Suite manages the cooperative centrally. Submit your organization&apos;s
            membership request below to start recording Savings and Ajo collections.
          </p>
          {submit.message && <Alert tone="danger">{submit.message}</Alert>}
          <form onSubmit={join} style={{ display: 'grid', gap: 12, maxWidth: 480 }}>
            <TextField
              label="Notes (optional)"
              placeholder="e.g. Monthly savings target or Ajo group preference"
              value={joinNotes}
              onChange={(e) => setJoinNotes(e.target.value)}
            />
            <div>
              <Button type="submit" variant="primary" loading={submit.pending} disabled={!canEdit}>
                Join as a member
              </Button>
            </div>
          </form>
        </Card>
      ) : (
        <>
          <div className="stats">
            <Stat
              label="Membership status"
              icon="users"
              value={
                <Badge
                  tone={
                    q.data.membership.status === 'active'
                      ? 'success'
                      : q.data.membership.status === 'pending'
                        ? 'warning'
                        : 'danger'
                  }
                >
                  {q.data.membership.status}
                </Badge>
              }
              hint={q.data.membership.memberNo ?? 'Awaiting member number'}
            />
            <Stat
              label="Regular savings"
              icon="wallet"
              value={<Money kobo={q.data.totals.savingsKobo} />}
            />
            <Stat
              label="Ajo / Esusu collection"
              icon="coins"
              value={<Money kobo={q.data.totals.ajoKobo} />}
            />
            <Stat
              label="Total savings"
              icon="landmark"
              value={<Money kobo={q.data.totals.combinedKobo} />}
            />
          </div>

          <Card title="Savings & Ajo collection history">
            {q.data.entries.length === 0 ? (
              <p className="muted" style={{ margin: 0 }}>
                No savings or Ajo collections recorded yet.
              </p>
            ) : (
              <div className="table-wrap stack">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Date</th>
                      <th>Type</th>
                      <th>Reference</th>
                      <th>Status</th>
                      <th className="num-col">Amount</th>
                    </tr>
                  </thead>
                  <tbody>
                    {q.data.entries.map((e) => (
                      <tr key={e.id}>
                        <td>{showDate(e.date)}</td>
                        <td>
                          <Badge tone={e.kind === 'ajo_collection' ? 'info' : 'neutral'}>
                            {e.kind === 'ajo_collection' ? 'Ajo collection' : 'Savings'}
                          </Badge>
                        </td>
                        <td>{e.reference ?? e.notes ?? '—'}</td>
                        <td>{e.status}</td>
                        <td className="num-col">
                          <Money kobo={e.amountKobo} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>

          {(q.data.ajoGroups?.length ?? 0) > 0 && (
            <Card title="My Ajo / Esusu Groups (Managed by Barakah Suite Admin)">
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Group</th>
                      <th>Cadence</th>
                      <th>My turn</th>
                      <th className="num-col">Per round</th>
                      <th className="num-col">Contributed</th>
                      <th className="num-col">Payout received</th>
                      <th>Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {q.data.ajoGroups!.map((g) => (
                      <tr key={g.id}>
                        <td>
                          <strong>{g.name}</strong>
                          <div className="muted small">Started {showDate(g.startsOn)}</div>
                        </td>
                        <td style={{ textTransform: 'capitalize' }}>{g.every}</td>
                        <td>
                          <Badge tone="info">Turn #{g.myTurn}</Badge>
                        </td>
                        <td className="num-col">
                          <Money kobo={g.amountKobo} />
                        </td>
                        <td className="num-col">
                          <Money kobo={g.myContributedKobo} />
                        </td>
                        <td className="num-col">
                          <Money kobo={g.myPayoutKobo} />
                        </td>
                        <td>
                          <Badge tone={g.status === 'active' ? 'success' : 'neutral'}>
                            {g.status}
                          </Badge>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Card>
          )}
        </>
      )}

      <Modal open={saveOpen} onClose={() => setSaveOpen(false)} title="Record saving or Ajo">
        {submit.message && <Alert tone="danger">{submit.message}</Alert>}
        <form onSubmit={recordSaving}>
          <div className="form-grid">
            <SelectField
              label="Collection type"
              value={kind}
              onChange={(e) => setKind(e.target.value as 'savings' | 'ajo_collection')}
            >
              <option value="savings">Regular savings</option>
              <option value="ajo_collection">Ajo / Esusu collection</option>
            </SelectField>
            <TextField
              label="Amount (₦)"
              inputMode="decimal"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              required
            />
            <TextField
              label="Date"
              type="date"
              value={date}
              onChange={(e) => setDate(e.target.value)}
              required
            />
            <TextField
              label="Reference (optional)"
              value={reference}
              onChange={(e) => setReference(e.target.value)}
            />
            <div className="full">
              <TextField
                label="Notes (optional)"
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
              />
            </div>
          </div>
          <div className="modal-actions">
            <Button type="button" variant="secondary" onClick={() => setSaveOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" loading={submit.pending}>
              Save contribution
            </Button>
          </div>
        </form>
      </Modal>
    </>
  );
}
