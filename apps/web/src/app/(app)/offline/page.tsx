'use client';

import { Alert, Badge, Button, Card, EmptyState, formatNaira, PageHead } from '@barakah/ui';
import { useOffline } from '@/lib/offline';
import type { OutboxKind } from '@/lib/offline-queue';

const KIND: Record<OutboxKind, string> = {
  quick_sale: 'Quick sale',
  receipt: 'Receipt',
  expense: 'Expense',
  contact: 'Contact',
  stock_entry: 'Stock movement',
};

/** Everything made on this device without internet: what is waiting to be sent, and what was refused. */
export default function OutboxPage() {
  const { online, allowed, fromDevice, waiting, sending, send, discard } = useOffline();
  const ready = waiting.filter((w) => !w.refused);
  const refused = waiting.filter((w) => w.refused);

  return (
    <>
      <PageHead
        title="Saved on this device"
        sub="Records made without internet. Each is sent once when the connection returns, so nothing is recorded twice."
        actions={
          online &&
          ready.length > 0 && (
            <Button loading={sending} onClick={() => void send()}>
              Send now
            </Button>
          )
        }
      />
      {!allowed && (
        <Alert tone="info">
          Offline mode is not on for your role, so nothing new can be kept on this device. Anything
          already saved here is still sent. Ask the owner to turn offline mode on in Company
          settings.
        </Alert>
      )}
      {fromDevice && (
        <Alert tone="warning">
          You opened Barakah without internet. Pages show what this device saved when you last used
          them online.
        </Alert>
      )}
      <Card title="Waiting to be sent">
        {ready.length === 0 ? (
          <EmptyState icon="circle-check" title="Nothing waiting">
            Everything made on this device has been sent.
          </EmptyState>
        ) : (
          <ul className="list">
            {ready.map((w) => (
              <li key={w.key}>
                <span>
                  <Badge tone="neutral">{KIND[w.kind ?? 'quick_sale']}</Badge>{' '}
                  {w.label ?? `Sale of ${formatNaira(w.total)}`}
                  <span className="muted small">
                    {' '}
                    · saved {new Date(w.createdAt).toLocaleString('en-NG')}
                  </span>
                </span>
              </li>
            ))}
          </ul>
        )}
      </Card>
      {refused.length > 0 && (
        <Card title="Not accepted">
          <p className="small muted" style={{ marginTop: 0 }}>
            The server refused these. Read why, make the record again if it is still needed, then
            remove it from this list.
          </p>
          <ul className="list">
            {refused.map((w) => (
              <li key={w.key}>
                <span>
                  <Badge tone="danger">{KIND[w.kind ?? 'quick_sale']}</Badge>{' '}
                  {w.label ?? `Sale of ${formatNaira(w.total)}`}
                  <div className="small">{w.refused}</div>
                </span>
                <Button small variant="ghost" onClick={() => void discard(w.key)}>
                  Remove
                </Button>
              </li>
            ))}
          </ul>
        </Card>
      )}
    </>
  );
}
