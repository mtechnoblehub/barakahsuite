'use client';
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
} from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api } from '@/lib/api';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';
import { useSubmit } from '@/lib/use-submit';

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

const today = () => new Date().toISOString().slice(0, 10);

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

  const [showAum, setShowAum] = useState(false);
  const [clientName, setClientName] = useState('');
  const [custodian, setCustodian] = useState('');
  const [assetDesc, setAssetDesc] = useState('');
  const [mandate, setMandate] = useState('Wakala custody');
  const [units, setUnits] = useState('100');
  const [valuation, setValuation] = useState('');

  if (!allowed) {
    return (
      <Alert tone="warning">
        You do not have permission to view institutional Islamic accounting.
      </Alert>
    );
  }

  return (
    <>
      <PageHead
        title="Institutional Islamic accounting (AAOIFI)"
        sub="FAS 45 Quasi-Equity (3601), FAS 47 Investment Pools & PER/IRR Reserves (3602–3603), and FAS 46 Off-Balance-Sheet AUM Custody Register."
        actions={
          canCreate ? (
            <Button variant="primary" onClick={() => setShowAum(true)}>
              Record off-BS AUM holding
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
              Your company is currently using <strong>{q.data.accountingFramework}</strong>.
              Quasi-equity (FAS 45), investment pools (FAS 47), and PER/IRR reserves are gated to
              entities configured with the <strong>AAOIFI</strong> accounting framework in Company
              Settings. Off-balance-sheet AUM custody records remain available below.
            </Alert>
          )}

          <Card title="Quasi-equity / investment accounts (FAS 45 · 3601)">
            {q.data.quasiEquityAccounts.length === 0 ? (
              <p className="muted small">No quasi-equity accounts recorded yet.</p>
            ) : (
              <div className="table-wrap" tabIndex={0} role="region" aria-label="Quasi-equity">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Account</th>
                      <th>Investor</th>
                      <th>Mandate &amp; Share</th>
                      <th>Shariah Ref</th>
                      <th className="num-col">Balance</th>
                      <th>Status</th>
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
                          {a.mandate} · {(a.profitShareBp / 100).toFixed(1)}%
                        </td>
                        <td className="small">{a.shariahRef}</td>
                        <td className="num-col">
                          <Money kobo={a.balanceKobo} />
                        </td>
                        <td>
                          <Badge tone={a.status === 'active' ? 'success' : 'neutral'}>
                            {a.status}
                          </Badge>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>

          <Card title="Investment pools & PER/IRR reserves (FAS 47 · 3602–3603)">
            {q.data.pools.length === 0 ? (
              <p className="muted small">No investment pools configured yet.</p>
            ) : (
              <div className="table-wrap" tabIndex={0} role="region" aria-label="Investment pools">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Pool</th>
                      <th>Mandate</th>
                      <th>Asset account</th>
                      <th className="num-col">Carrying</th>
                      <th className="num-col">PER (3602)</th>
                      <th className="num-col">IRR (3603)</th>
                    </tr>
                  </thead>
                  <tbody>
                    {q.data.pools.map((p) => (
                      <tr key={p.id}>
                        <td>
                          <strong>{p.number}</strong> · {p.name}
                          <div className="muted small">Shariah: {p.shariahApprovalRef}</div>
                        </td>
                        <td>{p.mandate}</td>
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
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>

          <Card title="Off-balance-sheet AUM custody register (FAS 46 · M02)">
            {q.data.aumHoldings.length === 0 ? (
              <p className="muted small">
                No off-balance-sheet managed assets recorded yet. Holdings here never create
                operator balance-sheet assets; only earned management fees post to income.
              </p>
            ) : (
              <div className="table-wrap" tabIndex={0} role="region" aria-label="AUM holdings">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Reference</th>
                      <th>Client &amp; Custodian</th>
                      <th>Asset &amp; Mandate</th>
                      <th className="num-col">Units</th>
                      <th className="num-col">Valuation (off-BS)</th>
                      <th className="num-col">Earned fees</th>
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
                          <div className="muted small">{h.mandate}</div>
                        </td>
                        <td className="num-col">{h.units}</td>
                        <td className="num-col">
                          <Money kobo={h.valuationKobo} />
                        </td>
                        <td className="num-col">
                          <Money kobo={h.earnedFeesKobo} />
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
        <Modal open title="Record off-balance-sheet AUM holding" onClose={() => setShowAum(false)}>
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
                toast('Off-balance-sheet AUM holding recorded (zero GL impact)', 'success');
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
    </>
  );
}
