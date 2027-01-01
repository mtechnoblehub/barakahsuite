'use client';
import { Alert, Button, Card, Modal, Money, TextField, useToast } from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api } from '@/lib/api';
import { showDate } from '@/lib/invoice-form';
import { useApi } from '@/lib/queries';
import { useSubmit } from '@/lib/use-submit';

export type PostingRequestKind =
  | 'lease'
  | 'lease_change'
  | 'lease_end'
  | 'employee_benefits'
  | 'revaluation'
  | 'provision'
  | 'provision_movement'
  | 'tax_accrual'
  | 'deferred_tax'
  | 'acquisition'
  | 'acquisition_link'
  | 'owner_money_out'
  | 'dividend'
  | 'dividend_payment'
  | 'entry_reversal'
  | 'petty_cash_count'
  | 'posting_rule'
  | 'going_concern'
  | 'discontinued_operation';

interface PostingRequest {
  id: string;
  kind: PostingRequestKind;
  label: string;
  title: string;
  amountKobo: string | null;
  requestedBy: string | null;
  requestedAt: string;
  mine: boolean;
  canDecide: boolean;
}

/** What the server answers when an entry has to wait for a second person instead of being posted. */
export interface MaybeRequested {
  requestId?: string;
}

/** What to tell the person who saved: that it is in the books, or that someone else has to approve it first. */
export const savedMessage = (r: MaybeRequested | null | undefined, posted: string) =>
  r?.requestId ? 'Sent for approval. It is posted once someone else approves it.' : posted;

/** Entries on this page that wait for a second person. Shows nothing when there are none. */
export function PostingRequests({ kinds }: { kinds: PostingRequestKind[] }) {
  const toast = useToast();
  const qc = useQueryClient();
  const act = useSubmit();
  const [busy, setBusy] = useState<string | null>(null);
  const [refusing, setRefusing] = useState<PostingRequest | null>(null);
  const [note, setNote] = useState('');
  const q = useApi<{ requests: PostingRequest[] }>('/accounting/posting-requests');
  if (q.isError)
    return <Alert tone="danger">Could not load the entries waiting for approval.</Alert>;
  const rows = (q.data?.requests ?? []).filter((r) => kinds.includes(r.kind));
  if (rows.length === 0) return null;
  const decide = (r: PostingRequest, decision: 'approved' | 'rejected') => {
    setBusy(r.id);
    void act.run(async () => {
      await api(`/accounting/posting-requests/${r.id}/decide`, {
        method: 'POST',
        body: { decision, ...(decision === 'rejected' ? { note: note.trim() } : {}) },
      });
      await qc.invalidateQueries();
      setRefusing(null);
      toast(
        decision === 'approved' ? 'Approved and posted' : r.mine ? 'Request withdrawn' : 'Rejected',
        'success',
      );
    });
  };
  return (
    <Card title="Waiting for approval">
      <ul className="list">
        {rows.map((r) => (
          <li key={r.id}>
            <span>
              <strong>{r.title}</strong>
              <span className="muted small" style={{ display: 'block' }}>
                {r.label}, asked by {r.mine ? 'you' : (r.requestedBy ?? 'a former member')} on{' '}
                {showDate(r.requestedAt.slice(0, 10))}
              </span>
            </span>
            <span className="row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
              {r.amountKobo && <Money kobo={r.amountKobo} />}
              {r.canDecide && (
                <Button
                  small
                  loading={act.pending && busy === r.id && !refusing}
                  disabled={act.pending}
                  onClick={() => decide(r, 'approved')}
                >
                  Approve
                </Button>
              )}
              {(r.canDecide || r.mine) && (
                <Button
                  small
                  variant="secondary"
                  disabled={act.pending}
                  onClick={() => {
                    setNote('');
                    setRefusing(r);
                  }}
                >
                  {r.mine ? 'Withdraw' : 'Reject'}
                </Button>
              )}
              {r.mine && !r.canDecide && (
                <span className="muted small">Someone else has to approve this</span>
              )}
            </span>
          </li>
        ))}
      </ul>
      <Modal
        open={refusing !== null}
        onClose={() => setRefusing(null)}
        title={refusing?.mine ? 'Withdraw this request' : 'Reject this request'}
      >
        <div className="stack">
          <p className="small muted">Nothing is posted. The reason is kept with the request.</p>
          <TextField
            label="Reason"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            required
          />
          <div className="actions" style={{ justifyContent: 'flex-end' }}>
            <Button variant="ghost" onClick={() => setRefusing(null)}>
              Keep it
            </Button>
            <Button
              variant="danger"
              loading={act.pending}
              disabled={note.trim().length < 3}
              onClick={() => refusing && decide(refusing, 'rejected')}
            >
              {refusing?.mine ? 'Withdraw' : 'Reject'}
            </Button>
          </div>
        </div>
      </Modal>
    </Card>
  );
}
