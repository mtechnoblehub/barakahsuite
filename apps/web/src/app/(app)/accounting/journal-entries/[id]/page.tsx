'use client';
import {
  Alert,
  Badge,
  Button,
  Card,
  formatNaira,
  Money,
  PageHead,
  Skeleton,
  TextField,
  useToast,
} from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { use, useState } from 'react';
import { LineDimensions } from '@/components/line-dimensions';
import { sourceHref } from '@/components/report-views';
import { ConfirmDialog } from '@/components/confirm';
import { api } from '@/lib/api';
import { useSession } from '@/lib/session';
import { useSubmit } from '@/lib/use-submit';
import { showDate } from '@/lib/invoice-form';
import { useApi } from '@/lib/queries';
import { PostingRequests, savedMessage } from '@/components/posting-requests';
import { type Dimensions, sourceLabel } from '@/lib/journal-ui';

interface Entry {
  id: string;
  number: number;
  date: string;
  source: string;
  typeName: string;
  memo: string | null;
  sourceId: string;
  sourceNumber: string | null;
  status: 'posted' | 'reversed' | 'reversal';
  period: { name: string; status: string };
  postedAt: string;
  postedBy: string | null;
  approvedBy: Array<{ name: string; at: string }>;
  journalId: string | null;
  reversedBy: string | null;
  reversible: boolean;
  /** undone together with the record behind it, rather than by a journal */
  undoesRecord: boolean;
  lines: Array<
    Dimensions & {
      code: string;
      account: string;
      debit: string;
      credit: string;
      memo: string | null;
      currency: string | null;
      foreign: string | null;
      rate: string | null;
    }
  >;
}
const STATUS = {
  posted: ['Posted', 'success'],
  reversed: ['Reversed', 'warning'],
  reversal: ['Reversal of another entry', 'info'],
} as const;
const when = (t: string) =>
  new Date(t).toLocaleString('en-GB', {
    timeZone: 'Africa/Lagos',
    dateStyle: 'medium',
    timeStyle: 'short',
  });

export default function JournalEntryPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const q = useApi<Entry>(`/accounting/journal-entries/${id}`);
  const { can } = useSession();
  const router = useRouter();
  const toast = useToast();
  const qc = useQueryClient();
  const s = useSubmit();
  const [reversing, setReversing] = useState(false);
  const [reason, setReason] = useState('');
  if (q.isPending) return <Skeleton lines={5} />;
  if (q.isError)
    return (
      <Alert tone="danger">
        {q.error.status === 404 ? 'That entry was not found.' : q.error.message}
      </Alert>
    );
  const e = q.data;
  const href = sourceHref(e.source, e.sourceId);
  const sum = (k: 'debit' | 'credit') => e.lines.reduce((s, l) => s + BigInt(l[k]), 0n).toString();
  return (
    <>
      <PageHead title={`Entry ${e.number}`} sub={`${e.typeName} · ${showDate(e.date)}`} />
      {e.reversedBy && (
        <Alert tone="info">
          This entry has been reversed.{' '}
          <Link className="link" href={`/accounting/journal-entries/${e.reversedBy}`}>
            See the reversal
          </Link>
          .
        </Alert>
      )}
      <PostingRequests kinds={['entry_reversal']} />
      {e.memo && <p>{e.memo}</p>}
      <Card>
        <dl className="kv">
          <dt>Status</dt>
          <dd>
            <Badge tone={STATUS[e.status][1]}>{STATUS[e.status][0]}</Badge>
          </dd>
          <dt>Period</dt>
          <dd>
            {e.period.name} ({e.period.status})
          </dd>
          <dt>Came from</dt>
          <dd>
            {sourceLabel(e.source)}{' '}
            {href ? (
              <Link className="link" href={href}>
                {e.sourceNumber ?? 'Open'}
              </Link>
            ) : (
              e.sourceNumber
            )}
          </dd>
          <dt>Posted</dt>
          <dd>
            {when(e.postedAt)}
            {e.postedBy ? ` by ${e.postedBy}` : ''}
          </dd>
          <dt>Approved by</dt>
          <dd>
            {e.approvedBy.length
              ? e.approvedBy.map((a) => `${a.name}, ${when(a.at)}`).join('; ')
              : 'No approval was needed'}
          </dd>
        </dl>
      </Card>
      {e.journalId && (
        <p>
          <Link className="link" href={`/accounting/journals/${e.journalId}`}>
            Open the journal and its approval
          </Link>
        </p>
      )}
      {e.reversible && can('accounting:journal:create') && (
        <p>
          <Button variant="secondary" onClick={() => setReversing(true)}>
            Reverse this entry
          </Button>
        </p>
      )}
      <ConfirmDialog
        open={reversing}
        title={`Reverse entry ${e.number}?`}
        confirmLabel={e.undoesRecord ? 'Reverse' : 'Start the reversal'}
        keepLabel="Not now"
        danger={false}
        pending={s.pending}
        onClose={() => setReversing(false)}
        onConfirm={() =>
          void s.run(async () => {
            const r = await api<{ id?: string; requestId?: string }>(
              `/accounting/journal-entries/${e.id}/reverse`,
              { method: 'POST', body: { reason: reason.trim() } },
            );
            await qc.invalidateQueries();
            if (!r.id) {
              setReversing(false);
              setReason('');
              toast(savedMessage(r, 'Entry reversed'), 'success');
              return;
            }
            toast('Reversal drafted. It needs approval before it is posted.');
            router.push(`/accounting/journals/${r.id}`);
          })
        }
      >
        {e.undoesRecord ? (
          <p>
            This undoes the entry dated today, and puts the record behind it back to how it was
            before. If someone else can approve entries, it waits for them first. The original stays
            on record.
          </p>
        ) : (
          <p>
            This drafts a new journal that undoes the entry, with debits and credits swapped.
            Nothing changes in the books until someone else approves it and it is posted. The
            original stays on record.
          </p>
        )}
        {e.source === 'bank_statement_line' && (
          <p>
            It keeps the original date, because the bank’s date does not change. Once it is posted,
            the bank statement line is free to be recorded again in the right account.
          </p>
        )}
        <TextField
          label="Why is it being reversed?"
          value={reason}
          onChange={(ev) => setReason(ev.target.value)}
          maxLength={200}
          hint="At least 3 letters."
        />
      </ConfirmDialog>
      <Card>
        <div className="table-wrap stack" tabIndex={0} role="region" aria-label="Entry lines">
          <table className="table">
            <caption className="visually-hidden">Entry lines</caption>
            <thead>
              <tr>
                <th>Account</th>
                <th>Note</th>
                <th className="num-col">Debit</th>
                <th className="num-col">Credit</th>
              </tr>
            </thead>
            <tbody>
              {e.lines.map((l, i) => (
                <tr key={i}>
                  <td>
                    {l.code} {l.account}
                    <LineDimensions d={l} />
                    {l.foreign && (
                      <div className="muted small">
                        {l.currency} {formatNaira(l.foreign, { symbol: false })} at ₦{l.rate}
                      </div>
                    )}
                  </td>
                  <td>{l.memo ?? ''}</td>
                  <td className="num-col">
                    {BigInt(l.debit) > 0n ? <Money kobo={l.debit} /> : ''}
                  </td>
                  <td className="num-col">
                    {BigInt(l.credit) > 0n ? <Money kobo={l.credit} /> : ''}
                  </td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <th colSpan={2}>Total</th>
                <th className="num-col">
                  <Money kobo={sum('debit')} />
                </th>
                <th className="num-col">
                  <Money kobo={sum('credit')} />
                </th>
              </tr>
            </tfoot>
          </table>
        </div>
      </Card>
    </>
  );
}
