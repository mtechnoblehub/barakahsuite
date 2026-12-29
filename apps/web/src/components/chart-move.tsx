'use client';
import { Alert, Button, Card, Modal, Skeleton, useToast } from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api } from '@/lib/api';
import { useApi } from '@/lib/queries';
import { useSubmit } from '@/lib/use-submit';

interface Preview {
  accounts: Array<{
    id: string;
    from: string;
    to: string;
    name: string;
    newName: string;
    kind: 'standard' | 'bank' | 'own';
  }>;
  added: number;
}

/** Offers a business on the old account numbers the framework's, showing every change before it is made. */
export function ChartMove() {
  const [open, setOpen] = useState(false);
  return (
    <Card title="New account numbers are available">
      <p>
        Your chart uses the earlier numbering. You can move to the standard chart, which has more
        accounts ready to use. Your balances and past entries do not change.
      </p>
      <Button variant="secondary" onClick={() => setOpen(true)}>
        See what would change
      </Button>
      {open && <MoveDialog onClose={() => setOpen(false)} />}
    </Card>
  );
}

function MoveDialog({ onClose }: { onClose: () => void }) {
  const toast = useToast();
  const qc = useQueryClient();
  const s = useSubmit();
  const q = useApi<Preview>('/accounting/chart/framework-move');
  const changed = (q.data?.accounts ?? []).filter((a) => a.from !== a.to || a.name !== a.newName);
  return (
    <Modal open onClose={onClose} title="Move to the standard chart">
      {q.isPending ? (
        <Skeleton lines={6} />
      ) : q.isError ? (
        <Alert tone="danger">{q.error.message}</Alert>
      ) : (
        <>
          <p>
            {changed.length} of your accounts get a new number, and {q.data.added} accounts are
            added. You cannot undo this, so check the list first. Files you import afterwards must
            use the new numbers.
          </p>
          <div
            className="table-wrap"
            tabIndex={0}
            role="region"
            aria-label="Accounts that change"
            style={{ maxBlockSize: '50vh', overflow: 'auto' }}
          >
            <table className="table">
              <caption className="visually-hidden">Accounts that change</caption>
              <thead>
                <tr>
                  <th>Now</th>
                  <th>New number</th>
                  <th>Name</th>
                </tr>
              </thead>
              <tbody>
                {changed.map((a) => (
                  <tr key={a.id}>
                    <td>{a.from}</td>
                    <td>{a.to}</td>
                    <td>
                      {a.newName}
                      {a.newName !== a.name && (
                        <div className="muted small">Now called {a.name}</div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
      <div className="modal-actions">
        <Button allowReadOnly type="button" variant="ghost" onClick={onClose}>
          Not now
        </Button>
        <Button
          loading={s.pending}
          disabled={!q.data}
          onClick={() =>
            void s.run(async () => {
              await api('/accounting/chart/framework-move', { method: 'POST', body: {} });
              await qc.invalidateQueries();
              toast('Your chart now uses the new account numbers');
              onClose();
            })
          }
        >
          Move to the new numbers
        </Button>
      </div>
    </Modal>
  );
}
