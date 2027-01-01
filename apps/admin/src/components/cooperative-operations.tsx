'use client';
import {
  Badge,
  Button,
  Card,
  Modal,
  Money,
  SelectField,
  TextField,
  parseNairaToKobo,
  useToast,
} from '@barakah/ui';
import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { act, get } from '@/lib/api';

interface SavingEntry {
  id: string;
  companyName: string;
  kind: 'savings' | 'ajo_collection';
  amountKobo: string;
  date: string;
  reference: string | null;
  status: 'recorded' | 'confirmed';
}

interface WithdrawalReq {
  id: string;
  companyName: string;
  amountKobo: string;
  reason: string;
  bankDetails: string | null;
  status: 'pending' | 'approved' | 'paid' | 'rejected';
  createdAt: string;
}

interface SurplusDist {
  id: string;
  title: string;
  periodLabel: string;
  basis: 'equal' | 'savings_pro_rata';
  totalKobo: string;
  status: 'draft' | 'distributed' | 'cancelled';
  lines: Array<{ tenantId: string; companyName: string; amountKobo: string }>;
}

interface GroupOrder {
  id: string;
  title: string;
  supplierName: string;
  itemDescription: string;
  unitPriceKobo: string;
  targetQuantity: number;
  pledgedQuantity: number;
  pledgedKobo: string;
  closesOn: string;
  status: 'open' | 'ordered' | 'delivered' | 'cancelled';
}

export function CooperativeOperations() {
  const toast = useToast();
  const [savings, setSavings] = useState<SavingEntry[]>([]);
  const [withdrawals, setWithdrawals] = useState<WithdrawalReq[]>([]);
  const [distributions, setDistributions] = useState<SurplusDist[]>([]);
  const [orders, setOrders] = useState<GroupOrder[]>([]);
  const [busy, setBusy] = useState(false);

  // Surplus modal
  const [distOpen, setDistOpen] = useState(false);
  const [distTitle, setDistTitle] = useState('');
  const [distPeriod, setDistPeriod] = useState('FY 2027');
  const [distTotal, setDistTotal] = useState('');
  const [distBasis, setDistBasis] = useState<'savings_pro_rata' | 'equal'>('savings_pro_rata');

  // Group order modal
  const [orderOpen, setOrderOpen] = useState(false);
  const [orderTitle, setOrderTitle] = useState('');
  const [orderSupplier, setOrderSupplier] = useState('');
  const [orderItem, setOrderItem] = useState('');
  const [orderPrice, setOrderPrice] = useState('');
  const [orderQty, setOrderQty] = useState('50');
  const [orderCloses, setOrderCloses] = useState(new Date().toISOString().slice(0, 10));

  const load = useCallback(() => {
    void Promise.all([
      get<{ entries: SavingEntry[] }>('/admin/cooperative/savings'),
      get<{ withdrawals: WithdrawalReq[] }>('/admin/cooperative/withdrawals'),
      get<{ distributions: SurplusDist[] }>('/admin/cooperative/distributions'),
      get<{ orders: GroupOrder[] }>('/admin/cooperative/group-orders'),
    ]).then(([s, w, d, o]) => {
      setSavings(s.entries);
      setWithdrawals(w.withdrawals);
      setDistributions(d.distributions);
      setOrders(o.orders);
    });
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const confirmSaving = async (id: string) => {
    setBusy(true);
    try {
      await act('PATCH', `/admin/cooperative/savings/${id}/confirm`, {});
      toast('Contribution confirmed');
      load();
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Failed', 'danger');
    } finally {
      setBusy(false);
    }
  };

  const decideWithdrawal = async (id: string, status: 'approved' | 'paid' | 'rejected') => {
    setBusy(true);
    try {
      await act('PATCH', `/admin/cooperative/withdrawals/${id}`, { status });
      toast(`Withdrawal marked ${status}`);
      load();
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Failed', 'danger');
    } finally {
      setBusy(false);
    }
  };

  const createDist = async (e: FormEvent) => {
    e.preventDefault();
    const kobo = parseNairaToKobo(distTotal);
    if (!kobo || kobo <= 0n) return;
    setBusy(true);
    try {
      await act('POST', '/admin/cooperative/distributions', {
        title: distTitle.trim(),
        periodLabel: distPeriod.trim(),
        totalKobo: kobo.toString(),
        basis: distBasis,
      });
      toast('Surplus distribution drafted');
      setDistOpen(false);
      setDistTitle('');
      setDistTotal('');
      load();
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Failed', 'danger');
    } finally {
      setBusy(false);
    }
  };

  const releaseDist = async (id: string) => {
    setBusy(true);
    try {
      await act('POST', `/admin/cooperative/distributions/${id}/distribute`, {});
      toast('Surplus distributed to member organizations');
      load();
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Failed', 'danger');
    } finally {
      setBusy(false);
    }
  };

  const createOrder = async (e: FormEvent) => {
    e.preventDefault();
    const kobo = parseNairaToKobo(orderPrice);
    if (!kobo || kobo <= 0n) return;
    setBusy(true);
    try {
      await act('POST', '/admin/cooperative/group-orders', {
        title: orderTitle.trim(),
        supplierName: orderSupplier.trim(),
        itemDescription: orderItem.trim(),
        unitPriceKobo: kobo.toString(),
        targetQuantity: Number(orderQty) || 1,
        closesOn: orderCloses,
      });
      toast('Group-buying pool opened');
      setOrderOpen(false);
      setOrderTitle('');
      setOrderSupplier('');
      setOrderItem('');
      setOrderPrice('');
      load();
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Failed', 'danger');
    } finally {
      setBusy(false);
    }
  };

  const setOrderStatus = async (id: string, status: 'ordered' | 'delivered' | 'cancelled') => {
    setBusy(true);
    try {
      await act('PATCH', `/admin/cooperative/group-orders/${id}`, { status });
      toast(`Group order marked ${status}`);
      load();
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Failed', 'danger');
    } finally {
      setBusy(false);
    }
  };

  const pendingSavings = savings.filter((s) => s.status === 'recorded');

  return (
    <div className="stack">
      <Card title={`Member Savings & Ajo Verification (${pendingSavings.length} pending)`}>
        {savings.length === 0 ? (
          <p className="muted" style={{ margin: 0 }}>
            No member-logged savings or Ajo entries yet.
          </p>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Organization</th>
                  <th>Type</th>
                  <th>Ref</th>
                  <th className="num-col">Amount</th>
                  <th>Status</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {savings.slice(0, 30).map((s) => (
                  <tr key={s.id}>
                    <td>{s.date}</td>
                    <td>{s.companyName}</td>
                    <td>{s.kind === 'ajo_collection' ? 'Ajo' : 'Savings'}</td>
                    <td>{s.reference ?? '—'}</td>
                    <td className="num-col">
                      <Money kobo={s.amountKobo} />
                    </td>
                    <td>
                      <Badge tone={s.status === 'confirmed' ? 'success' : 'warning'}>
                        {s.status}
                      </Badge>
                    </td>
                    <td>
                      {s.status === 'recorded' && (
                        <Button small disabled={busy} onClick={() => void confirmSaving(s.id)}>
                          Confirm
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

      <Card
        title={`Member Withdrawal Requests (${withdrawals.filter((w) => w.status === 'pending').length} pending)`}
      >
        {withdrawals.length === 0 ? (
          <p className="muted" style={{ margin: 0 }}>
            No withdrawal requests submitted yet.
          </p>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Organization</th>
                  <th>Reason & bank details</th>
                  <th className="num-col">Amount</th>
                  <th>Status</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {withdrawals.map((w) => (
                  <tr key={w.id}>
                    <td>{w.companyName}</td>
                    <td>
                      <div>{w.reason}</div>
                      {w.bankDetails && <div className="muted small">{w.bankDetails}</div>}
                    </td>
                    <td className="num-col">
                      <Money kobo={w.amountKobo} />
                    </td>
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
                    <td>
                      <div className="actions">
                        {w.status === 'pending' && (
                          <>
                            <Button
                              small
                              disabled={busy}
                              onClick={() => void decideWithdrawal(w.id, 'approved')}
                            >
                              Approve
                            </Button>
                            <Button
                              small
                              variant="ghost"
                              disabled={busy}
                              onClick={() => void decideWithdrawal(w.id, 'rejected')}
                            >
                              Reject
                            </Button>
                          </>
                        )}
                        {w.status === 'approved' && (
                          <Button
                            small
                            disabled={busy}
                            onClick={() => void decideWithdrawal(w.id, 'paid')}
                          >
                            Mark paid
                          </Button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Card title={`Central Surplus / Dividend Distributions (${distributions.length})`}>
        <div className="actions" style={{ marginBottom: 12 }}>
          <Button small onClick={() => setDistOpen(true)}>
            New surplus distribution
          </Button>
        </div>
        {distributions.length === 0 ? (
          <p className="muted" style={{ margin: 0 }}>
            No surplus distributions created yet.
          </p>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Title</th>
                  <th>Period</th>
                  <th>Basis</th>
                  <th className="num-col">Total</th>
                  <th>Members</th>
                  <th>Status</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {distributions.map((d) => (
                  <tr key={d.id}>
                    <td>{d.title}</td>
                    <td>{d.periodLabel}</td>
                    <td>{d.basis === 'savings_pro_rata' ? 'Savings pro-rata' : 'Equal'}</td>
                    <td className="num-col">
                      <Money kobo={d.totalKobo} />
                    </td>
                    <td>{d.lines.length}</td>
                    <td>
                      <Badge tone={d.status === 'distributed' ? 'success' : 'warning'}>
                        {d.status}
                      </Badge>
                    </td>
                    <td>
                      {d.status === 'draft' && (
                        <Button small disabled={busy} onClick={() => void releaseDist(d.id)}>
                          Release to members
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

      <Card title={`Central Group Buying / Bulk Orders (${orders.length})`}>
        <div className="actions" style={{ marginBottom: 12 }}>
          <Button small onClick={() => setOrderOpen(true)}>
            Open group-buying pool
          </Button>
        </div>
        {orders.length === 0 ? (
          <p className="muted" style={{ margin: 0 }}>
            No group-buying pools opened yet.
          </p>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Pool</th>
                  <th>Supplier</th>
                  <th className="num-col">Unit price</th>
                  <th className="num-col">Pledged / Target</th>
                  <th>Closes</th>
                  <th>Status</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {orders.map((o) => (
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
                      {o.pledgedQuantity} / {o.targetQuantity}
                    </td>
                    <td>{o.closesOn}</td>
                    <td>
                      <Badge
                        tone={
                          o.status === 'open'
                            ? 'info'
                            : o.status === 'delivered'
                              ? 'success'
                              : 'neutral'
                        }
                      >
                        {o.status}
                      </Badge>
                    </td>
                    <td>
                      <div className="actions">
                        {o.status === 'open' && (
                          <Button
                            small
                            disabled={busy}
                            onClick={() => void setOrderStatus(o.id, 'ordered')}
                          >
                            Mark ordered
                          </Button>
                        )}
                        {o.status === 'ordered' && (
                          <Button
                            small
                            disabled={busy}
                            onClick={() => void setOrderStatus(o.id, 'delivered')}
                          >
                            Mark delivered
                          </Button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Modal open={distOpen} onClose={() => setDistOpen(false)} title="Draft surplus distribution">
        <form className="stack" onSubmit={(e) => void createDist(e)}>
          <TextField
            label="Title"
            value={distTitle}
            onChange={(e) => setDistTitle(e.target.value)}
            placeholder="e.g. Annual Cooperative Surplus 2027"
            required
          />
          <div className="form-grid">
            <TextField
              label="Period label"
              value={distPeriod}
              onChange={(e) => setDistPeriod(e.target.value)}
              required
            />
            <TextField
              label="Total surplus (₦)"
              inputMode="decimal"
              value={distTotal}
              onChange={(e) => setDistTotal(e.target.value)}
              required
            />
            <SelectField
              label="Allocation basis"
              value={distBasis}
              onChange={(e) => setDistBasis(e.target.value as 'savings_pro_rata' | 'equal')}
            >
              <option value="savings_pro_rata">Pro-rata by confirmed savings</option>
              <option value="equal">Equal across active members</option>
            </SelectField>
          </div>
          <div className="modal-actions">
            <Button type="button" variant="ghost" onClick={() => setDistOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" loading={busy}>
              Draft distribution
            </Button>
          </div>
        </form>
      </Modal>

      <Modal open={orderOpen} onClose={() => setOrderOpen(false)} title="Open group-buying pool">
        <form className="stack" onSubmit={(e) => void createOrder(e)}>
          <TextField
            label="Pool title"
            value={orderTitle}
            onChange={(e) => setOrderTitle(e.target.value)}
            placeholder="e.g. Bulk Solar Panels 550W"
            required
          />
          <TextField
            label="Supplier name"
            value={orderSupplier}
            onChange={(e) => setOrderSupplier(e.target.value)}
            required
          />
          <TextField
            label="Item description"
            value={orderItem}
            onChange={(e) => setOrderItem(e.target.value)}
            required
          />
          <div className="form-grid">
            <TextField
              label="Negotiated unit price (₦)"
              inputMode="decimal"
              value={orderPrice}
              onChange={(e) => setOrderPrice(e.target.value)}
              required
            />
            <TextField
              label="Target quantity"
              type="number"
              value={orderQty}
              onChange={(e) => setOrderQty(e.target.value)}
              required
            />
            <TextField
              label="Closes on"
              type="date"
              value={orderCloses}
              onChange={(e) => setOrderCloses(e.target.value)}
              required
            />
          </div>
          <div className="modal-actions">
            <Button type="button" variant="ghost" onClick={() => setOrderOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" loading={busy}>
              Open pool
            </Button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
