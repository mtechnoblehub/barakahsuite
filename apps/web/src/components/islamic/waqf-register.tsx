'use client';

import {
  Alert,
  Badge,
  Button,
  Card,
  EmptyState,
  formatNaira,
  Modal,
  MoneyField,
  PageHead,
  parseNairaToKobo,
  RowActions,
  SelectField,
  Skeleton,
  TextAreaField,
  TextField,
  useToast,
  plainLabel,
} from '@barakah/ui';
import { WAQF_ASSET_TYPES, type WaqfAssetType, type WaqfTxnType } from '@barakah/contracts';
import { useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { api } from '@/lib/api';
import { lagosToday as today } from '@/lib/invoice-form';
import { useApi } from '@/lib/queries';
import { Attachments } from '@/components/attachments';
import { useSession } from '@/lib/session';
import { ExportRows, nairaCell } from '@/components/list-export';
import { Actions, formStyle } from '@/components/foundation/forms';
import type { FundsData } from '@/lib/foundation';

interface Named {
  name: string;
  sharePercent?: number;
}
/** One beneficiary on a line, with a share if the deed gives one: "Orphans home, 60%". */
const readBeneficiaries = (text: string): Named[] =>
  text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const m = /^(.*?)[,\s]+(\d+(?:\.\d+)?)\s*%$/.exec(l);
      return m ? { name: m[1]!.trim(), sharePercent: Number(m[2]) } : { name: l };
    });
const beneficiaryText = (b: Named) =>
  b.sharePercent === undefined ? b.name : `${b.name}, ${b.sharePercent}%`;

interface WaqfData {
  assets: Array<{
    id: string;
    asset_code: string;
    name: string;
    asset_type: string;
    capital_value_kobo: string;
    purpose: string;
    acquired_date: string;
    acquisition_type?: 'purchased' | 'built' | 'donated';
    donor_name?: string | null;
    deed_reference: string | null;
    deed_date: string | null;
    beneficiaries: Named[];
    documents: number;
    fund_id: string | null;
    fund_name: string | null;
    book_value_kobo: string | null;
    total_income_kobo: string;
    total_expense_kobo: string;
    total_distributed_kobo: string;
    distributableIncomeKobo: string;
  }>;
}

/**
 * The Waqf asset register: endowed assets whose capital is preserved, with their income, upkeep and distributions.
 * The business Halal Finance screen shows it as a page; the charity Waqf fund screen embeds it as a section.
 */
export function WaqfRegister({ embedded = false }: { embedded?: boolean }) {
  const toast = useToast();
  const qc = useQueryClient();
  const { can } = useSession();
  const q = useApi<WaqfData>('/islamic/waqf');
  const [txnBen, setTxnBen] = useState('');

  const [assetOpen, setAssetOpen] = useState(false);
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [type, setType] = useState<WaqfAssetType>('building');
  const [cap, setCap] = useState('');
  const [purpose, setPurpose] = useState('');
  const [acqDate, setAcqDate] = useState(today());
  const [acquisition, setAcquisition] = useState<'purchased' | 'built' | 'donated'>('donated');
  const [donorName, setDonorName] = useState('');

  const [deedRef, setDeedRef] = useState('');
  const [deedDate, setDeedDate] = useState('');
  const [named, setNamed] = useState('');
  const [deed, setDeed] = useState<WaqfData['assets'][number] | null>(null);
  const deedBody = {
    deedReference: deedRef.trim(),
    deedDate: deedDate || null,
    beneficiaries: readBeneficiaries(named),
  };

  const [txnTarget, setTxnTarget] = useState<WaqfData['assets'][number] | null>(null);
  const [txnType, setTxnType] = useState<WaqfTxnType>('income');
  const [authority, setAuthority] = useState('');
  const [fundId, setFundId] = useState('');
  const [booking, setBooking] = useState<WaqfData['assets'][number] | null>(null);
  const [bookFund, setBookFund] = useState('');
  const [bookDate, setBookDate] = useState(today());
  const fq = useApi<FundsData>('/islamic/funds', undefined, {
    enabled: can('islamic:fund:read'),
  });
  const waqfFunds = (fq.data?.funds ?? []).filter(
    (f) => f.fund_type === 'waqf' && f.posting === 'dedicated',
  );
  const [txnAmt, setTxnAmt] = useState('');
  const [txnDate, setTxnDate] = useState(today());
  const [txnDesc, setTxnDesc] = useState('');
  const [busy, setBusy] = useState(false);

  const refresh = () => qc.invalidateQueries();
  const canSeeBeneficiaries = can('islamic:disbursement:read');
  const bq = useApi<{ beneficiaries: Array<{ id: string; name: string; status: string }> }>(
    '/islamic/disbursements',
    undefined,
    { enabled: Boolean(txnTarget) && txnType === 'distribution' && canSeeBeneficiaries },
  );

  const createAsset = async (e: FormEvent) => {
    e.preventDefault();
    const kobo = parseNairaToKobo(cap);
    if (!kobo || kobo <= 0n) {
      toast('Enter a valid capital value.', 'danger');
      return;
    }
    setBusy(true);
    try {
      await api('/islamic/waqf/assets', {
        method: 'POST',
        body: {
          assetCode: code,
          name,
          assetType: type,
          capitalValueKobo: kobo.toString(),
          purpose,
          acquiredDate: acqDate,
          acquisitionType: acquisition,
          donorName: acquisition === 'donated' ? donorName.trim() || undefined : undefined,
          fundId: fundId || undefined,
          ...deedBody,
        },
      });
      await refresh();
      toast('Waqf asset registered', 'success');
      setAssetOpen(false);
      setCode('');
      setName('');
      setCap('');
      setPurpose('');
    } catch (err) {
      toast((err as Error).message, 'danger');
    } finally {
      setBusy(false);
    }
  };

  const recordTxn = async (e: FormEvent) => {
    e.preventDefault();
    if (!txnTarget) return;
    const kobo = parseNairaToKobo(txnAmt);
    if (!kobo || kobo <= 0n) {
      toast('Enter a valid amount.', 'danger');
      return;
    }
    setBusy(true);
    try {
      await api(`/islamic/waqf/assets/${txnTarget.id}/transactions`, {
        method: 'POST',
        body: {
          txnType,
          amountKobo: kobo.toString(),
          txnDate,
          description: txnDesc,
          beneficiaryId: txnType === 'distribution' && txnBen ? txnBen : undefined,
          authority: txnType === 'expense' ? authority.trim() || undefined : undefined,
        },
      });
      await refresh();
      toast('Waqf transaction recorded', 'success');
      setTxnTarget(null);
      setTxnAmt('');
      setTxnDesc('');
      setTxnBen('');
      setAuthority('');
    } catch (err) {
      toast((err as Error).message, 'danger');
    } finally {
      setBusy(false);
    }
  };

  const openDeed = (a: WaqfData['assets'][number] | null) => {
    setDeedRef(a?.deed_reference ?? '');
    setDeedDate(a?.deed_date ?? '');
    setNamed((a?.beneficiaries ?? []).map(beneficiaryText).join('\n'));
    if (a) setDeed(a);
    else setAssetOpen(true);
  };
  const saveDeed = async (e: FormEvent) => {
    e.preventDefault();
    if (!deed) return;
    setBusy(true);
    try {
      await api(`/islamic/waqf/assets/${deed.id}`, { method: 'PATCH', body: deedBody });
      await refresh();
      toast('Deed and beneficiaries saved', 'success');
      setDeed(null);
    } catch (err) {
      toast((err as Error).message, 'danger');
    } finally {
      setBusy(false);
    }
  };
  const deedFields = (
    <>
      <div className="form-row">
        <TextField
          label="Deed reference (optional)"
          value={deedRef}
          maxLength={120}
          onChange={(e) => setDeedRef(e.target.value)}
        />
        <TextField
          label="Deed date"
          type="date"
          value={deedDate}
          onChange={(e) => setDeedDate(e.target.value)}
        />
      </div>
      <TextAreaField
        label="Named beneficiaries (optional)"
        value={named}
        onChange={(e) => setNamed(e.target.value)}
        hint="One on each line. Add a share if the deed gives one: Orphans home, 60%"
      />
    </>
  );

  const intoBooks = async (e: FormEvent) => {
    e.preventDefault();
    if (!booking) return;
    setBusy(true);
    try {
      await api(`/islamic/waqf/assets/${booking.id}/into-books`, {
        method: 'POST',
        body: { date: bookDate, fundId: bookFund || undefined },
      });
      await refresh();
      toast('The asset is now part of its Waqf fund', 'success');
      setBooking(null);
    } catch (err) {
      toast((err as Error).message, 'danger');
    } finally {
      setBusy(false);
    }
  };

  const assets = q.data?.assets ?? [];

  const addAsset = (
    <div className="actions">
      <ExportRows
        fileName="waqf-assets"
        rows={q.data?.assets}
        columns={[
          { title: 'Code', value: (r) => r.asset_code },
          { title: 'Asset', value: (r) => r.name },
          { title: 'Type', value: (r) => r.asset_type },
          { title: 'How it came', value: (r) => r.acquisition_type ?? 'donated' },
          { title: 'Donor', value: (r) => r.donor_name ?? '' },
          { title: 'Deed reference', value: (r) => r.deed_reference ?? '' },
          { title: 'Deed date', value: (r) => r.deed_date ?? '' },
          {
            title: 'Beneficiaries',
            value: (r) => r.beneficiaries.map(beneficiaryText).join('; '),
          },
          { title: 'Fund', value: (r) => r.fund_name ?? '' },
          {
            title: 'Value in the books',
            value: (r) => (r.book_value_kobo ? nairaCell(r.book_value_kobo) : ''),
          },
          { title: 'Purpose', value: (r) => r.purpose },
          { title: 'Acquired', value: (r) => r.acquired_date },
          { title: 'Capital (preserved)', value: (r) => nairaCell(r.capital_value_kobo) },
          { title: 'Income', value: (r) => nairaCell(r.total_income_kobo) },
          { title: 'Upkeep', value: (r) => nairaCell(r.total_expense_kobo) },
          { title: 'Distributed', value: (r) => nairaCell(r.total_distributed_kobo) },
          { title: 'Available to distribute', value: (r) => nairaCell(r.distributableIncomeKobo) },
        ]}
      />
      {can('islamic:waqf:create') && <Button onClick={() => openDeed(null)}>Add Waqf Asset</Button>}
    </div>
  );

  return (
    <>
      {!embedded && (
        <>
          <PageHead
            title="Waqf Asset Register"
            sub="Preserve Waqf capital corpus permanently while tracking asset income, upkeep, and beneficiary distributions."
            actions={addAsset}
          />
          <Alert tone="info">
            Waqf capital is permanently preserved; distributions are strictly capped at net positive
            distributable income.
          </Alert>
        </>
      )}

      {q.isLoading && (
        <Card>
          <Skeleton />
        </Card>
      )}

      {!q.isLoading && (
        <Card title={embedded ? undefined : 'Waqf Assets'}>
          {embedded && (
            <div className="card-head">
              <div>
                <h2>Endowed assets</h2>
                <p className="small muted">
                  Land, buildings, equipment and cash endowed as Waqf. The capital is never spent;
                  only net income can be distributed.
                </p>
              </div>
              {addAsset}
            </div>
          )}
          {assets.length === 0 ? (
            <EmptyState icon="building-2" title="No Waqf assets registered" />
          ) : (
            <div className="table-wrap stack">
              <table className="table">
                <thead>
                  <tr>
                    <th>Asset</th>
                    <th className="num-col">Preserved Capital</th>
                    <th className="num-col">Income</th>
                    <th className="num-col">Distributed</th>
                    <th className="num-col">Distributable</th>
                    <th className="num-col">Action</th>
                  </tr>
                </thead>
                <tbody>
                  {assets.map((a) => (
                    <tr key={a.id}>
                      <td>
                        <strong>
                          {a.asset_code} · {a.name}
                        </strong>
                        <div className="small muted">
                          {a.asset_type.replace(/_/g, ' ')} · {a.purpose}
                        </div>
                        <div className="small muted">
                          {a.acquisition_type === 'purchased'
                            ? 'Bought'
                            : a.acquisition_type === 'built'
                              ? 'Built'
                              : `Donated${a.donor_name ? ` by ${a.donor_name}` : ''}`}
                          {a.fund_name ? `, ${a.fund_name}` : ''}
                        </div>
                        {(a.deed_reference || a.documents > 0) && (
                          <div className="small muted">
                            {[
                              a.deed_reference && `Deed ${a.deed_reference}`,
                              a.documents > 0 &&
                                `${a.documents} ${a.documents === 1 ? 'document' : 'documents'}`,
                            ]
                              .filter(Boolean)
                              .join(', ')}
                          </div>
                        )}
                        {a.beneficiaries.length > 0 && (
                          <div className="small muted">
                            For {a.beneficiaries.map(beneficiaryText).join('; ')}
                          </div>
                        )}
                        {!a.fund_id && <Badge tone="warning">Not in your books</Badge>}
                      </td>
                      <td className="num num-col">
                        {formatNaira(a.capital_value_kobo)}
                        {a.book_value_kobo &&
                          a.book_value_kobo !== '0' &&
                          a.book_value_kobo !== a.capital_value_kobo && (
                            <div className="small muted">Now {formatNaira(a.book_value_kobo)}</div>
                          )}
                      </td>
                      <td className="num num-col">{formatNaira(a.total_income_kobo)}</td>
                      <td className="num num-col">{formatNaira(a.total_distributed_kobo)}</td>
                      <td className="num num-col">{formatNaira(a.distributableIncomeKobo)}</td>
                      <td className="num-col">
                        <RowActions
                          title={a.name}
                          sub={a.asset_code}
                          actions={[
                            {
                              label: 'Record entry',
                              hidden: !can('islamic:waqf:create'),
                              onSelect: () => {
                                setTxnType('income');
                                setTxnTarget(a);
                              },
                            },
                            {
                              label: 'Deed and beneficiaries',
                              hidden: !can('islamic:waqf:create'),
                              onSelect: () => openDeed(a),
                            },
                            {
                              label: 'Bring into the books',
                              hidden: Boolean(a.fund_id) || !can('islamic:waqf:edit'),
                              onSelect: () => {
                                setBookFund(waqfFunds[0]?.id ?? '');
                                setBooking(a);
                              },
                            },
                          ]}
                        />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      )}

      <Modal open={assetOpen} onClose={() => setAssetOpen(false)} title="Register Waqf Asset">
        <form onSubmit={createAsset} style={{ display: 'grid', gap: 12 }}>
          <div className="form-row">
            <TextField
              label="Asset code"
              required
              value={code}
              onChange={(e) => setCode(e.target.value)}
            />
            <SelectField
              label="Asset type"
              value={type}
              onChange={(e) => setType(e.target.value as WaqfAssetType)}
            >
              {WAQF_ASSET_TYPES.map((t) => (
                <option key={t} value={t}>
                  {plainLabel(t)}
                </option>
              ))}
            </SelectField>
          </div>
          <TextField
            label="Asset name"
            required
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <div className="form-row">
            <SelectField
              label="How it came"
              value={acquisition}
              onChange={(e) => setAcquisition(e.target.value as 'purchased' | 'built' | 'donated')}
            >
              <option value="donated">Donated (endowed by a donor)</option>
              <option value="purchased">Bought with Waqf money</option>
              <option value="built">Built or constructed</option>
            </SelectField>
            {acquisition === 'donated' && (
              <TextField
                label="Donated by (optional)"
                value={donorName}
                onChange={(e) => setDonorName(e.target.value)}
              />
            )}
          </div>
          <div className="form-row">
            <MoneyField
              label="Capital value"
              required
              value={cap}
              onChange={(e) => setCap(e.target.value)}
            />
            <TextField
              label="Acquired date"
              type="date"
              required
              value={acqDate}
              onChange={(e) => setAcqDate(e.target.value)}
            />
          </div>
          {waqfFunds.length > 0 && (
            <SelectField
              label="Waqf fund"
              value={fundId}
              onChange={(e) => setFundId(e.target.value)}
              hint="Choosing a fund puts the asset in your books"
            >
              <option value="">None, keep it in this register only</option>
              {waqfFunds.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.name}
                </option>
              ))}
            </SelectField>
          )}
          <TextField
            label="Endowment purpose"
            required
            value={purpose}
            onChange={(e) => setPurpose(e.target.value)}
          />
          {deedFields}
          <div className="actions" style={{ justifyContent: 'flex-end' }}>
            <Button type="button" variant="secondary" onClick={() => setAssetOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" loading={busy}>
              Save asset
            </Button>
          </div>
        </form>
      </Modal>

      <Modal
        open={Boolean(deed)}
        onClose={() => setDeed(null)}
        title={`Deed of ${deed?.name ?? ''}`}
      >
        <form onSubmit={saveDeed} style={formStyle}>
          {deedFields}
          <Actions onCancel={() => setDeed(null)} busy={busy} label="Save" />
        </form>
        {deed && (
          <Attachments type="waqf_asset" id={deed.id} canAdd title="The deed and its documents" />
        )}
      </Modal>

      <Modal
        open={Boolean(booking)}
        onClose={() => setBooking(null)}
        title={`Bring ${booking?.name ?? ''} into the books`}
      >
        {waqfFunds.length === 0 ? (
          <Alert tone="info">
            Create a Waqf fund first, or set up the accounts of the one you have, on the Fund
            accounts page.
          </Alert>
        ) : (
          <form onSubmit={intoBooks} style={formStyle}>
            <p className="small muted">
              Its value of {booking ? formatNaira(booking.capital_value_kobo) : ''} becomes part of
              the fund’s capital. Cash Waqf must already be recorded as money received.
            </p>
            <SelectField
              label="Waqf fund"
              required
              value={bookFund}
              onChange={(e) => setBookFund(e.target.value)}
            >
              {waqfFunds.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.name}
                </option>
              ))}
            </SelectField>
            <TextField
              label="Date"
              type="date"
              required
              value={bookDate}
              onChange={(e) => setBookDate(e.target.value)}
            />
            <Actions onCancel={() => setBooking(null)} busy={busy} label="Bring into the books" />
          </form>
        )}
      </Modal>

      <Modal
        open={Boolean(txnTarget)}
        onClose={() => setTxnTarget(null)}
        title={`Waqf Entry · ${txnTarget?.name ?? ''}`}
      >
        <form onSubmit={recordTxn} style={{ display: 'grid', gap: 12 }}>
          <SelectField
            label="Entry type"
            value={txnType}
            onChange={(e) => setTxnType(e.target.value as WaqfTxnType)}
          >
            <option value="income">Rental / asset income</option>
            <option value="expense">Maintenance / upkeep expense</option>
            <option value="distribution">Beneficiary income distribution</option>
            {txnTarget?.fund_id && txnTarget.asset_type !== 'cash_waqf' && (
              <>
                <option value="impairment">Its value has fallen</option>
                <option value="valuation_gain">Its value has risen</option>
                <option value="disposal">It was sold (the amount stays as capital)</option>
              </>
            )}
          </SelectField>
          <div className="form-row">
            <MoneyField
              label="Amount"
              required
              value={txnAmt}
              onChange={(e) => setTxnAmt(e.target.value)}
            />
            <TextField
              label="Date"
              type="date"
              required
              value={txnDate}
              onChange={(e) => setTxnDate(e.target.value)}
            />
          </div>
          {txnType === 'expense' && (
            <TextField
              label="Who allowed the use of capital (optional)"
              value={authority}
              onChange={(e) => setAuthority(e.target.value)}
              hint="Needed only when the upkeep is more than the income the fund has left"
            />
          )}
          {txnType === 'distribution' && canSeeBeneficiaries && (
            <SelectField
              label="Beneficiary (optional)"
              value={txnBen}
              onChange={(e) => setTxnBen(e.target.value)}
            >
              <option value="">Not to a registered beneficiary</option>
              {(bq.data?.beneficiaries ?? [])
                .filter((b) => b.status === 'active')
                .map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                  </option>
                ))}
            </SelectField>
          )}
          <TextField
            label="Description"
            required
            value={txnDesc}
            onChange={(e) => setTxnDesc(e.target.value)}
          />
          <div className="actions" style={{ justifyContent: 'flex-end' }}>
            <Button type="button" variant="secondary" onClick={() => setTxnTarget(null)}>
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
