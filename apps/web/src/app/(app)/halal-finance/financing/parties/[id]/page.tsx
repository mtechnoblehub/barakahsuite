'use client';
import {
  Alert,
  Button,
  Card,
  EmptyState,
  Money,
  PageHead,
  Skeleton,
  StatusBadge,
} from '@barakah/ui';
import type { FinancingSide } from '@barakah/contracts';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import { PartyModal } from '@/components/islamic/financing-forms';
import { ExportRows, nairaCell } from '@/components/list-export';
import {
  type ContractRow,
  eventLabel,
  PARTY_KIND_LABEL,
  type PartyRow,
  typeLabel,
  unpaidProfitLabel,
} from '@/lib/financing';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';

interface Statement {
  party: PartyRow;
  contracts: ContractRow[];
  events: Array<{
    date: string;
    contract_no: string;
    type: string;
    side: FinancingSide;
    kind: string;
    amount_kobo: string;
    carry_delta: string;
    profit_delta: string;
    reference: string | null;
    reversal: boolean;
  }>;
  qard: Array<{
    id: string;
    loan_no: string;
    principal_kobo: string;
    owed_kobo: string;
    received_date: string;
    due_date: string | null;
    purpose: string;
  }>;
}

export default function FinancierPage() {
  const { id } = useParams<{ id: string }>();
  const { can } = useSession();
  const allowed = can('islamic:financing:read');
  const q = useApi<Statement>(`/islamic/financing/parties/${id}/statement`, undefined, {
    enabled: allowed,
  });
  const [editing, setEditing] = useState(false);
  if (!allowed)
    return (
      <Alert tone="warning">You do not have permission to see financiers. Ask the owner.</Alert>
    );
  if (q.isPending) return <Skeleton lines={8} />;
  if (q.isError) return <Alert tone="danger">{q.error.message}</Alert>;
  const { party, contracts, events, qard } = q.data;
  const about = [PARTY_KIND_LABEL[party.kind], party.phone, party.email].filter(Boolean).join(', ');
  const what = (e: Statement['events'][number]) =>
    `${e.reversal ? 'Undone: ' : ''}${eventLabel(e.type, e.side, e.kind)}`;
  return (
    <>
      <Link className="link small" href="/halal-finance/financing">
        Back to financiers and contracts
      </Link>
      <PageHead
        title={party.name}
        sub={about}
        actions={
          <div className="actions">
            {can('islamic:financing:export') && (
              <ExportRows
                fileName="financier-statement"
                rows={events}
                columns={[
                  { title: 'Date', value: (r) => r.date },
                  { title: 'Contract', value: (r) => r.contract_no },
                  { title: 'What', value: what },
                  { title: 'Amount', value: (r) => nairaCell(r.amount_kobo) },
                  { title: 'Change in capital or debt', value: (r) => nairaCell(r.carry_delta) },
                  {
                    title: 'Change in profit or rent unpaid',
                    value: (r) => nairaCell(r.profit_delta),
                  },
                  { title: 'Reference', value: (r) => r.reference ?? '' },
                ]}
              />
            )}
            {can('islamic:financing:edit') && (
              <Button variant="secondary" onClick={() => setEditing(true)}>
                Edit
              </Button>
            )}
          </div>
        }
      />
      {party.notes && <p className="muted">{party.notes}</p>}
      <Card title="Contracts">
        {contracts.length === 0 ? (
          <EmptyState icon="file-text" title="No contracts with them yet" />
        ) : (
          <div className="table-wrap stack">
            <table className="table">
              <thead>
                <tr>
                  <th>Contract</th>
                  <th className="num-col">Outstanding</th>
                  <th className="num-col">Profit or rent unpaid</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {contracts.map((c) => (
                  <tr key={c.id}>
                    <td>
                      <Link className="link" href={`/halal-finance/financing/${c.id}`}>
                        {c.title}
                      </Link>
                      <div className="small muted">
                        {typeLabel(c.type)}, <span className="num">{c.contract_no}</span>
                      </div>
                    </td>
                    <td className="num num-col">
                      <Money kobo={c.outstanding_kobo} />
                    </td>
                    <td className="num num-col">
                      <Money kobo={c.profit_owed_kobo} />
                      {c.profit_owed_kobo !== '0' && (
                        <div className="small muted">{unpaidProfitLabel(c.side)}</div>
                      )}
                    </td>
                    <td>
                      <StatusBadge status={c.status} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      {qard.length > 0 && (
        <Card title="Qard Hasan they lent you">
          <div className="table-wrap stack">
            <table className="table">
              <thead>
                <tr>
                  <th>Loan</th>
                  <th>Received</th>
                  <th className="num-col">Lent</th>
                  <th className="num-col">Still to repay</th>
                </tr>
              </thead>
              <tbody>
                {qard.map((l) => (
                  <tr key={l.id}>
                    <td>
                      <span className="num">{l.loan_no}</span>
                      <div className="small muted">{l.purpose}</div>
                    </td>
                    <td>{l.received_date}</td>
                    <td className="num num-col">
                      <Money kobo={l.principal_kobo} />
                    </td>
                    <td className="num num-col">
                      <Money kobo={l.owed_kobo} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}
      <Card title="Everything recorded">
        {events.length === 0 ? (
          <EmptyState icon="scale" title="Nothing recorded yet" />
        ) : (
          <div className="table-wrap stack">
            <table className="table">
              <thead>
                <tr>
                  <th>Date</th>
                  <th>What</th>
                  <th className="num-col">Amount</th>
                </tr>
              </thead>
              <tbody>
                {events.map((e, i) => (
                  <tr key={i}>
                    <td>{e.date}</td>
                    <td>
                      {what(e)}
                      <div className="small muted">
                        {[e.contract_no, e.reference].filter(Boolean).join(', ')}
                      </div>
                    </td>
                    <td className="num num-col">
                      <Money kobo={e.amount_kobo} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      {editing && <PartyModal party={party} onClose={() => setEditing(false)} />}
    </>
  );
}
