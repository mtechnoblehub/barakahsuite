'use client';
import { Alert, Badge, Button, Card, Money, plainLabel, useToast } from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useState } from 'react';
import { ActionForm, type FormAction } from '@/components/action-form';
import { api } from '@/lib/api';
import { showDate } from '@/lib/invoice-form';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';
import { useSubmit } from '@/lib/use-submit';

interface Exception {
  id: string;
  label: string;
  href: string;
  title: string;
  reason: string;
  severity?: 'low' | 'medium' | 'high';
  amountKobo: string | null;
  status: 'open' | 'resolved' | 'dismissed';
  ownerId: string | null;
  owner: string | null;
  tries: number;
  firstAt: string;
  ageDays: number;
  closedBy: string | null;
  note: string | null;
}
const PATH = '/accounting/posting-exceptions';
const age = (days: number) =>
  days === 0 ? 'since today' : days === 1 ? 'for 1 day' : `for ${days} days`;

/** What the system tried to post by itself and could not. */
export function PostingExceptions({ showEmpty = false }: { showEmpty?: boolean } = {}) {
  const { can } = useSession();
  const toast = useToast();
  const qc = useQueryClient();
  const act = useSubmit();
  const [busy, setBusy] = useState<string | null>(null);
  const [action, setAction] = useState<FormAction | null>(null);
  const [closed, setClosed] = useState(false);
  const q = useApi<{ exceptions: Exception[]; people: Array<{ id: string; name: string }> }>(
    PATH,
    undefined,
    { enabled: can('accounting:journal:read') },
  );
  if (q.isError)
    return <Alert tone="danger">Could not load the entries that were not posted.</Alert>;
  const all = q.data?.exceptions ?? [];
  if (all.length === 0 && !showEmpty) return null;
  const rows = all.filter((x) => closed || x.status === 'open');
  const past = all.some((x) => x.status !== 'open');
  return (
    <Card title="Could not be posted">
      <p className="muted small">
        The system tried to post these and could not. Put right what the reason says, then try
        again.
      </p>
      {act.message && <Alert tone="danger">{act.message}</Alert>}
      {rows.length === 0 && <p className="muted small">Nothing is waiting.</p>}
      <ul className="list">
        {rows.map((x) => (
          <li key={x.id}>
            <span>
              <strong>{x.title}</strong>{' '}
              {x.severity && x.status === 'open' && (
                <Badge
                  tone={
                    x.severity === 'high'
                      ? 'danger'
                      : x.severity === 'medium'
                        ? 'warning'
                        : 'neutral'
                  }
                >
                  {plainLabel(x.severity)}
                </Badge>
              )}
              <span className="small" style={{ display: 'block' }}>
                {x.reason}
              </span>
              <span className="muted small" style={{ display: 'block' }}>
                <Link href={x.href}>{x.label}</Link>, {showDate(x.firstAt.slice(0, 10))}
                {x.status === 'open'
                  ? `, waiting ${age(x.ageDays)}, tried ${x.tries === 1 ? 'once' : `${x.tries} times`}. ${x.owner ? `${x.owner} is looking into it` : 'Nobody is looking into it yet'}`
                  : `${x.closedBy ? `, closed by ${x.closedBy}` : ''}${x.note ? `: ${x.note}` : ''}`}
              </span>
            </span>
            <span className="row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
              {x.amountKobo && <Money kobo={x.amountKobo} />}
              {x.status !== 'open' && (
                <Badge tone={x.status === 'resolved' ? 'success' : 'neutral'}>
                  {plainLabel(x.status)}
                </Badge>
              )}
              {x.status === 'open' && can('accounting:journal:approve') && (
                <Button
                  small
                  loading={act.pending && busy === x.id}
                  disabled={act.pending}
                  onClick={() => {
                    setBusy(x.id);
                    void act.run(async () => {
                      try {
                        await api(`${PATH}/${x.id}/retry`, { method: 'POST' });
                        toast('Posted', 'success');
                      } finally {
                        await qc.invalidateQueries();
                      }
                    });
                  }}
                >
                  Try again
                </Button>
              )}
              {x.status === 'open' && can('accounting:journal:edit') && (
                <Button
                  small
                  variant="secondary"
                  onClick={() =>
                    setAction({
                      title: 'Who is looking into this?',
                      intro: x.title,
                      path: `${PATH}/${x.id}/assign`,
                      submit: 'Save',
                      done: 'Saved',
                      body: (v) => ({ ownerId: v.ownerId ?? null }),
                      fields: [
                        {
                          name: 'ownerId',
                          label: 'Person',
                          kind: 'select',
                          optional: true,
                          options: (q.data?.people ?? []).map((p) => ({
                            value: p.id,
                            label: p.name,
                          })),
                        },
                      ],
                    })
                  }
                >
                  Give to someone
                </Button>
              )}
              {x.status === 'open' && can('accounting:journal:approve') && (
                <Button
                  small
                  variant="ghost"
                  onClick={() =>
                    setAction({
                      title: 'Take this off the list',
                      intro: `${x.title}: nothing is posted. If the system tries again and cannot, it comes back.`,
                      path: `${PATH}/${x.id}/dismiss`,
                      submit: 'Take off the list',
                      done: 'Taken off the list',
                      danger: true,
                      fields: [{ name: 'note', label: 'Reason', min: 3 }],
                    })
                  }
                >
                  Take off the list
                </Button>
              )}
            </span>
          </li>
        ))}
      </ul>
      {past && (
        <Button small variant="ghost" onClick={() => setClosed(!closed)}>
          {closed ? 'Hide the ones dealt with' : 'Show the ones dealt with'}
        </Button>
      )}
      {action && <ActionForm key={action.path} action={action} onClose={() => setAction(null)} />}
    </Card>
  );
}
