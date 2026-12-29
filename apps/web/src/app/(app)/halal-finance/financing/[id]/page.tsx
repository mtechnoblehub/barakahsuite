'use client';
import { financingType } from '@barakah/contracts';
import {
  Alert,
  Badge,
  Button,
  Card,
  EmptyState,
  Money,
  PageHead,
  RowActions,
  Skeleton,
  StatusBadge,
} from '@barakah/ui';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import { Attachments } from '@/components/attachments';
import {
  AmendModal,
  ApproveModal,
  EventModal,
  type PickAccount,
  ReasonModal,
} from '@/components/islamic/financing-forms';
import {
  AGREEMENT_LABEL,
  type ContractRow,
  eventLabel,
  percent,
  sideRule,
  SIGNING_LABEL,
  TREATMENT_LABEL,
  typeLabel,
} from '@/lib/financing';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';

interface EventRow {
  id: string;
  kind: string;
  amount_kobo: string;
  agreed_used: string;
  event_date: string;
  reference: string | null;
  proof: string | null;
  note: string | null;
  basis_id: string | null;
  basis_no: string | null;
  reverses_id: string | null;
  reversed: boolean;
  by_name: string | null;
}
interface Detail {
  contract: ContractRow;
  events: EventRow[];
  changes: Array<{
    changes: Record<string, { from: string | null; to: string | null }>;
    reason: string;
    created_at: string;
    by_name: string | null;
  }>;
  accounts: PickAccount[];
}
const FIELD: Record<string, string> = {
  title: 'What it is for',
  end_date: 'End date',
  amount_kobo: 'Amount agreed',
  profit_kobo: 'Agreed profit',
  share_bp: 'Their share of profit',
  loss_rule: 'Rule for losses',
  terms: 'Terms',
  collateral: 'Guarantee or pledge',
  agreement_status: 'Agreement',
  signing_method: 'How it was signed',
  agreement_ref: 'Agreement reference',
};
const shown = (field: string, v: string | null) =>
  v === null || v === '' ? (
    'nothing'
  ) : field.endsWith('_kobo') ? (
    <Money kobo={v} />
  ) : field === 'share_bp' ? (
    percent(Number(v))
  ) : field === 'agreement_status' ? (
    AGREEMENT_LABEL[v as keyof typeof AGREEMENT_LABEL]
  ) : field === 'signing_method' ? (
    SIGNING_LABEL[v as keyof typeof SIGNING_LABEL]
  ) : (
    v
  );

export default function ContractPage() {
  const { id } = useParams<{ id: string }>();
  const { can } = useSession();
  const allowed = can('islamic:financing:read');
  const q = useApi<Detail>(`/islamic/financing/contracts/${id}`, undefined, { enabled: allowed });
  const [open, setOpen] = useState<'approve' | 'event' | 'amend' | 'close' | null>(null);
  const [undo, setUndo] = useState<EventRow | null>(null);
  if (!allowed)
    return (
      <Alert tone="warning">You do not have permission to see contracts. Ask the owner.</Alert>
    );
  if (q.isPending) return <Skeleton lines={8} />;
  if (q.isError) return <Alert tone="danger">{q.error.message}</Alert>;
  const { contract: c, events, changes, accounts } = q.data;
  const rule = sideRule(c.type, c.side);
  const recordOnly = Boolean(financingType(c.type).recordOnly);
  const live = c.status === 'draft' || c.status === 'active';
  const approver = can('islamic:financing:approve');
  const close = () => setOpen(null);
  const facts: Array<[string, React.ReactNode, boolean?]> = [
    [rule.amountLabel, <Money key="a" kobo={c.amount_kobo} />],
    ['Agreed profit', <Money key="p" kobo={c.profit_kobo} />, Boolean(rule.priced)],
    ['Their share of profit', percent(c.share_bp), Boolean(rule.partnership)],
    [
      'What their capital is',
      c.capital_treatment && TREATMENT_LABEL[c.capital_treatment],
      Boolean(c.capital_treatment),
    ],
    ['Outstanding now', <Money key="o" kobo={c.outstanding_kobo} />, !recordOnly],
    ['Asset or goods held', <Money key="h" kobo={c.asset_kobo} />, c.asset_kobo !== '0'],
    [
      'Agreed profit not yet counted',
      <Money key="l" kobo={c.profit_left_kobo} />,
      Boolean(rule.priced),
    ],
    [
      'Profit owed to them',
      <Money key="w" kobo={c.profit_owed_kobo} />,
      Boolean(rule.partnership) || c.profit_owed_kobo !== '0',
    ],
    ['Dates', c.end_date ? `${c.start_date} to ${c.end_date}` : `From ${c.start_date}`],
    ['Project', c.project_name, Boolean(c.project_name)],
    ['Losses', c.loss_rule, Boolean(c.loss_rule)],
    ['Other terms', c.terms, Boolean(c.terms)],
    ['Guarantee or pledge', c.collateral, Boolean(c.collateral)],
    [
      'Agreement',
      [
        AGREEMENT_LABEL[c.agreement_status],
        c.signing_method && SIGNING_LABEL[c.signing_method],
        c.agreement_ref,
      ]
        .filter(Boolean)
        .join(', '),
    ],
    [
      'Shariah approval',
      c.shariah_reference ? `${c.shariah_approved_by}, ${c.shariah_reference}` : 'Not yet given',
    ],
    ['Approved by', c.approved_by_name, Boolean(c.approved_by_name)],
    ['Why it ended', c.close_reason, Boolean(c.close_reason)],
  ];
  return (
    <>
      <Link className="link small" href="/halal-finance/financing">
        Back to financiers and contracts
      </Link>
      <PageHead
        title={c.title}
        sub={
          <>
            {typeLabel(c.type)} with{' '}
            <Link className="link" href={`/halal-finance/financing/parties/${c.party_id}`}>
              {c.party_name}
            </Link>
            . {rule.label}.
          </>
        }
        actions={
          <div className="actions">
            {live && approver && (
              <Button variant="secondary" onClick={() => setOpen('close')}>
                {c.status === 'draft' ? 'Cancel contract' : 'Close contract'}
              </Button>
            )}
            {live && approver && (
              <Button variant="secondary" onClick={() => setOpen('amend')}>
                Change terms
              </Button>
            )}
            {c.status === 'draft' && approver && (
              <Button onClick={() => setOpen('approve')}>Approve</Button>
            )}
            {c.status === 'active' && !recordOnly && can('islamic:financing:create') && (
              <Button onClick={() => setOpen('event')}>Record</Button>
            )}
          </div>
        }
      />
      {c.status === 'draft' && (
        <Alert tone="info">
          This is a draft. Nothing can be recorded on it until it is approved, with its Shariah
          approval, by someone other than the person who wrote it.
        </Alert>
      )}
      {recordOnly && (
        <Alert tone="info">
          {typeLabel(c.type)} is kept as a record only. It does not change your books.
        </Alert>
      )}
      <Card title={`Contract ${c.contract_no}`}>
        <div>
          <StatusBadge status={c.status} />
        </div>
        <dl className="kv">
          {facts
            .filter(([, , show]) => show !== false)
            .map(([k, v]) => (
              <Fact key={k} label={k}>
                {v}
              </Fact>
            ))}
        </dl>
      </Card>
      {!recordOnly && (
        <Card title="What has happened">
          {events.length === 0 ? (
            <EmptyState icon="scale" title="Nothing recorded yet">
              Money received, payments and shares of profit appear here.
            </EmptyState>
          ) : (
            <div className="table-wrap stack">
              <table className="table">
                <thead>
                  <tr>
                    <th>Date</th>
                    <th>What</th>
                    <th className="num-col">Amount</th>
                    <th className="num-col">Action</th>
                  </tr>
                </thead>
                <tbody>
                  {events.map((e) => {
                    const label = eventLabel(c.type, c.side, e.kind);
                    const details = [e.basis_no, e.reference, e.proof, e.note, e.by_name].filter(
                      Boolean,
                    );
                    return (
                      <tr key={e.id}>
                        <td>{e.event_date}</td>
                        <td>
                          {e.reverses_id ? `Undone: ${label}` : label}{' '}
                          {e.reversed && <Badge tone="neutral">Reversed</Badge>}
                          <div className="small muted">{details.join(', ')}</div>
                        </td>
                        <td className="num num-col">
                          <Money kobo={e.amount_kobo} />
                          {e.agreed_used !== '0' && e.kind === 'payment' && (
                            <div className="small muted">
                              Profit in it: <Money kobo={e.agreed_used} />
                            </div>
                          )}
                        </td>
                        <td className="num-col">
                          {approver &&
                            c.status === 'active' &&
                            !e.reversed &&
                            !e.reverses_id &&
                            !e.basis_id && (
                              <RowActions
                                title={label}
                                actions={[
                                  {
                                    label: 'Reverse',
                                    danger: true,
                                    onSelect: () => setUndo(e),
                                  },
                                ]}
                              />
                            )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      )}
      {changes.length > 0 && (
        <Card title="Changes to the terms">
          <ul style={{ listStyle: 'none', padding: 0, display: 'grid', gap: 12 }}>
            {changes.map((h, i) => (
              <li key={i}>
                {Object.entries(h.changes).map(([f, v]) => (
                  <div key={f}>
                    {FIELD[f] ?? f}: from {shown(f, v.from)} to {shown(f, v.to)}
                  </div>
                ))}
                <div className="small muted">
                  {h.created_at.slice(0, 10)}
                  {h.by_name ? `, ${h.by_name}` : ''}: {h.reason}
                </div>
              </li>
            ))}
          </ul>
        </Card>
      )}
      <Attachments
        type="financing_contract"
        id={c.id}
        canAdd={can('islamic:financing:create')}
        title="Agreement and proof"
      />
      {open === 'approve' && <ApproveModal c={c} onClose={close} />}
      {open === 'amend' && <AmendModal c={c} onClose={close} />}
      {open === 'event' && <EventModal c={c} accounts={accounts} onClose={close} />}
      {open === 'close' && (
        <ReasonModal
          title={c.status === 'draft' ? 'Cancel this contract' : 'Close this contract'}
          text={
            rule.partnership && c.status === 'active'
              ? 'Share any profit for the last days first. Nothing can be recorded on it afterwards.'
              : 'Nothing can be recorded on it afterwards.'
          }
          label={c.status === 'draft' ? 'Cancel contract' : 'Close contract'}
          path={`/islamic/financing/contracts/${c.id}/close`}
          done="Contract ended"
          onClose={close}
        />
      )}
      {undo && (
        <ReasonModal
          title={`Reverse: ${eventLabel(c.type, c.side, undo.kind)}`}
          text="An opposite entry is added to your books. The first one stays, marked as reversed."
          label="Reverse"
          withDate
          path={`/islamic/financing/events/${undo.id}/reverse`}
          done="Reversed in your books"
          onClose={() => setUndo(null)}
        />
      )}
    </>
  );
}

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <>
      <dt>{label}</dt>
      <dd>{children}</dd>
    </>
  );
}
