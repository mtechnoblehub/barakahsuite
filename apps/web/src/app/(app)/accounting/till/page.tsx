'use client';
import {
  Alert,
  Badge,
  Button,
  EmptyState,
  formatNaira,
  Money,
  PageHead,
  Skeleton,
  useToast,
} from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { ActionForm, type FormAction } from '@/components/action-form';
import { ReasonModal } from '@/components/credit-refund';
import { type TillSession, tillTime } from '@/components/till-card';
import { api } from '@/lib/api';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';
import { useSubmit } from '@/lib/use-submit';

export default function TillCountsPage() {
  const { can } = useSession();
  const toast = useToast();
  const qc = useQueryClient();
  const s = useSubmit();
  const allowed = can('accounting:payment:read');
  const mayDecide = can('accounting:payment:approve');
  const q = useApi<{ sessions: TillSession[] }>('/accounting/till/sessions', undefined, {
    enabled: allowed,
  });
  const [back, setBack] = useState<TillSession | null>(null);
  const [reason, setReason] = useState('');
  const [action, setAction] = useState<FormAction | null>(null);
  if (!allowed) return <Alert tone="warning">You do not have permission to see till counts.</Alert>;
  const decide = (t: TillSession, body: object, done: string) =>
    void s.run(async () => {
      await api(`/accounting/till/${t.id}/decide`, { method: 'POST', body });
      await qc.invalidateQueries();
      setBack(null);
      toast(done, 'success');
    });
  return (
    <>
      <PageHead
        title="Till counts"
        sub="Cash each cashier counted at closing, beside what the books expected. Cashiers open and count their own till on Quick sale."
      />
      {q.isPending ? (
        <Skeleton lines={5} />
      ) : q.isError ? (
        <Alert tone="danger">{q.error.message}</Alert>
      ) : q.data.sessions.length === 0 ? (
        <EmptyState title="No tills opened yet">
          When a cashier opens a till on Quick sale, it shows here.
        </EmptyState>
      ) : (
        <div className="table-wrap stack" tabIndex={0} role="region" aria-label="Till counts">
          <table className="table">
            <caption className="visually-hidden">Till counts</caption>
            <thead>
              <tr>
                <th>Till</th>
                <th>Opened</th>
                <th>Closed</th>
                <th>State</th>
                <th className="num-col">Expected</th>
                <th className="num-col">Counted</th>
                <th className="num-col">Difference</th>
                <th>
                  <span className="visually-hidden">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {q.data.sessions.map((t) => (
                <tr key={t.id}>
                  <td>
                    <strong>{t.cashier.name}</strong>
                    <span className="muted small" style={{ display: 'block' }}>
                      {t.number}
                      {t.branch ? `, ${t.branch}` : ''}, started with {formatNaira(t.openingFloat)}
                    </span>
                    {t.note && (
                      <span className="muted small" style={{ display: 'block' }}>
                        {t.note}
                      </span>
                    )}
                  </td>
                  <td>{tillTime(t.openedAt)}</td>
                  <td>{t.closedAt ? tillTime(t.closedAt) : '—'}</td>
                  <td>
                    <div>
                      {t.status === 'open' ? (
                        <Badge tone="info">Open</Badge>
                      ) : t.status === 'counted' ? (
                        <Badge tone="warning">Difference to agree</Badge>
                      ) : (
                        <Badge tone="success">Closed</Badge>
                      )}
                      {t.status === 'closed' && t.decidedBy && t.difference !== '0' && (
                        <span className="muted small" style={{ display: 'block' }}>
                          Agreed by {t.decidedBy}
                        </span>
                      )}
                      {t.surplusHeld !== '0' && (
                        <span className="muted small" style={{ display: 'block' }}>
                          Extra cash not explained yet
                        </span>
                      )}
                    </div>
                  </td>
                  <td className="num-col">{t.expected ? <Money kobo={t.expected} /> : '—'}</td>
                  <td className="num-col">{t.counted ? <Money kobo={t.counted} /> : '—'}</td>
                  <td className="num-col">
                    {t.difference === null
                      ? '—'
                      : t.difference === '0'
                        ? 'None'
                        : `${formatNaira(t.difference.replace('-', ''))} ${t.difference.startsWith('-') ? 'short' : 'over'}`}
                  </td>
                  <td>
                    {t.status === 'counted' && mayDecide && (
                      <div className="actions">
                        <Button
                          small
                          aria-label={`Agree ${t.number}`}
                          disabled={s.pending}
                          onClick={() =>
                            decide(t, { decision: 'approved' }, `${t.number}: difference recorded`)
                          }
                        >
                          Agree
                        </Button>
                        <Button
                          small
                          variant="secondary"
                          aria-label={`Count again: ${t.number}`}
                          onClick={() => {
                            setReason('');
                            setBack(t);
                          }}
                        >
                          Count again
                        </Button>
                      </div>
                    )}
                    {t.surplusHeld !== '0' && mayDecide && (
                      <Button
                        small
                        variant="secondary"
                        aria-label={`Explain the extra cash of ${t.number}`}
                        onClick={() =>
                          setAction({
                            title: `Extra cash at ${t.number}`,
                            intro: `${formatNaira(t.surplusHeld)} more than expected is held as money of unknown origin. Say what it was once you know.`,
                            path: `/accounting/till/${t.id}/classify`,
                            submit: 'Move it',
                            done: 'Extra cash explained',
                            fields: [
                              {
                                name: 'accountId',
                                label: 'Where it belongs',
                                kind: 'account',
                                types: ['income', 'liability'],
                                hint: 'An income account for a sale that was not rung up, or what you owe a customer who overpaid.',
                              },
                              { name: 'note', label: 'What happened', min: 3 },
                              { name: 'date', label: 'Date', kind: 'date' },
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
      )}
      {action && <ActionForm key={action.path} action={action} onClose={() => setAction(null)} />}
      <ReasonModal
        open={back !== null}
        title={`Send ${back?.number ?? ''} back`}
        text="The till opens again, and the cashier counts it once more. They see your reason."
        confirmLabel="Send back"
        minLength={3}
        reason={reason}
        onReason={setReason}
        onClose={() => setBack(null)}
        pending={s.pending}
        onConfirm={() =>
          decide(back!, { decision: 'rejected', note: reason.trim() }, `${back!.number} sent back`)
        }
      />
    </>
  );
}
