'use client';
import {
  Alert,
  Badge,
  Button,
  Card,
  EmptyState,
  formatNaira,
  Modal,
  Money,
  PageHead,
  Skeleton,
  useToast,
  plainLabel,
} from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { ActionForm, type FormAction, reverseAction } from '@/components/action-form';
import { PostingRequests } from '@/components/posting-requests';
import { api } from '@/lib/api';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';
import { useSubmit } from '@/lib/use-submit';
import { lagosToday } from '@/lib/invoice-form';

interface PettyCashFund {
  id: string;
  name: string;
  accountCode: string;
  accountName: string;
  custodianName: string | null;
  floatLimitKobo: string;
  singleVoucherLimitKobo: string | null;
  balanceKobo: string;
  replenishmentNeededKobo: string;
  isActive: boolean;
}

interface PettyCashVoucher {
  id: string;
  fundId: string;
  fundName: string;
  number: string;
  kind: 'fund' | 'expense' | 'replenish';
  date: string;
  payee: string | null;
  description: string;
  amountKobo: string;
  offsetAccountCode: string;
  offsetAccountName: string;
  status: 'posted' | 'reversed';
}

interface PettyCashCount {
  id: string;
  number: string;
  fundName: string;
  date: string;
  expectedKobo: string;
  countedKobo: string;
  differenceKobo: string;
  note: string | null;
  countedBy: string | null;
  surplusHeld: string;
  surplusWas: string | null;
}

interface AccountOption {
  id: string;
  code: string;
  name: string;
  type: string;
  isGroup?: boolean;
  isActive?: boolean;
}

const today = () => lagosToday();

export default function PettyCashPage() {
  const { can } = useSession();
  const toast = useToast();
  const qc = useQueryClient();
  const submit = useSubmit();

  const allowed = can('accounting:payment:read');
  const canManage = can('accounting:account:edit');
  const canPost = can('accounting:payment:create');

  const q = useApi<{
    funds: PettyCashFund[];
    vouchers: PettyCashVoucher[];
    counts: PettyCashCount[];
  }>('/accounting/petty-cash', undefined, { enabled: allowed });
  const accQ = useApi<{ accounts: AccountOption[] }>('/accounting/chart', undefined, {
    enabled: canPost,
  });

  const [action, setAction] = useState<FormAction | null>(null);
  const canReverse = can('accounting:payment:approve');
  const [showNewFund, setShowNewFund] = useState(false);
  const [fundName, setFundName] = useState('Head Office Petty Cash');
  const [floatNaira, setFloatNaira] = useState('50000');
  const [singleNaira, setSingleNaira] = useState('10000');

  const [voucherFund, setVoucherFund] = useState<PettyCashFund | null>(null);
  const [kind, setKind] = useState<'fund' | 'expense' | 'replenish'>('expense');
  const [vDate, setVDate] = useState(today());
  const [payee, setPayee] = useState('');
  const [desc, setDesc] = useState('');
  const [amountNaira, setAmountNaira] = useState('');
  const [expenseAccountId, setExpenseAccountId] = useState('');

  if (!allowed) {
    return <Alert tone="warning">You do not have permission to view petty cash.</Alert>;
  }

  const expenseAccounts = (accQ.data?.accounts ?? []).filter(
    (a) => !a.isGroup && a.isActive !== false && (a.type === 'expense' || a.type === 'asset'),
  );

  return (
    <>
      <PageHead
        title="Petty cash"
        sub="Keep cash for small costs, record what it is spent on, and top it up from the bank."
        actions={
          canManage ? (
            <Button variant="primary" onClick={() => setShowNewFund(true)}>
              New petty cash fund
            </Button>
          ) : undefined
        }
      />

      {q.isPending ? (
        <Skeleton lines={5} />
      ) : q.isError ? (
        <Alert tone="danger">{q.error.message}</Alert>
      ) : q.data.funds.length === 0 ? (
        <EmptyState title="No petty cash funds yet">
          Create a petty cash fund and set the most it can hold.
        </EmptyState>
      ) : (
        <div className="stack">
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fill, minmax(280px, 1fr))',
              gap: '1rem',
            }}
          >
            {q.data.funds.map((f) => (
              <Card key={f.id} title={f.name}>
                <div className="stack">
                  <div className="small muted">
                    Account {f.accountCode} · {f.accountName}
                  </div>
                  <div>
                    <div className="small muted">Current balance</div>
                    <strong>
                      <Money kobo={f.balanceKobo} />
                    </strong>
                  </div>
                  <div className="row" style={{ justifyContent: 'space-between' }}>
                    <span className="small muted">Float limit</span>
                    <Money kobo={f.floatLimitKobo} />
                  </div>
                  <div className="row" style={{ justifyContent: 'space-between' }}>
                    <span className="small muted">Replenishment needed</span>
                    <Money kobo={f.replenishmentNeededKobo} />
                  </div>
                  {canManage && (
                    <div className="actions">
                      <Button
                        small
                        variant="secondary"
                        onClick={() =>
                          setAction({
                            title: `Edit ${f.name}`,
                            path: `/accounting/petty-cash/funds/${f.id}`,
                            method: 'PATCH',
                            submit: 'Save changes',
                            done: 'Petty cash fund saved',
                            body: (v) => ({
                              ...v,
                              singleVoucherLimitKobo: v.singleVoucherLimitKobo ?? null,
                              isActive: v.isActive === 'yes',
                            }),
                            fields: [
                              { name: 'name', label: 'Fund name', value: f.name, min: 2 },
                              {
                                name: 'floatLimitKobo',
                                label: 'Most it can hold (₦)',
                                kind: 'money',
                                value: formatNaira(f.floatLimitKobo, { symbol: false }),
                              },
                              {
                                name: 'singleVoucherLimitKobo',
                                label: 'Limit for one voucher (₦)',
                                kind: 'money',
                                optional: true,
                                value: f.singleVoucherLimitKobo
                                  ? formatNaira(f.singleVoucherLimitKobo, { symbol: false })
                                  : '',
                              },
                              {
                                name: 'isActive',
                                label: 'In use',
                                kind: 'select',
                                value: f.isActive ? 'yes' : 'no',
                                options: [
                                  { value: 'yes', label: 'Yes' },
                                  { value: 'no', label: 'No' },
                                ],
                              },
                            ],
                          })
                        }
                      >
                        Edit
                      </Button>
                    </div>
                  )}
                  {canPost && f.isActive && (
                    <div className="actions">
                      <Button
                        small
                        variant="primary"
                        onClick={() => {
                          setVoucherFund(f);
                          setKind(BigInt(f.balanceKobo) === 0n ? 'fund' : 'expense');
                          setAmountNaira('');
                          setDesc('');
                          setPayee('');
                        }}
                      >
                        Post voucher
                      </Button>
                      <Button
                        small
                        variant="secondary"
                        onClick={() =>
                          setAction({
                            title: `Count ${f.name}`,
                            intro: `The books show ${formatNaira(f.balanceKobo)}. If the cash differs, someone else approves the difference before your books change.`,
                            path: `/accounting/petty-cash/funds/${f.id}/count`,
                            submit: 'Save count',
                            done: 'Count saved',
                            body: (v) => ({ ...v, countedKobo: v.countedKobo ?? '0' }),
                            fields: [
                              {
                                name: 'countedKobo',
                                label: 'Cash counted (₦)',
                                kind: 'money',
                                optional: true,
                                hint: 'Leave empty if there is none.',
                              },
                              {
                                name: 'note',
                                label: 'What you know about any difference',
                                optional: true,
                              },
                            ],
                          })
                        }
                      >
                        Count cash
                      </Button>
                    </div>
                  )}
                </div>
              </Card>
            ))}
          </div>

          <PostingRequests kinds={['petty_cash_count']} />
          {q.data.counts.length > 0 && (
            <Card title="Cash counts">
              <div className="table-wrap" tabIndex={0} role="region" aria-label="Cash counts">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Number</th>
                      <th>Date</th>
                      <th>Fund</th>
                      <th className="num-col">In the books</th>
                      <th className="num-col">Counted</th>
                      <th className="num-col">Difference</th>
                      <th>Note</th>
                      <th>
                        <span className="visually-hidden">Action</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {q.data.counts.map((c) => (
                      <tr key={c.id}>
                        <td>
                          <strong>{c.number}</strong>
                        </td>
                        <td>{c.date}</td>
                        <td>{c.fundName}</td>
                        <td className="num-col">
                          <Money kobo={c.expectedKobo} />
                        </td>
                        <td className="num-col">
                          <Money kobo={c.countedKobo} />
                        </td>
                        <td className="num-col">
                          <Money kobo={c.differenceKobo} />
                        </td>
                        <td className="small">
                          {c.note}
                          {c.surplusWas && (
                            <div className="muted">Extra cash moved to {c.surplusWas}</div>
                          )}
                          {c.surplusHeld !== '0' && (
                            <div className="muted">Extra cash held until it is explained</div>
                          )}
                        </td>
                        <td>
                          {c.surplusHeld !== '0' && canReverse && (
                            <Button
                              small
                              variant="secondary"
                              onClick={() =>
                                setAction({
                                  title: `Explain extra cash at ${c.number}`,
                                  intro: `${formatNaira(c.surplusHeld)} more than expected is held as money of unknown origin. Say what it was once you know.`,
                                  path: `/accounting/petty-cash/counts/${c.id}/surplus`,
                                  submit: 'Save',
                                  done: 'Extra cash explained',
                                  fields: [
                                    {
                                      name: 'accountId',
                                      label: 'What it was',
                                      kind: 'account',
                                      types: ['income', 'liability'],
                                    },
                                    { name: 'note', label: 'Explanation', min: 3 },
                                  ],
                                })
                              }
                            >
                              Explain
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

          <Card title="Recent petty cash vouchers">
            {q.data.vouchers.length === 0 ? (
              <p className="muted small">No vouchers posted yet.</p>
            ) : (
              <div
                className="table-wrap"
                tabIndex={0}
                role="region"
                aria-label="Petty cash vouchers"
              >
                <table className="table">
                  <thead>
                    <tr>
                      <th>Number</th>
                      <th>Date</th>
                      <th>Fund</th>
                      <th>Type</th>
                      <th>Description</th>
                      <th>Account</th>
                      <th className="num-col">Amount</th>
                      <th>Status</th>
                      <th>
                        <span className="visually-hidden">Action</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {q.data.vouchers.map((v) => (
                      <tr key={v.id}>
                        <td>
                          <strong>{v.number}</strong>
                        </td>
                        <td>{v.date}</td>
                        <td>{v.fundName}</td>
                        <td>
                          <Badge tone={v.kind === 'expense' ? 'warning' : 'info'}>
                            {plainLabel(v.kind)}
                          </Badge>
                        </td>
                        <td>
                          {v.description}
                          {v.payee && <div className="muted small">Payee: {v.payee}</div>}
                        </td>
                        <td className="small">
                          {v.offsetAccountCode} {v.offsetAccountName}
                        </td>
                        <td className="num-col">
                          <Money kobo={v.amountKobo} />
                        </td>
                        <td>
                          <Badge tone={v.status === 'posted' ? 'success' : 'neutral'}>
                            {plainLabel(v.status)}
                          </Badge>
                        </td>
                        <td>
                          {v.status === 'posted' && canReverse && (
                            <Button
                              small
                              variant="ghost"
                              onClick={() =>
                                setAction(
                                  reverseAction(
                                    `Reverse ${v.number}`,
                                    `/accounting/petty-cash/vouchers/${v.id}/reverse`,
                                    'The voucher stays in the list as reversed, and an opposite entry is posted in your books.',
                                    `${v.number} reversed`,
                                  ),
                                )
                              }
                            >
                              Reverse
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
        </div>
      )}

      {showNewFund && (
        <Modal open title="New petty cash fund" onClose={() => setShowNewFund(false)}>
          <form
            className="stack"
            onSubmit={(e) => {
              e.preventDefault();
              void submit.run(async () => {
                await api('/accounting/petty-cash/funds', {
                  method: 'POST',
                  body: {
                    name: fundName.trim(),
                    floatLimitKobo: String(Math.round((Number(floatNaira) || 0) * 100)),
                    singleVoucherLimitKobo: singleNaira
                      ? String(Math.round(Number(singleNaira) * 100))
                      : null,
                  },
                });
                await qc.invalidateQueries();
                setShowNewFund(false);
                toast('Petty cash fund created', 'success');
              });
            }}
          >
            {submit.message && <Alert tone="danger">{submit.message}</Alert>}
            <label className="field" htmlFor="pc-name">
              <span>Fund name</span>
              <input
                id="pc-name"
                className="input"
                required
                value={fundName}
                onChange={(e) => setFundName(e.target.value)}
              />
            </label>
            <label className="field" htmlFor="pc-float">
              <span>Most it can hold (₦)</span>
              <input
                id="pc-float"
                className="input"
                type="number"
                required
                min="1"
                step="0.01"
                value={floatNaira}
                onChange={(e) => setFloatNaira(e.target.value)}
              />
            </label>
            <label className="field" htmlFor="pc-single">
              <span>Single voucher limit (₦, optional)</span>
              <input
                id="pc-single"
                className="input"
                type="number"
                min="1"
                step="0.01"
                value={singleNaira}
                onChange={(e) => setSingleNaira(e.target.value)}
              />
            </label>
            <div className="actions">
              <Button type="button" variant="secondary" onClick={() => setShowNewFund(false)}>
                Cancel
              </Button>
              <Button type="submit" variant="primary" loading={submit.pending}>
                Create fund
              </Button>
            </div>
          </form>
        </Modal>
      )}

      {voucherFund && (
        <Modal
          open
          title={`Post voucher · ${voucherFund.name}`}
          onClose={() => setVoucherFund(null)}
        >
          <form
            className="stack"
            onSubmit={(e) => {
              e.preventDefault();
              void submit.run(async () => {
                await api(`/accounting/petty-cash/funds/${voucherFund.id}/vouchers`, {
                  method: 'POST',
                  body: {
                    kind,
                    date: vDate,
                    payee: payee.trim() || undefined,
                    description: desc.trim(),
                    amountKobo: String(Math.round((Number(amountNaira) || 0) * 100)),
                    expenseAccountId: kind === 'expense' ? expenseAccountId : undefined,
                  },
                });
                await qc.invalidateQueries();
                setVoucherFund(null);
                toast('Petty cash voucher posted', 'success');
              });
            }}
          >
            {submit.message && <Alert tone="danger">{submit.message}</Alert>}
            <label className="field" htmlFor="pcv-kind">
              <span>Voucher type</span>
              <select
                id="pcv-kind"
                className="input"
                value={kind}
                onChange={(e) => setKind(e.target.value as 'fund' | 'expense' | 'replenish')}
              >
                <option value="fund">Put in the first money from the bank</option>
                <option value="expense">Pay a small cost</option>
                <option value="replenish">Top up from the bank</option>
              </select>
            </label>
            <label className="field" htmlFor="pcv-date">
              <span>Date</span>
              <input
                id="pcv-date"
                className="input"
                type="date"
                required
                value={vDate}
                onChange={(e) => setVDate(e.target.value)}
              />
            </label>
            <label className="field" htmlFor="pcv-amt">
              <span>Amount (₦)</span>
              <input
                id="pcv-amt"
                className="input"
                type="number"
                required
                min="0.01"
                step="0.01"
                value={amountNaira}
                onChange={(e) => setAmountNaira(e.target.value)}
              />
            </label>
            {kind === 'expense' && (
              <label className="field" htmlFor="pcv-acc">
                <span>Expense / asset account</span>
                <select
                  id="pcv-acc"
                  className="input"
                  required
                  value={expenseAccountId}
                  onChange={(e) => setExpenseAccountId(e.target.value)}
                >
                  <option value="">Choose an account</option>
                  {expenseAccounts.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.code} — {a.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label className="field" htmlFor="pcv-payee">
              <span>Payee (optional)</span>
              <input
                id="pcv-payee"
                className="input"
                value={payee}
                onChange={(e) => setPayee(e.target.value)}
              />
            </label>
            <label className="field" htmlFor="pcv-desc">
              <span>Description</span>
              <input
                id="pcv-desc"
                className="input"
                required
                minLength={3}
                value={desc}
                onChange={(e) => setDesc(e.target.value)}
                placeholder="e.g. Office stationery and courier dispatch"
              />
            </label>
            <div className="actions">
              <Button type="button" variant="secondary" onClick={() => setVoucherFund(null)}>
                Cancel
              </Button>
              <Button type="submit" variant="primary" loading={submit.pending}>
                Post voucher
              </Button>
            </div>
          </form>
        </Modal>
      )}
      {action && <ActionForm key={action.path} action={action} onClose={() => setAction(null)} />}
    </>
  );
}
