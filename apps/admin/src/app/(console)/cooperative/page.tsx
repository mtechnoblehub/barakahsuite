'use client';
import {
  Alert,
  Badge,
  Button,
  Card,
  Modal,
  Money,
  PageHead,
  SelectField,
  Skeleton,
  TextField,
  parseNairaToKobo,
  useToast,
} from '@barakah/ui';
import Link from 'next/link';
import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { act, get } from '@/lib/api';
import { when } from '@/lib/companies';
import { CooperativeOperations } from '@/components/cooperative-operations';

interface CoopMember {
  id: string;
  tenantId: string;
  companyName: string;
  memberNo: string | null;
  status: 'pending' | 'active' | 'suspended';
  notes: string | null;
  joinedAt: string;
  savingsKobo: string;
  ajoKobo: string;
}

interface AjoGroup {
  id: string;
  name: string;
  amountKobo: string;
  every: 'week' | 'fortnight' | 'month';
  startsOn: string;
  status: 'active' | 'completed' | 'cancelled';
  members: Array<{
    tenantId: string;
    companyName: string;
    memberNo: string | null;
    turn: number;
  }>;
  rounds: Array<{
    round: number;
    collectorTenantId: string;
    collectorName: string;
    expectedKobo: string;
    collectedKobo: string;
    paidOutKobo: string;
    availableToPayOutKobo: string;
  }>;
}

export default function AdminCooperativePage() {
  const toast = useToast();
  const [members, setMembers] = useState<CoopMember[] | null>(null);
  const [groups, setGroups] = useState<AjoGroup[]>([]);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // New Ajo group modal
  const [groupOpen, setGroupOpen] = useState(false);
  const [groupName, setGroupName] = useState('');
  const [groupAmount, setGroupAmount] = useState('');
  const [groupEvery, setGroupEvery] = useState<'week' | 'fortnight' | 'month'>('month');
  const [groupStartsOn, setGroupStartsOn] = useState(new Date().toISOString().slice(0, 10));
  const [selectedTenants, setSelectedTenants] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);

  // Record Ajo contribution / payout modal
  const [payTarget, setPayTarget] = useState<{
    group: AjoGroup;
    kind: 'contribution' | 'payout';
    round: number;
  } | null>(null);
  const [payTenantId, setPayTenantId] = useState('');
  const [payAmount, setPayAmount] = useState('');
  const [payDate, setPayDate] = useState(new Date().toISOString().slice(0, 10));
  const [payRef, setPayRef] = useState('');

  const load = useCallback(() => {
    void Promise.all([
      get<{ members: CoopMember[] }>('/admin/cooperative/members'),
      get<{ groups: AjoGroup[] }>('/admin/cooperative/ajo-groups'),
    ])
      .then(([m, g]) => {
        setMembers(m.members);
        setGroups(g.groups);
        setError(null);
      })
      .catch((e) => setError(e instanceof Error ? e.message : 'Could not load cooperative data'));
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const setStatus = async (tenantId: string, status: 'active' | 'suspended') => {
    setBusyId(tenantId);
    setError(null);
    try {
      await act('PATCH', `/admin/cooperative/members/${tenantId}`, { status });
      toast(`Membership marked ${status}`);
      load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not update membership');
    } finally {
      setBusyId(null);
    }
  };

  const activeMembers = (members ?? []).filter((m) => m.status === 'active');

  const toggleTenantInOrder = (tenantId: string) => {
    setSelectedTenants((prev) =>
      prev.includes(tenantId) ? prev.filter((x) => x !== tenantId) : [...prev, tenantId],
    );
  };

  const createGroup = async (e: FormEvent) => {
    e.preventDefault();
    const kobo = parseNairaToKobo(groupAmount);
    if (!kobo || kobo <= 0n || selectedTenants.length < 2) {
      toast('Enter a valid amount and select at least 2 active member organizations', 'danger');
      return;
    }
    setSaving(true);
    try {
      await act('POST', '/admin/cooperative/ajo-groups', {
        name: groupName.trim(),
        amountKobo: kobo.toString(),
        every: groupEvery,
        startsOn: groupStartsOn,
        tenantIds: selectedTenants,
      });
      toast('Central Ajo group created');
      setGroupOpen(false);
      setGroupName('');
      setGroupAmount('');
      setSelectedTenants([]);
      load();
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Could not create Ajo group', 'danger');
    } finally {
      setSaving(false);
    }
  };

  const recordPayment = async (e: FormEvent) => {
    e.preventDefault();
    if (!payTarget) return;
    const kobo = parseNairaToKobo(payAmount);
    if (!kobo || kobo <= 0n || !payTenantId) {
      toast('Select a member organization and enter a valid amount', 'danger');
      return;
    }
    setSaving(true);
    try {
      await act('POST', `/admin/cooperative/ajo-groups/${payTarget.group.id}/payments`, {
        tenantId: payTenantId,
        round: payTarget.round,
        kind: payTarget.kind,
        amountKobo: kobo.toString(),
        paymentDate: payDate,
        reference: payRef.trim() || undefined,
      });
      toast(`Ajo ${payTarget.kind} recorded`);
      setPayTarget(null);
      setPayAmount('');
      setPayRef('');
      load();
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Could not record Ajo payment', 'danger');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="stack">
      <PageHead
        title="Barakah Suite Cooperative"
        sub="Central Admin Control: approve member organizations, manage Ajo / Esusu groups & turn order, and record round collections and payouts."
        actions={
          <Button onClick={() => setGroupOpen(true)} disabled={activeMembers.length < 2}>
            Start Ajo group
          </Button>
        }
      />
      {error && <Alert tone="danger">{error}</Alert>}

      <Card title="Member Organizations">
        {members === null ? (
          <Skeleton lines={5} />
        ) : members.length === 0 ? (
          <p className="muted" style={{ margin: 0 }}>
            No organizations have joined the Barakah Suite Cooperative yet. Enable Cooperative on a
            company&apos;s page under Feature toggles so they can join as a member.
          </p>
        ) : (
          <div className="table-wrap stack">
            <table className="table">
              <thead>
                <tr>
                  <th>Organization</th>
                  <th>Member #</th>
                  <th>Joined</th>
                  <th>Status</th>
                  <th className="num-col">Savings</th>
                  <th className="num-col">Ajo collection</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {members.map((m) => (
                  <tr key={m.id}>
                    <td>
                      <Link className="link" href={`/companies/${m.tenantId}`}>
                        {m.companyName}
                      </Link>
                      {m.notes && <div className="muted small">{m.notes}</div>}
                    </td>
                    <td>{m.memberNo ?? '—'}</td>
                    <td>{when(m.joinedAt)}</td>
                    <td>
                      <Badge
                        tone={
                          m.status === 'active'
                            ? 'success'
                            : m.status === 'pending'
                              ? 'warning'
                              : 'danger'
                        }
                      >
                        {m.status}
                      </Badge>
                    </td>
                    <td className="num-col">
                      <Money kobo={m.savingsKobo} />
                    </td>
                    <td className="num-col">
                      <Money kobo={m.ajoKobo} />
                    </td>
                    <td>
                      {m.status !== 'active' ? (
                        <Button
                          small
                          variant="primary"
                          loading={busyId === m.tenantId}
                          onClick={() => void setStatus(m.tenantId, 'active')}
                        >
                          Approve
                        </Button>
                      ) : (
                        <Button
                          small
                          variant="secondary"
                          loading={busyId === m.tenantId}
                          onClick={() => void setStatus(m.tenantId, 'suspended')}
                        >
                          Suspend
                        </Button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Card title={`Central Ajo / Esusu Groups (${groups.length})`}>
        {groups.length === 0 ? (
          <p className="muted" style={{ margin: 0 }}>
            No Ajo groups created yet. Approve at least 2 member organizations above, then click
            &ldquo;Start Ajo group&rdquo;.
          </p>
        ) : (
          <div className="stack">
            {groups.map((g) => (
              <Card key={g.id} title={`${g.name} · ${g.every} · ${g.members.length} members`}>
                <div className="row" style={{ gap: 12, marginBottom: 12, alignItems: 'center' }}>
                  <Badge tone={g.status === 'active' ? 'success' : 'neutral'}>{g.status}</Badge>
                  <span className="muted small">
                    Per member/round: <Money kobo={g.amountKobo} /> · Starts {g.startsOn}
                  </span>
                </div>
                <div className="table-wrap">
                  <table className="table">
                    <thead>
                      <tr>
                        <th>Round / Turn</th>
                        <th>Collector</th>
                        <th className="num-col">Expected</th>
                        <th className="num-col">Collected</th>
                        <th className="num-col">Paid out</th>
                        <th>Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {g.rounds.map((r) => (
                        <tr key={r.round}>
                          <td>
                            <strong>Round {r.round}</strong>
                          </td>
                          <td>{r.collectorName}</td>
                          <td className="num-col">
                            <Money kobo={r.expectedKobo} />
                          </td>
                          <td className="num-col">
                            <Money kobo={r.collectedKobo} />
                          </td>
                          <td className="num-col">
                            <Money kobo={r.paidOutKobo} />
                          </td>
                          <td>
                            {g.status === 'active' && (
                              <div className="actions">
                                <Button
                                  small
                                  variant="secondary"
                                  onClick={() => {
                                    setPayTarget({
                                      group: g,
                                      kind: 'contribution',
                                      round: r.round,
                                    });
                                    setPayTenantId(g.members[0]?.tenantId ?? '');
                                    setPayAmount((Number(g.amountKobo) / 100).toFixed(2));
                                  }}
                                >
                                  Record contribution
                                </Button>
                                {BigInt(r.availableToPayOutKobo) > 0n && (
                                  <Button
                                    small
                                    onClick={() => {
                                      setPayTarget({ group: g, kind: 'payout', round: r.round });
                                      setPayTenantId(r.collectorTenantId);
                                      setPayAmount(
                                        (Number(r.availableToPayOutKobo) / 100).toFixed(2),
                                      );
                                    }}
                                  >
                                    Pay Turn #{r.round}
                                  </Button>
                                )}
                              </div>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </Card>
            ))}
          </div>
        )}
      </Card>

      <CooperativeOperations />

      <Modal open={groupOpen} onClose={() => setGroupOpen(false)} title="Start a central Ajo group">
        <form className="stack" onSubmit={(e) => void createGroup(e)}>
          <TextField
            label="Group name"
            value={groupName}
            onChange={(e) => setGroupName(e.target.value)}
            placeholder="e.g. Q1 2027 SME Rotational Pool"
            required
          />
          <div className="form-grid">
            <TextField
              label="Contribution per member (₦)"
              inputMode="decimal"
              value={groupAmount}
              onChange={(e) => setGroupAmount(e.target.value)}
              required
            />
            <SelectField
              label="Cadence"
              value={groupEvery}
              onChange={(e) => setGroupEvery(e.target.value as 'week' | 'fortnight' | 'month')}
            >
              <option value="week">Weekly</option>
              <option value="fortnight">Fortnightly</option>
              <option value="month">Monthly</option>
            </SelectField>
            <TextField
              label="Start date"
              type="date"
              value={groupStartsOn}
              onChange={(e) => setGroupStartsOn(e.target.value)}
              required
            />
          </div>
          <div>
            <strong className="small">Select active member organizations (in turn order):</strong>
            <div className="stack" style={{ marginTop: 8 }}>
              {activeMembers.map((m) => {
                const idx = selectedTenants.indexOf(m.tenantId);
                return (
                  <label key={m.tenantId} className="row" style={{ gap: 8, alignItems: 'center' }}>
                    <input
                      type="checkbox"
                      checked={idx >= 0}
                      onChange={() => toggleTenantInOrder(m.tenantId)}
                    />
                    <span>{m.companyName}</span>
                    {idx >= 0 && <Badge tone="info">Turn #{idx + 1}</Badge>}
                  </label>
                );
              })}
            </div>
          </div>
          <div className="modal-actions">
            <Button type="button" variant="ghost" onClick={() => setGroupOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" loading={saving} disabled={selectedTenants.length < 2}>
              Create Ajo group
            </Button>
          </div>
        </form>
      </Modal>

      <Modal
        open={Boolean(payTarget)}
        onClose={() => setPayTarget(null)}
        title={
          payTarget
            ? `${payTarget.kind === 'payout' ? 'Pay out' : 'Record contribution'} — ${payTarget.group.name} (Round ${payTarget.round})`
            : ''
        }
      >
        {payTarget && (
          <form className="stack" onSubmit={(e) => void recordPayment(e)}>
            <SelectField
              label="Member organization"
              value={payTenantId}
              onChange={(e) => setPayTenantId(e.target.value)}
              disabled={payTarget.kind === 'payout'}
              required
            >
              {payTarget.group.members.map((m) => (
                <option key={m.tenantId} value={m.tenantId}>
                  Turn #{m.turn} — {m.companyName}
                </option>
              ))}
            </SelectField>
            <div className="form-grid">
              <TextField
                label="Amount (₦)"
                inputMode="decimal"
                value={payAmount}
                onChange={(e) => setPayAmount(e.target.value)}
                required
              />
              <TextField
                label="Payment date"
                type="date"
                value={payDate}
                onChange={(e) => setPayDate(e.target.value)}
                required
              />
            </div>
            <TextField
              label="Reference (optional)"
              value={payRef}
              onChange={(e) => setPayRef(e.target.value)}
              placeholder="Bank transfer ref"
            />
            <div className="modal-actions">
              <Button type="button" variant="ghost" onClick={() => setPayTarget(null)}>
                Cancel
              </Button>
              <Button type="submit" loading={saving}>
                Confirm {payTarget.kind}
              </Button>
            </div>
          </form>
        )}
      </Modal>
    </div>
  );
}
