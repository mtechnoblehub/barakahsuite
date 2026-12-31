'use client';

import {
  Alert,
  Badge,
  Button,
  buttonClass,
  Card,
  EmptyState,
  formatNaira,
  Modal,
  MoneyField,
  PageHead,
  parseNairaToKobo,
  SelectField,
  Skeleton,
  Stat,
  TextAreaField,
  TextField,
  useToast,
} from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useState, type FormEvent } from 'react';
import { api } from '@/lib/api';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';
import { coverageLabel } from '@/lib/takaful';
import { lagosToday } from '@/lib/invoice-form';

interface DashboardData {
  zakahOutstandingKobo: string;
  zakahOpenCount: number;
  purificationBalanceKobo: string;
  purificationInflowKobo: string;
  purificationDisbursedKobo: string;
  restrictedFundsBalanceKobo: string;
  unrestrictedFundsBalanceKobo: string;
  fundCount: number;
  waqfCapitalKobo: string;
  waqfAssetCount: number;
  qardOutstandingKobo: string;
  qardActiveCount: number;
  qardDisbursedKobo: string;
  qardReturnedKobo: string;
  zakahPaidKobo: string;
  cashWaqfPaidKobo: string;
  cashWaqfCount: number;
  takafulPolicyTypes: Array<{ coverage_type: string; count: number }>;
  fundingOutstandingKobo: string;
  fundingApprovedCount: number;
  investmentActiveCount: number;
  investmentPendingCount: number;
  investmentActiveKobo: string;
  purificationEntries: Array<{
    id: string;
    direction: 'inflow' | 'disbursement';
    amount_kobo: string;
    entry_date: string;
    source_or_recipient: string;
    notes: string;
    method: string;
  }>;
}

const today = () => lagosToday();

export default function HalalFinanceOverviewPage() {
  const toast = useToast();
  const qc = useQueryClient();
  const { can } = useSession();
  const q = useApi<DashboardData>('/islamic/dashboard');

  const [modalOpen, setModalOpen] = useState(false);
  const [direction, setDirection] = useState<'inflow' | 'disbursement'>('inflow');
  const [amount, setAmount] = useState('');
  const [entryDate, setEntryDate] = useState(today());
  const [party, setParty] = useState('');
  const [notes, setNotes] = useState('');
  const [busy, setBusy] = useState(false);

  const canCreate = can('islamic:fund:create');

  const submitPurification = async (e: FormEvent) => {
    e.preventDefault();
    const kobo = parseNairaToKobo(amount);
    if (!kobo || kobo <= 0n) {
      toast('Enter a valid positive amount.', 'danger');
      return;
    }
    setBusy(true);
    try {
      await api('/islamic/purification', {
        method: 'POST',
        body: {
          direction,
          amountKobo: kobo.toString(),
          entryDate,
          sourceOrRecipient: party,
          notes,
          method: 'bank_transfer',
        },
      });
      await qc.invalidateQueries();
      toast('Purification entry recorded', 'success');
      setModalOpen(false);
      setAmount('');
      setParty('');
      setNotes('');
    } catch (err) {
      toast((err as Error).message, 'danger');
    } finally {
      setBusy(false);
    }
  };

  const d = q.data;

  return (
    <>
      <PageHead
        title="Shariah Compliance & Halal Finance"
        sub="Zakah and Waqf paid, Purification Account, Qard Hasan, Takaful cover, funding and investments in one place."
        actions={
          canCreate && <Button onClick={() => setModalOpen(true)}>Record Purification Entry</Button>
        }
      />

      {q.isLoading && (
        <div className="stats">
          <Card>
            <Skeleton />
          </Card>
          <Card>
            <Skeleton />
          </Card>
          <Card>
            <Skeleton />
          </Card>
        </div>
      )}

      {d && (
        <>
          <h2 className="section-title">Zakah and charity</h2>
          <div className="stats">
            <Stat
              label="Zakah paid"
              value={formatNaira(d.zakahPaidKobo)}
              icon="landmark"
              hint={`${formatNaira(d.zakahOutstandingKobo)} still due on ${d.zakahOpenCount} open assessment(s)`}
            />
            <Stat
              label="Cash Waqf paid"
              value={formatNaira(d.cashWaqfPaidKobo)}
              icon="building-2"
              hint={`${d.cashWaqfCount} cash Waqf · ${formatNaira(d.waqfCapitalKobo)} total Waqf corpus`}
            />
            <Stat
              label="Purification Account"
              value={formatNaira(d.purificationBalanceKobo)}
              icon="shield-check"
              tone={BigInt(d.purificationBalanceKobo) > 0n ? 'danger' : undefined}
              hint={`Flagged ${formatNaira(d.purificationInflowKobo)} · Disbursed ${formatNaira(d.purificationDisbursedKobo)}`}
            />
            <Stat
              label="Restricted Funds"
              value={formatNaira(d.restrictedFundsBalanceKobo)}
              icon="hand-coins"
              hint={`Unrestricted: ${formatNaira(d.unrestrictedFundsBalanceKobo)} (${d.fundCount} funds)`}
            />
          </div>

          <h2 className="section-title">Financing and protection</h2>
          <div className="stats">
            <Stat
              label="Qard Hasan disbursed"
              value={formatNaira(d.qardDisbursedKobo)}
              icon="hand-coins"
              hint={`${d.qardActiveCount} active loan(s)`}
            />
            <Stat
              label="Qard Hasan returned"
              value={formatNaira(d.qardReturnedKobo)}
              icon="refresh-cw"
              hint={`${formatNaira(d.qardOutstandingKobo)} still to be returned`}
            />
            <Stat
              label="Takaful policies"
              value={d.takafulPolicyTypes.reduce((n, t) => n + t.count, 0)}
              icon="shield-check"
              hint={
                d.takafulPolicyTypes.length === 0
                  ? 'No active cover'
                  : d.takafulPolicyTypes
                      .map((t) => `${coverageLabel(t.coverage_type)} (${t.count})`)
                      .join(' · ')
              }
            />
            <Stat
              label="Funding outstanding"
              value={formatNaira(d.fundingOutstandingKobo)}
              icon="banknote"
              hint={`${d.fundingApprovedCount} approved funding request(s)`}
            />
            <Stat
              label="Investments"
              value={d.investmentActiveCount}
              icon="trending-up"
              hint={`${formatNaira(d.investmentActiveKobo)} invested${d.investmentPendingCount ? ` · ${d.investmentPendingCount} awaiting review` : ''}`}
            />
          </div>

          <Alert tone="info">
            Non-Shariah-compliant income (such as conventional bank interest) is segregated in the
            Purification Account and may only be disbursed to verified charitable causes.
          </Alert>

          <Card>
            <div className="card-head">
              <div>
                <h2>Purification Ledger (SHA-002 / FUND-013)</h2>
                <p className="small muted">
                  Track flagged non-compliant inflows and charitable purification disbursements.
                </p>
              </div>
              <div className="actions">
                <Link className={buttonClass('secondary')} href="/halal-finance/zakah-calculator">
                  Zakah Calculator
                </Link>
                <Link className={buttonClass('secondary')} href="/halal-finance/funds">
                  Funds &amp; Donations
                </Link>
              </div>
            </div>

            {d.purificationEntries.length === 0 ? (
              <EmptyState icon="shield-check" title="No purification entries recorded">
                Flagged non-Shariah income and charity disbursements appear here.
              </EmptyState>
            ) : (
              <div className="table-wrap stack">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Date</th>
                      <th>Type</th>
                      <th>Source / Charity Recipient</th>
                      <th>Notes</th>
                      <th className="num-col">Amount</th>
                    </tr>
                  </thead>
                  <tbody>
                    {d.purificationEntries.map((e) => (
                      <tr key={e.id}>
                        <td className="num">{e.entry_date}</td>
                        <td>
                          <Badge tone={e.direction === 'inflow' ? 'warning' : 'success'}>
                            {e.direction === 'inflow' ? 'Flagged inflow' : 'Charity disbursement'}
                          </Badge>
                        </td>
                        <td>{e.source_or_recipient}</td>
                        <td className="small muted">{e.notes}</td>
                        <td className="num num-col">{formatNaira(e.amount_kobo)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        </>
      )}

      <Modal open={modalOpen} onClose={() => setModalOpen(false)} title="Record Purification Entry">
        <form onSubmit={submitPurification} style={{ display: 'grid', gap: 14 }}>
          <SelectField
            label="Direction"
            value={direction}
            onChange={(e) => setDirection(e.target.value as 'inflow' | 'disbursement')}
          >
            <option value="inflow">Flag non-compliant income (inflow)</option>
            <option value="disbursement">Disburse purification to charity</option>
          </SelectField>
          <div className="form-row">
            <MoneyField
              label="Amount"
              required
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
            />
            <TextField
              label="Date"
              type="date"
              required
              value={entryDate}
              onChange={(e) => setEntryDate(e.target.value)}
            />
          </div>
          <TextField
            label={direction === 'inflow' ? 'Source of non-compliant income' : 'Charity recipient'}
            required
            value={party}
            onChange={(e) => setParty(e.target.value)}
          />
          <TextAreaField
            label="Explanation"
            required
            rows={3}
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
          />
          <div className="actions" style={{ justifyContent: 'flex-end' }}>
            <Button type="button" variant="secondary" onClick={() => setModalOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" loading={busy}>
              Save entry
            </Button>
          </div>
        </form>
      </Modal>
    </>
  );
}
