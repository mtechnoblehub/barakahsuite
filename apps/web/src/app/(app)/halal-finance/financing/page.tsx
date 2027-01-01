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
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { ContractModal, PartyModal } from '@/components/islamic/financing-forms';
import { ExportRows, nairaCell } from '@/components/list-export';
import {
  type ContractsData,
  PARTY_KIND_LABEL,
  type PartyRow,
  sideRule,
  typeLabel,
} from '@/lib/financing';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';

export default function FinancingPage() {
  const { can } = useSession();
  const router = useRouter();
  const allowed = can('islamic:financing:read');
  const q = useApi<ContractsData>('/islamic/financing/contracts', undefined, { enabled: allowed });
  const p = useApi<{ parties: PartyRow[] }>('/islamic/financing/parties', undefined, {
    enabled: allowed,
  });
  const [adding, setAdding] = useState<'party' | 'contract' | null>(null);
  if (!allowed)
    return (
      <Alert tone="warning">You do not have permission to see financiers. Ask the owner.</Alert>
    );
  const parties = p.data?.parties ?? [];
  const contracts = q.data?.contracts ?? [];
  const failed = q.error ?? p.error;
  return (
    <>
      <PageHead
        title="Financiers and contracts"
        sub="Who finances you, who you invest with, and what was agreed under each Islamic contract."
        actions={
          <div className="actions">
            {can('islamic:financing:export') && (
              <ExportRows
                fileName="islamic-contracts"
                rows={q.data?.contracts}
                columns={[
                  { title: 'Number', value: (r) => r.contract_no },
                  { title: 'Contract', value: (r) => typeLabel(r.type) },
                  { title: 'Our side', value: (r) => sideRule(r.type, r.side).label },
                  { title: 'With', value: (r) => r.party_name },
                  { title: 'For', value: (r) => r.title },
                  { title: 'Starts', value: (r) => r.start_date },
                  { title: 'Ends', value: (r) => r.end_date ?? '' },
                  { title: 'Agreed', value: (r) => nairaCell(r.amount_kobo) },
                  { title: 'Outstanding', value: (r) => nairaCell(r.outstanding_kobo) },
                  { title: 'Profit or rent unpaid', value: (r) => nairaCell(r.profit_owed_kobo) },
                  { title: 'Status', value: (r) => r.status },
                ]}
              />
            )}
            {can('islamic:financing:create') && (
              <>
                <Button variant="secondary" onClick={() => setAdding('party')}>
                  New financier
                </Button>
                {parties.length > 0 && (
                  <Button onClick={() => setAdding('contract')}>New contract</Button>
                )}
              </>
            )}
          </div>
        }
      />
      {q.isPending || p.isPending ? (
        <Skeleton lines={6} />
      ) : failed ? (
        <Alert tone="danger">{failed.message}</Alert>
      ) : (
        <>
          <Card title="Contracts">
            {contracts.length === 0 ? (
              <EmptyState icon="file-text" title="No contracts yet">
                {parties.length
                  ? 'Write down a Mudarabah, Musharakah, Murabaha, Ijarah or another contract here.'
                  : 'Add the financier or partner first, then the contract with them.'}
              </EmptyState>
            ) : (
              <div className="table-wrap stack">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Contract</th>
                      <th>With</th>
                      <th className="num-col">Agreed</th>
                      <th className="num-col">Outstanding</th>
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
                        <td>
                          {c.party_name}
                          <div className="small muted">{sideRule(c.type, c.side).label}</div>
                        </td>
                        <td className="num num-col">
                          <Money kobo={c.amount_kobo} />
                        </td>
                        <td className="num num-col">
                          <Money kobo={c.outstanding_kobo} />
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
          <Card title="Financiers and partners">
            {parties.length === 0 ? (
              <EmptyState icon="users" title="No financiers yet">
                Add the people, businesses and banks you finance with. They are kept apart from
                customers and suppliers.
              </EmptyState>
            ) : (
              <div className="table-wrap stack">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Name</th>
                      <th className="num-col">Their money with us</th>
                      <th className="num-col">Profit owed to them</th>
                      <th className="num-col">Our money with them</th>
                      <th className="num-col">Profit due to us</th>
                    </tr>
                  </thead>
                  <tbody>
                    {parties.map((x) => (
                      <tr key={x.id}>
                        <td>
                          <Link className="link" href={`/halal-finance/financing/parties/${x.id}`}>
                            {x.name}
                          </Link>
                          <div className="small muted">{PARTY_KIND_LABEL[x.kind]}</div>
                        </td>
                        <td className="num num-col">
                          <Money kobo={x.holds_kobo} />
                        </td>
                        <td className="num num-col">
                          <Money kobo={x.profit_owed_kobo} />
                        </td>
                        <td className="num num-col">
                          <Money kobo={x.provided_kobo} />
                        </td>
                        <td className="num num-col">
                          <Money kobo={x.profit_due_kobo} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        </>
      )}
      {adding === 'party' && <PartyModal onClose={() => setAdding(null)} />}
      {adding === 'contract' && (
        <ContractModal
          parties={parties}
          projects={q.data?.projects ?? []}
          onClose={(id) => {
            setAdding(null);
            if (id) router.push(`/halal-finance/financing/${id}`);
          }}
        />
      )}
    </>
  );
}
