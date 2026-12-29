'use client';
import { FUND_TREATMENT_LABEL, type FundTreatment } from '@barakah/contracts';
import { Alert, Badge, Card, EmptyState, Money, PageHead, Skeleton, TextField } from '@barakah/ui';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import { ExportRows, nairaCell } from '@/components/list-export';
import { fundTypeLabel, today } from '@/lib/foundation';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';

interface Statement {
  fund: {
    name: string;
    code: string;
    fundType: string;
    restricted: boolean;
    treatment: FundTreatment;
    posting: 'shared' | 'dedicated';
    purpose: string;
    currency: string;
    administrator: string | null;
    ownerName: string | null;
    bankName: string | null;
  };
  openingKobo: string;
  closingKobo: string;
  lines: Array<{
    date: string;
    kind: string;
    label: string;
    ref: string | null;
    amount: string;
    balance: string;
  }>;
  today: {
    balanceKobo: string;
    cashKobo: string;
    lentKobo: string;
    inKindKobo: string;
    assetsKobo: string;
    incomeLeftKobo: string | null;
    approvedNotPaidKobo: string;
    booksKobo: string;
    agrees: boolean;
  };
}
const KIND: Record<string, string> = {
  opening: 'Opening balance',
  donation: 'Donation',
  donation_in_kind: 'Donated goods',
  disbursement: 'Paid out',
  transfer_in: 'Moved in',
  transfer_out: 'Moved out',
  administration: 'Running cost',
  qard_waiver: 'Loan forgiven',
  qard_allowance: 'Loan not expected back',
  waqf_asset: 'Waqf asset given',
  waqf_value: 'Change in asset value',
  waqf_income: 'Waqf income',
  waqf_expense: 'Waqf upkeep',
  waqf_distribution: 'Waqf income paid out',
  items_issued: 'Goods given out',
};

export default function FundStatementPage() {
  const { id } = useParams<{ id: string }>();
  const { can } = useSession();
  const [from, setFrom] = useState(`${today().slice(0, 4)}-01-01`);
  const [to, setTo] = useState(today());
  const allowed = can('islamic:fund:read');
  const q = useApi<Statement>(
    `/islamic/funds/${id}/statement`,
    { from, to },
    { enabled: allowed && Boolean(from && to) },
  );
  if (!allowed)
    return <Alert tone="warning">You do not have permission to see funds. Ask the owner.</Alert>;
  const s = q.data;
  const holds: Array<[string, string | null]> = s
    ? [
        ['Money', s.today.cashKobo],
        ['Lent as Qard Hasan', s.today.lentKobo],
        ['Donated goods', s.today.inKindKobo],
        ['Waqf property and investments', s.today.assetsKobo],
        ['Of the money, Waqf income not yet spent', s.today.incomeLeftKobo],
        ['Approved and not yet paid', s.today.approvedNotPaidKobo],
      ]
    : [];
  return (
    <>
      <Link className="link small" href="/halal-finance/fund-accounts">
        Back to fund accounts
      </Link>
      <PageHead
        title={s ? s.fund.name : 'Fund statement'}
        sub={s ? `${fundTypeLabel(s.fund.fundType)}: ${s.fund.purpose}` : undefined}
        actions={
          <ExportRows
            fileName={`fund-${s?.fund.code ?? 'statement'}`}
            rows={s?.lines}
            columns={[
              { title: 'Date', value: (r) => r.date },
              { title: 'What', value: (r) => KIND[r.kind] ?? r.kind },
              { title: 'Details', value: (r) => r.label },
              { title: 'Reference', value: (r) => r.ref ?? '' },
              { title: 'Amount', value: (r) => nairaCell(r.amount) },
              { title: 'Balance', value: (r) => nairaCell(r.balance) },
            ]}
          />
        }
      />
      <div className="form-row">
        <TextField
          label="From"
          type="date"
          value={from}
          onChange={(e) => setFrom(e.target.value)}
        />
        <TextField label="To" type="date" value={to} onChange={(e) => setTo(e.target.value)} />
      </div>
      {q.isPending ? (
        <Skeleton lines={6} />
      ) : q.isError ? (
        <Alert tone="danger">{q.error.message}</Alert>
      ) : (
        <>
          <Card title="What it holds today">
            <dl className="kv">
              <dt>Whose money</dt>
              <dd>
                {FUND_TREATMENT_LABEL[s!.fund.treatment]}
                {s!.fund.ownerName ? ` (${s!.fund.ownerName})` : ''}
              </dd>
              <dt>Looked after by</dt>
              <dd>{s!.fund.administrator ?? 'Not said'}</dd>
              <dt>Money kept in</dt>
              <dd>
                {s!.fund.posting === 'shared'
                  ? 'The shared account'
                  : (s!.fund.bankName ?? 'Its own account in the books')}
              </dd>
              <dt>Balance</dt>
              <dd className="num">
                <Money kobo={s!.today.balanceKobo} />
              </dd>
              {holds
                .filter(([, v]) => v !== null && v !== '0')
                .map(([k, v]) => (
                  <HoldLine key={k} label={k} kobo={v!} />
                ))}
              <dt>In the books</dt>
              <dd>
                {s!.fund.posting === 'shared' ? (
                  <Badge tone="warning">Set up its accounts to compare</Badge>
                ) : s!.today.agrees ? (
                  <Badge tone="success">Agrees</Badge>
                ) : (
                  <>
                    <Badge tone="warning">Differs</Badge> <Money kobo={s!.today.booksKobo} />
                  </>
                )}
              </dd>
            </dl>
          </Card>
          <Card title="Statement">
            {s!.lines.length === 0 && s!.openingKobo === '0' ? (
              <EmptyState icon="file-text" title="Nothing in these dates" />
            ) : (
              <div className="table-wrap stack">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Date</th>
                      <th>What</th>
                      <th className="num-col">Amount</th>
                      <th className="num-col">Balance</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr>
                      <td>{from}</td>
                      <td>Balance before these dates</td>
                      <td className="num-col" />
                      <td className="num num-col">
                        <Money kobo={s!.openingKobo} />
                      </td>
                    </tr>
                    {s!.lines.map((l, i) => (
                      <tr key={`${l.date}-${i}`}>
                        <td>{l.date}</td>
                        <td>
                          {KIND[l.kind] ?? l.kind}
                          <div className="small muted">
                            {l.label}
                            {l.ref ? ` (${l.ref})` : ''}
                          </div>
                        </td>
                        <td className="num num-col">
                          <Money kobo={l.amount} />
                        </td>
                        <td className="num num-col">
                          <Money kobo={l.balance} />
                        </td>
                      </tr>
                    ))}
                    <tr>
                      <td>{to}</td>
                      <td>
                        <strong>Closing balance</strong>
                      </td>
                      <td className="num-col" />
                      <td className="num num-col">
                        <strong>
                          <Money kobo={s!.closingKobo} />
                        </strong>
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        </>
      )}
    </>
  );
}

function HoldLine({ label, kobo }: { label: string; kobo: string }) {
  return (
    <>
      <dt>{label}</dt>
      <dd className="num">
        <Money kobo={kobo} />
      </dd>
    </>
  );
}
