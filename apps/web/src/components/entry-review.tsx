'use client';
import { Alert, Button, Card, Modal, Money, TextField } from '@barakah/ui';
import Link from 'next/link';
import { useState } from 'react';
import { api } from '@/lib/api';
import { showDate } from '@/lib/invoice-form';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';
import { useSave } from './foundation/forms';

interface Entry {
  entryId: string;
  entryNo: number;
  date: string;
  memo: string | null;
  kind: 'capital' | 'financing' | 'income';
  account: string;
  amount: string;
  invoices: string[];
}
const KIND = { capital: 'capital', financing: 'financing', income: 'income' } as const;

/** Money received that someone sorted by hand, for a second look: the books balance either way. */
export function EntriesToCheck() {
  const { can } = useSession();
  const allowed = can('accounting:journal:read');
  const q = useApi<{ entries: Entry[] }>('/accounting/entry-reviews', undefined, {
    enabled: allowed,
  });
  const [open, setOpen] = useState<Entry | null>(null);
  const [note, setNote] = useState('');
  const { run, busy } = useSave();
  if (!allowed || q.isPending) return null;
  if (q.isError) return <Alert tone="danger">{q.error.message}</Alert>;
  if (!q.data.entries.length) return null;
  const confirm = async () => {
    const ok = await run(
      () =>
        api(`/accounting/entry-reviews/${open!.entryId}`, {
          method: 'POST',
          body: note.trim() ? { note: note.trim() } : {},
        }),
      'Marked as right',
    );
    if (ok) setOpen(null);
  };
  return (
    <Card>
      <h2>Entries to check</h2>
      <p className="muted">
        These put money received straight into capital, financing or income. The books balance even
        when the account is wrong, for example when a customer’s payment is recorded as capital. If
        one is wrong, open it and reverse it, then record it again in the right place.
      </p>
      <div className="table-wrap" tabIndex={0} role="region" aria-label="Entries to check">
        <table className="table">
          <caption className="visually-hidden">Entries to check</caption>
          <thead>
            <tr>
              <th>Entry</th>
              <th>Date</th>
              <th style={{ minWidth: 220 }}>Recorded as</th>
              <th className="num-col">Amount</th>
              {can('accounting:journal:approve') && <th>Action</th>}
            </tr>
          </thead>
          <tbody>
            {q.data.entries.map((e) => (
              <tr key={`${e.entryId}${e.account}`}>
                <td>
                  <Link className="link" href={`/accounting/journal-entries/${e.entryId}`}>
                    Entry {e.entryNo}
                  </Link>
                  {e.memo && <div className="muted small">{e.memo}</div>}
                </td>
                <td>{showDate(e.date)}</td>
                <td>
                  {e.account} <span className="muted small">({KIND[e.kind]})</span>
                  {e.invoices.length > 0 && (
                    <div className="small">
                      Same amount as unpaid {e.invoices.join(', ')}. Did the customer pay?
                    </div>
                  )}
                </td>
                <td className="num-col">
                  <Money kobo={e.amount} />
                </td>
                {can('accounting:journal:approve') && (
                  <td>
                    <Button
                      variant="secondary"
                      aria-label={`It is right: entry ${e.entryNo}`}
                      onClick={() => {
                        setNote('');
                        setOpen(e);
                      }}
                    >
                      It is right
                    </Button>
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Modal
        open={open !== null}
        title={open ? `Is entry ${open.entryNo} right?` : ''}
        onClose={() => setOpen(null)}
      >
        <p>
          You are confirming that this money belongs in {open?.account}. It leaves this list, and
          your name is kept with it.
        </p>
        <TextField
          label="Note (optional)"
          value={note}
          onChange={(ev) => setNote(ev.target.value)}
          maxLength={300}
        />
        <div className="actions">
          <Button variant="secondary" onClick={() => setOpen(null)}>
            Not now
          </Button>
          <Button loading={busy} onClick={() => void confirm()}>
            Yes, it is right
          </Button>
        </div>
      </Modal>
    </Card>
  );
}
