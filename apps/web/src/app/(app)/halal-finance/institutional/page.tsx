'use client';
import { ACCOUNTING_FRAMEWORKS, type AccountingFramework } from '@barakah/contracts';
import {
  Alert,
  Badge,
  Button,
  Card,
  Modal,
  Money,
  PageHead,
  Skeleton,
  useToast,
  plainLabel,
} from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useState } from 'react';
import { ActionForm, type FormAction } from '@/components/action-form';
import { api } from '@/lib/api';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';
import { useSubmit } from '@/lib/use-submit';
import { lagosToday } from '@/lib/invoice-form';

interface InstitutionalOverview {
  aaoifiEnabled: boolean;
  accountingFramework: string;
  pools: Array<{
    id: string;
    number: string;
    name: string;
    mandate: 'unrestricted' | 'restricted';
    assetAccountCode: string;
    assetAccountName: string;
    carryingKobo: string;
    perBalanceKobo: string;
    irrBalanceKobo: string;
    shariahApprovalRef: string;
    status: string;
  }>;
  quasiEquityAccounts: Array<{
    id: string;
    number: string;
    investorName: string;
    poolName: string | null;
    mandate: 'unrestricted' | 'restricted';
    profitShareBp: number;
    balanceKobo: string;
    shariahRef: string;
    status: string;
  }>;
  aumHoldings: Array<{
    id: string;
    number: string;
    clientName: string;
    custodianName: string;
    assetDescription: string;
    mandate: string;
    units: string;
    valuationKobo: string;
    valuationDate: string;
    earnedFeesKobo: string;
    status: string;
  }>;
}

const MANDATES = [
  { value: 'unrestricted', label: 'Unrestricted' },
  { value: 'restricted', label: 'Restricted' },
];

const today = () => lagosToday();

export default function InstitutionalIslamicPage() {
  const { can } = useSession();
  const toast = useToast();
  const qc = useQueryClient();
  const submit = useSubmit();

  const allowed = can('islamic:financing:read');
  const canCreate = can('islamic:financing:create');

  const q = useApi<InstitutionalOverview>('/islamic/institutional', undefined, {
    enabled: allowed,
  });

  const [action, setAction] = useState<FormAction | null>(null);
  const canApprove = can('islamic:financing:approve');
  const [showAum, setShowAum] = useState(false);
  const [clientName, setClientName] = useState('');
  const [custodian, setCustodian] = useState('');
  const [assetDesc, setAssetDesc] = useState('');
  const [mandate, setMandate] = useState('Wakala custody');
  const [units, setUnits] = useState('100');
  const [valuation, setValuation] = useState('');

  if (!allowed) {
    return (
      <Alert tone="warning">You do not have permission to view investor accounts and pools.</Alert>
    );
  }

  const poolOptions = (q.data?.pools ?? [])
    .filter((p) => p.status === 'active')
    .map((p) => ({ value: p.id, label: `${p.number} ${p.name}` }));

  return (
    <>
      <PageHead
        title="Investor accounts and pools"
        sub="Money investors place with you, the pools it is invested through, the reserves set aside from profit, and assets you look after for clients. Follows the AAOIFI standards."
        actions={
          canCreate ? (
            <Button variant="primary" onClick={() => setShowAum(true)}>
              Record assets held for a client
            </Button>
          ) : undefined
        }
      />

      {q.isPending ? (
        <Skeleton lines={5} />
      ) : q.isError ? (
        <Alert tone="danger">{q.error.message}</Alert>
      ) : (
        <div className="stack">
          {!q.data.aaoifiEnabled && (
            <Alert tone="info">
              Investor accounts, investment pools and their reserves need the AAOIFI accounting
              framework. Your company uses{' '}
              <strong>
                {ACCOUNTING_FRAMEWORKS[q.data.accountingFramework as AccountingFramework] ??
                  q.data.accountingFramework}
              </strong>
              .{' '}
              <Link className="link" href="/settings/company">
                Change it in company settings
              </Link>
              . You can record assets held for clients with any framework.
            </Alert>
          )}

          <Card title="Investor accounts">
            {canApprove && q.data.aaoifiEnabled && (
              <div className="actions">
                <Button
                  small
                  onClick={() =>
                    setAction({
                      title: 'New investor account',
                      path: '/islamic/institutional/quasi-equity',
                      submit: 'Open account',
                      done: 'Investor account opened',
                      fields: [
                        { name: 'investorName', label: 'Investor', min: 2 },
                        {
                          name: 'poolId',
                          label: 'Pool',
                          kind: 'select',
                          optional: true,
                          options: poolOptions,
                        },
                        {
                          name: 'mandate',
                          label: 'Terms',
                          kind: 'select',
                          value: 'unrestricted',
                          options: MANDATES,
                        },
                        {
                          name: 'profitShareBp',
                          label: 'Investor’s share of profit (%)',
                          kind: 'percent',
                        },
                        { name: 'shariahRef', label: 'Shariah approval reference', min: 2 },
                      ],
                    })
                  }
                >
                  New investor account
                </Button>
              </div>
            )}
            {q.data.quasiEquityAccounts.length === 0 ? (
              <p className="muted small">No investor accounts yet.</p>
            ) : (
              <div className="table-wrap" tabIndex={0} role="region" aria-label="Investor accounts">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Account</th>
                      <th>Investor</th>
                      <th>Terms and share of profit</th>
                      <th>Shariah approval</th>
                      <th className="num-col">Balance</th>
                      <th>Status</th>
                      <th>
                        <span className="visually-hidden">Action</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {q.data.quasiEquityAccounts.map((a) => (
                      <tr key={a.id}>
                        <td>
                          <strong>{a.number}</strong>
                        </td>
                        <td>{a.investorName}</td>
                        <td className="small">
                          {plainLabel(a.mandate)} · {(a.profitShareBp / 100).toFixed(1)}%
                        </td>
                        <td className="small">{a.shariahRef}</td>
                        <td className="num-col">
                          <Money kobo={a.balanceKobo} />
                        </td>
                        <td>
                          <Badge tone={a.status === 'active' ? 'success' : 'neutral'}>
                            {plainLabel(a.status)}
                          </Badge>
                        </td>
                        <td>
                          {canApprove && q.data.aaoifiEnabled && a.status === 'active' && (
                            <Button
                              small
                              variant="secondary"
                              onClick={() =>
                                setAction({
                                  title: `Money in or out of ${a.number}`,
                                  intro: a.investorName,
                                  path: `/islamic/institutional/quasi-equity/${a.id}/movements`,
                                  submit: 'Record',
                                  done: 'Recorded',
                                  fields: [
                                    {
                                      name: 'kind',
                                      label: 'What happened',
                                      kind: 'select',
                                      value: 'subscription',
                                      options: [
                                        {
                                          value: 'subscription',
                                          label: 'The investor put money in',
                                        },
                                        {
                                          value: 'redemption',
                                          label: 'The investor took money out',
                                        },
                                      ],
                                    },
                                    { name: 'date', label: 'Date', kind: 'date' },
                                    { name: 'amountKobo', label: 'Amount (₦)', kind: 'money' },
                                    { name: 'bankAccountId', label: 'Bank account', kind: 'bank' },
                                    { name: 'notes', label: 'Notes', optional: true },
                                  ],
                                })
                              }
                            >
                              Money in or out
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

          <Card title="Investment pools and reserves">
            {canApprove && q.data.aaoifiEnabled && (
              <div className="actions">
                <Button
                  small
                  onClick={() =>
                    setAction({
                      title: 'New investment pool',
                      path: '/islamic/institutional/pools',
                      submit: 'Create pool',
                      done: 'Pool created',
                      fields: [
                        { name: 'name', label: 'Pool name', min: 2 },
                        {
                          name: 'mandate',
                          label: 'Terms',
                          kind: 'select',
                          value: 'unrestricted',
                          options: MANDATES,
                        },
                        {
                          name: 'assetAccountId',
                          label: 'Account its investments are kept in',
                          kind: 'account',
                          types: ['asset'],
                        },
                        { name: 'shariahApprovalRef', label: 'Shariah approval reference', min: 2 },
                        { name: 'notes', label: 'Notes', optional: true },
                      ],
                    })
                  }
                >
                  New pool
                </Button>
                {poolOptions.length > 1 && (
                  <Button
                    small
                    variant="secondary"
                    onClick={() =>
                      setAction({
                        title: 'Move money between pools',
                        path: '/islamic/institutional/pools/transfer',
                        submit: 'Move',
                        done: 'Moved between the pools',
                        fields: [
                          {
                            name: 'sourcePoolId',
                            label: 'From',
                            kind: 'select',
                            options: poolOptions,
                          },
                          {
                            name: 'destinationPoolId',
                            label: 'To',
                            kind: 'select',
                            options: poolOptions,
                          },
                          { name: 'date', label: 'Date', kind: 'date' },
                          { name: 'amountKobo', label: 'Amount (₦)', kind: 'money' },
                          { name: 'valuationBasis', label: 'How the amount was valued', min: 3 },
                        ],
                      })
                    }
                  >
                    Move between pools
                  </Button>
                )}
              </div>
            )}
            {q.data.pools.length === 0 ? (
              <p className="muted small">No investment pools yet.</p>
            ) : (
              <div className="table-wrap" tabIndex={0} role="region" aria-label="Investment pools">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Pool</th>
                      <th>Terms</th>
                      <th>Asset account</th>
                      <th className="num-col">Value in the books</th>
                      <th className="num-col">Profit equalisation reserve</th>
                      <th className="num-col">Investment risk reserve</th>
                      <th>
                        <span className="visually-hidden">Action</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {q.data.pools.map((p) => (
                      <tr key={p.id}>
                        <td>
                          <strong>{p.number}</strong> · {p.name}
                          <div className="muted small">Shariah: {p.shariahApprovalRef}</div>
                        </td>
                        <td>{plainLabel(p.mandate)}</td>
                        <td className="small">
                          {p.assetAccountCode} {p.assetAccountName}
                        </td>
                        <td className="num-col">
                          <Money kobo={p.carryingKobo} />
                        </td>
                        <td className="num-col">
                          <Money kobo={p.perBalanceKobo} />
                        </td>
                        <td className="num-col">
                          <Money kobo={p.irrBalanceKobo} />
                        </td>
                        <td>
                          {canApprove && q.data.aaoifiEnabled && p.status === 'active' && (
                            <div className="actions">
                              <Button
                                small
                                variant="secondary"
                                onClick={() =>
                                  setAction({
                                    title: `Money in or out of ${p.name}`,
                                    path: `/islamic/institutional/pools/${p.id}/movements`,
                                    submit: 'Record',
                                    done: 'Pool updated',
                                    fields: [
                                      {
                                        name: 'kind',
                                        label: 'What happened',
                                        kind: 'select',
                                        value: 'funded',
                                        options: [
                                          {
                                            value: 'funded',
                                            label: 'Money was invested through the pool',
                                          },
                                          {
                                            value: 'already_held',
                                            label:
                                              'An investment already in the books belongs to it',
                                          },
                                          { value: 'withdrawn', label: 'Money was taken back out' },
                                        ],
                                      },
                                      { name: 'date', label: 'Date', kind: 'date' },
                                      { name: 'amountKobo', label: 'Amount (₦)', kind: 'money' },
                                      {
                                        name: 'bankAccountId',
                                        label: 'Bank account',
                                        kind: 'bank',
                                        when: (v) => v.kind !== 'already_held',
                                      },
                                      { name: 'notes', label: 'Notes', optional: true },
                                    ],
                                  })
                                }
                              >
                                Money in or out
                              </Button>
                              <Button
                                small
                                variant="secondary"
                                onClick={() =>
                                  setAction({
                                    title: `Set aside a reserve for ${p.name}`,
                                    path: `/islamic/institutional/pools/${p.id}/reserves`,
                                    submit: 'Set aside',
                                    done: 'Reserve set aside',
                                    fields: [
                                      {
                                        name: 'reserveType',
                                        label: 'Reserve',
                                        kind: 'select',
                                        value: 'per',
                                        options: [
                                          { value: 'per', label: 'Profit equalisation reserve' },
                                          { value: 'irr', label: 'Investment risk reserve' },
                                        ],
                                      },
                                      { name: 'date', label: 'Date', kind: 'date' },
                                      { name: 'amountKobo', label: 'Amount (₦)', kind: 'money' },
                                      {
                                        name: 'sourceAccountId',
                                        label: 'Account it is taken from',
                                        kind: 'account',
                                      },
                                      {
                                        name: 'beneficiaryNote',
                                        label: 'Who it is held for',
                                        min: 3,
                                      },
                                      {
                                        name: 'shariahRef',
                                        label: 'Shariah approval reference',
                                        min: 2,
                                      },
                                    ],
                                  })
                                }
                              >
                                Set aside a reserve
                              </Button>
                            </div>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>

          <Card title="Assets held for clients">
            {q.data.aumHoldings.length === 0 ? (
              <p className="muted small">
                No assets held for clients yet. They are not yours, so they stay out of your books.
                Only the fees you earn are added to your income.
              </p>
            ) : (
              <div
                className="table-wrap"
                tabIndex={0}
                role="region"
                aria-label="Assets held for clients"
              >
                <table className="table">
                  <thead>
                    <tr>
                      <th>Reference</th>
                      <th>Client and custodian</th>
                      <th>Asset and terms</th>
                      <th className="num-col">Units</th>
                      <th className="num-col">Value</th>
                      <th className="num-col">Earned fees</th>
                      <th>
                        <span className="visually-hidden">Action</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {q.data.aumHoldings.map((h) => (
                      <tr key={h.id}>
                        <td>
                          <strong>{h.number}</strong>
                          <div className="muted small">{h.valuationDate}</div>
                        </td>
                        <td>
                          <div>{h.clientName}</div>
                          <div className="muted small">Custodian: {h.custodianName}</div>
                        </td>
                        <td>
                          <div>{h.assetDescription}</div>
                          <div className="muted small">{plainLabel(h.mandate)}</div>
                        </td>
                        <td className="num-col">{h.units}</td>
                        <td className="num-col">
                          <Money kobo={h.valuationKobo} />
                        </td>
                        <td className="num-col">
                          <Money kobo={h.earnedFeesKobo} />
                        </td>
                        <td>
                          {canApprove && h.status === 'active' && (
                            <Button
                              small
                              variant="secondary"
                              onClick={() =>
                                setAction({
                                  title: `Fee earned on ${h.number}`,
                                  intro: h.clientName,
                                  path: `/islamic/institutional/aum/${h.id}/fees`,
                                  submit: 'Record fee',
                                  done: 'Fee recorded',
                                  body: (v) => ({
                                    ...v,
                                    receivedInCash: v.receivedInCash === 'yes',
                                  }),
                                  fields: [
                                    { name: 'date', label: 'Date', kind: 'date' },
                                    { name: 'amountKobo', label: 'Amount (₦)', kind: 'money' },
                                    {
                                      name: 'receivedInCash',
                                      label: 'Already paid to you',
                                      kind: 'select',
                                      value: 'no',
                                      options: [
                                        { value: 'no', label: 'No, the client owes it' },
                                        { value: 'yes', label: 'Yes' },
                                      ],
                                    },
                                    {
                                      name: 'bankAccountId',
                                      label: 'Paid into',
                                      kind: 'bank',
                                      when: (v) => v.receivedInCash === 'yes',
                                    },
                                    { name: 'description', label: 'Description', min: 3 },
                                  ],
                                })
                              }
                            >
                              Record fee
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

      {showAum && (
        <Modal open title="Record assets held for a client" onClose={() => setShowAum(false)}>
          <form
            className="stack"
            onSubmit={(e) => {
              e.preventDefault();
              void submit.run(async () => {
                await api('/islamic/institutional/aum', {
                  method: 'POST',
                  body: {
                    clientName: clientName.trim(),
                    custodianName: custodian.trim(),
                    assetDescription: assetDesc.trim(),
                    mandate: mandate.trim(),
                    units: Number(units) || 0,
                    valuationKobo: String(Math.round((Number(valuation) || 0) * 100)),
                    valuationDate: today(),
                  },
                });
                await qc.invalidateQueries();
                setShowAum(false);
                setClientName('');
                setCustodian('');
                setAssetDesc('');
                setValuation('');
                toast('Recorded. Your own books are not changed', 'success');
              });
            }}
          >
            {submit.message && <Alert tone="danger">{submit.message}</Alert>}
            <label className="field" htmlFor="aum-client">
              <span>Client / beneficiary owner</span>
              <input
                id="aum-client"
                className="input"
                required
                value={clientName}
                onChange={(e) => setClientName(e.target.value)}
              />
            </label>
            <label className="field" htmlFor="aum-cust">
              <span>External trustee / custodian</span>
              <input
                id="aum-cust"
                className="input"
                required
                value={custodian}
                onChange={(e) => setCustodian(e.target.value)}
              />
            </label>
            <label className="field" htmlFor="aum-asset">
              <span>Asset description</span>
              <input
                id="aum-asset"
                className="input"
                required
                value={assetDesc}
                onChange={(e) => setAssetDesc(e.target.value)}
              />
            </label>
            <label className="field" htmlFor="aum-mandate">
              <span>Mandate</span>
              <input
                id="aum-mandate"
                className="input"
                required
                value={mandate}
                onChange={(e) => setMandate(e.target.value)}
              />
            </label>
            <div className="row" style={{ gap: '0.75rem' }}>
              <label className="field" htmlFor="aum-units">
                <span>Units</span>
                <input
                  id="aum-units"
                  className="input"
                  type="number"
                  min="0"
                  step="0.0001"
                  value={units}
                  onChange={(e) => setUnits(e.target.value)}
                />
              </label>
              <label className="field" htmlFor="aum-val">
                <span>Valuation (₦)</span>
                <input
                  id="aum-val"
                  className="input"
                  type="number"
                  min="0"
                  step="0.01"
                  required
                  value={valuation}
                  onChange={(e) => setValuation(e.target.value)}
                />
              </label>
            </div>
            <div className="actions">
              <Button type="button" variant="secondary" onClick={() => setShowAum(false)}>
                Cancel
              </Button>
              <Button type="submit" variant="primary" loading={submit.pending}>
                Save custody record
              </Button>
            </div>
          </form>
        </Modal>
      )}
      {action && <ActionForm key={action.path} action={action} onClose={() => setAction(null)} />}
    </>
  );
}
