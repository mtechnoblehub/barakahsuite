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
    confirmedSavingsKobo?: string;
    availableToWithdrawKobo?: string;
    ajoKobo: string;
    combinedKobo: string;
  };
  withdrawals?: Array<{
    id: string;
    amountKobo: string;
    reason: string;
    status: string;
    decisionNote: string | null;
    createdAt: string;
  }>;
  distributions?: Array<{
    id: string;
    title: string;
    periodLabel: string;
    basis: string;
    amountKobo: string;
    distributedAt: string | null;
  }>;
  groupOrders?: Array<{
    id: string;
    title: string;
    supplierName: string;
    itemDescription: string;
    unitPriceKobo: string;
    targetQuantity: number;
    closesOn: string;
    status: string;
    myQuantity: number;
    myTotalKobo: string;
  }>;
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
  const [wdOpen, setWdOpen] = useState(false);
  const [wdAmount, setWdAmount] = useState('');
  const [wdReason, setWdReason] = useState('');
  const [wdBank, setWdBank] = useState('');
  const [pledgeOrder, setPledgeOrder] = useState<{ id: string; title: string } | null>(null);
  const [pledgeQty, setPledgeQty] = useState('1');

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

  const requestWithdrawal = (e: FormEvent) => {
    e.preventDefault();
    const kobo = parseNairaToKobo(wdAmount);
    if (kobo === null || kobo <= 0n) return;
    void submit.run(async () => {
      await api('/accounting/cooperative-membership/withdrawals', {
        method: 'POST',
        body: {
          amountKobo: kobo.toString(),
          reason: wdReason.trim(),
          bankDetails: wdBank.trim() || undefined,
        },
      });
      toast('Withdrawal request sent to Barakah Suite Admin');
      setWdOpen(false);
      setWdAmount('');
      setWdReason('');
      setWdBank('');
      await qc.invalidateQueries({ queryKey: ['/accounting/cooperative-membership'] });
    });
  };

  const submitPledge = (e: FormEvent) => {
    e.preventDefault();
    if (!pledgeOrder) return;
    void submit.run(async () => {
      await api(`/accounting/cooperative-membership/group-orders/${pledgeOrder.id}/pledge`, {
        method: 'POST',
        body: { quantity: Number(pledgeQty) || 1 },
      });
      toast('Group-buying pledge saved');
      setPledgeOrder(null);
      setPledgeQty('1');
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

          <Card title="Withdrawal Requests">
            <div className="actions" style={{ marginBottom: 12 }}>
              <span className="muted small">
                Confirmed available to withdraw:{' '}
                <strong>
                  <Money kobo={q.data.totals.availableToWithdrawKobo ?? '0'} />
                </strong>
              </span>
              {canEdit && q.data.membership?.status === 'active' && (
                <Button small variant="secondary" onClick={() => setWdOpen(true)}>
                  Request withdrawal
                </Button>
              )}
            </div>
            {(q.data.withdrawals?.length ?? 0) === 0 ? (
              <p className="muted small">No withdrawal requests yet.</p>
            ) : (
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Reason</th>
                      <th>Status</th>
                      <th className="num-col">Amount</th>
                    </tr>
                  </thead>
                  <tbody>
                    {q.data.withdrawals!.map((w) => (
                      <tr key={w.id}>
                        <td>{w.reason}</td>
                        <td>
                          <Badge
                            tone={
                              w.status === 'paid' || w.status === 'approved'
                                ? 'success'
                                : w.status === 'rejected'
                                  ? 'danger'
                                  : 'warning'
                            }
                          >
                            {w.status}
                          </Badge>
                        </td>
                        <td className="num-col">
                          <Money kobo={w.amountKobo} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>

          {(q.data.distributions?.length ?? 0) > 0 && (
            <Card title="My Cooperative Surplus Distributions">
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Distribution</th>
                      <th>Period</th>
                      <th className="num-col">My Share</th>
                    </tr>
                  </thead>
                  <tbody>
                    {q.data.distributions!.map((d) => (
                      <tr key={d.id}>
                        <td>{d.title}</td>
                        <td>{d.periodLabel}</td>
                        <td className="num-col">
                          <Money kobo={d.amountKobo} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Card>
          )}

          {(q.data.groupOrders?.length ?? 0) > 0 && (
            <Card title="Group Buying / Bulk Orders">
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Pool</th>
                      <th>Supplier</th>
                      <th className="num-col">Unit price</th>
                      <th className="num-col">My pledge</th>
                      <th>Closes</th>
                      <th>Status</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {q.data.groupOrders!.map((o) => (
                      <tr key={o.id}>
                        <td>
                          <strong>{o.title}</strong>
                          <div className="muted small">{o.itemDescription}</div>
                        </td>
                        <td>{o.supplierName}</td>
                        <td className="num-col">
                          <Money kobo={o.unitPriceKobo} />
                        </td>
                        <td className="num-col">
                          {o.myQuantity > 0 ? (
                            <>
                              {o.myQuantity} (<Money kobo={o.myTotalKobo} />)
                            </>
                          ) : (
                            '—'
                          )}
                        </td>
                        <td>{showDate(o.closesOn)}</td>
                        <td>
                          <Badge tone={o.status === 'open' ? 'info' : 'neutral'}>{o.status}</Badge>
                        </td>
                        <td>
                          {o.status === 'open' && canEdit && (
                            <Button
                              small
                              onClick={() => {
                                setPledgeOrder({ id: o.id, title: o.title });
                                setPledgeQty(String(o.myQuantity || 1));
                              }}
                            >
                              {o.myQuantity > 0 ? 'Update pledge' : 'Join pool'}
                            </Button>
                          )}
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

      <Modal open={wdOpen} onClose={() => setWdOpen(false)} title="Request savings withdrawal">
        <form className="stack" onSubmit={requestWithdrawal}>
          <TextField
            label="Amount (₦)"
            inputMode="decimal"
            value={wdAmount}
            onChange={(e) => setWdAmount(e.target.value)}
            required
          />
          <TextField
            label="Reason"
            value={wdReason}
            onChange={(e) => setWdReason(e.target.value)}
            required
          />
          <TextField
            label="Bank account details (optional)"
            value={wdBank}
            onChange={(e) => setWdBank(e.target.value)}
            placeholder="Bank name & account number"
          />
          <div className="modal-actions">
            <Button type="button" variant="secondary" onClick={() => setWdOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" loading={submit.pending}>
              Submit request
            </Button>
          </div>
        </form>
      </Modal>

      <Modal
        open={Boolean(pledgeOrder)}
        onClose={() => setPledgeOrder(null)}
        title={pledgeOrder ? `Join group buy — ${pledgeOrder.title}` : ''}
      >
        <form className="stack" onSubmit={submitPledge}>
          <TextField
            label="Quantity to pledge"
            type="number"
            value={pledgeQty}
            onChange={(e) => setPledgeQty(e.target.value)}
            required
          />
          <div className="modal-actions">
            <Button type="button" variant="secondary" onClick={() => setPledgeOrder(null)}>
              Cancel
            </Button>
            <Button type="submit" loading={submit.pending}>
              Save pledge
            </Button>
          </div>
        </form>
      </Modal>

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
