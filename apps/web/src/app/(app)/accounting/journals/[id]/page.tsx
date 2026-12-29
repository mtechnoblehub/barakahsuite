'use client';
import {
  Alert,
  Button,
  buttonClass,
  Card,
  formatNaira,
  Money,
  PageHead,
  Skeleton,
  StatusBadge,
  useToast,
} from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { use } from 'react';
import { Attachments } from '@/components/attachments';
import { ApprovalTrail } from '@/components/approval-trail';
import { LineDimensions } from '@/components/line-dimensions';
import { api } from '@/lib/api';
import { showDate } from '@/lib/invoice-form';
import { useApi } from '@/lib/queries';
import type { JournalDoc } from '@/lib/journal-ui';
import { useSession } from '@/lib/session';
import { useSubmit } from '@/lib/use-submit';

export default function JournalPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const { can, state } = useSession();
  const me = state.status === 'ready' ? state.me : null;
  const toast = useToast();
  const qc = useQueryClient();
  const s = useSubmit();
  const q = useApi<JournalDoc>(`/accounting/journals/${id}`);
  if (q.isPending) return <Skeleton lines={5} />;
  if (q.isError)
    return (
      <Alert tone="danger">
        {q.error.status === 404 ? 'That journal was not found.' : q.error.message}
      </Alert>
    );
  const j = q.data;
  const posted = j.entryId !== null;
  const mine = me?.id === j.createdBy.id;
  const sum = (k: 'debit' | 'credit') => j.lines.reduce((t, l) => t + BigInt(l[k]), 0n).toString();
  return (
    <>
      <PageHead
        title={`${j.number}: ${j.memo}`}
        sub={`${j.typeName} · ${showDate(j.date)} · written by ${j.createdBy.name}`}
        actions={
          <>
            <StatusBadge status={posted ? 'posted' : j.state} />
            {j.state === 'draft' && mine && !j.reverses && can('accounting:journal:create') && (
              <Link className={buttonClass('secondary')} href={`/accounting/journals/${j.id}/edit`}>
                Edit
              </Link>
            )}
            {!posted && (
              <Link className={buttonClass('secondary')} href={`/approvals/${j.workflowId}`}>
                {j.state === 'draft' ? 'Send for approval' : 'Approval history'}
              </Link>
            )}
            {j.state === 'approved' && !posted && can('accounting:journal:create') && (
              <Button
                loading={s.pending}
                onClick={() =>
                  void s.run(async () => {
                    await api(`/accounting/journals/${j.id}/post`, { method: 'POST', body: {} });
                    await qc.invalidateQueries();
                    toast('Journal posted to the books');
                  })
                }
              >
                Post to the books
              </Button>
            )}
            {posted && (
              <Link
                className={buttonClass('secondary')}
                href={`/accounting/journal-entries/${j.entryId}`}
              >
                View entry
              </Link>
            )}
          </>
        }
      />
      {j.reverses && (
        <Alert tone="info">
          This reverses entry{' '}
          <Link className="link" href={`/accounting/journal-entries/${j.reverses.id}`}>
            {j.reverses.number}
          </Link>
          . It copies that entry with debits and credits swapped.
        </Alert>
      )}
      {!posted && j.state !== 'rejected' && j.state !== 'cancelled' && (
        <Alert tone="info">
          Not in the books yet.{' '}
          {j.state === 'approved'
            ? 'It is approved: post it to put it in the books.'
            : 'It needs approval from someone other than its author, then it can be posted.'}
        </Alert>
      )}
      {!posted && j.evidenceRequired && j.evidence === 0 && (
        <Alert tone="warning">
          Your company asks for evidence on every journal. Attach the document behind it below, or
          it cannot be posted.
        </Alert>
      )}
      {j.fxRate && (
        <p>
          Written in {j.currency} at ₦{j.fxRate} for 1 {j.currency}. The amounts below are in naira.
        </p>
      )}
      <Card>
        <div className="table-wrap stack" tabIndex={0} role="region" aria-label="Journal lines">
          <table className="table">
            <caption className="visually-hidden">Journal lines</caption>
            <thead>
              <tr>
                <th>Account</th>
                <th className="num-col">Debit</th>
                <th className="num-col">Credit</th>
              </tr>
            </thead>
            <tbody>
              {j.lines.map((l, i) => (
                <tr key={i}>
                  <td>
                    {l.code} {l.account}
                    {l.memo && <div className="small">{l.memo}</div>}
                    <LineDimensions d={l} />
                    {l.foreign && (
                      <div className="muted small">
                        {j.currency} {formatNaira(l.foreign, { symbol: false })}
                      </div>
                    )}
                  </td>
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
                <th>Total</th>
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
      {!j.reverses && (
        <Attachments
          type="manual_journal"
          id={j.id}
          canAdd={can('accounting:journal:create')}
          title="Evidence"
        />
      )}
      <ApprovalTrail workflowId={j.workflowId} />
    </>
  );
}
