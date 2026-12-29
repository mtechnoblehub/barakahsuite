'use client';
import { ForeignAmount } from '@/components/currency-fields';
import { ImportCsv } from '@/components/csv-import';
import { ExportCsv } from '@/components/list-export';
import {
  Alert,
  Button,
  buttonClass,
  EmptyState,
  Modal,
  Money,
  PageHead,
  RowActions,
  SelectField,
  Skeleton,
  StatusBadge,
  TextField,
  useToast,
} from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useState } from 'react';
import { api } from '@/lib/api';
import { showDate } from '@/lib/invoice-form';
import { messageFor } from '@/lib/messages';
import { Pager, PartyCell, SearchBox } from '@/components/list-kit';
import { useDebounced } from '@/lib/use-debounced';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';
import type { InvoiceRow } from '@/lib/types';

const PAGE = 20;
const STATUSES = ['draft', 'submitted', 'partially_paid', 'paid', 'overdue', 'cancelled'];
const LABEL: Record<string, string> = {
  draft: 'Draft',
  submitted: 'Approved',
  partially_paid: 'Partially paid',
  paid: 'Paid',
  overdue: 'Overdue',
  cancelled: 'Cancelled',
};

export default function InvoicesPage() {
  return (
    <Suspense fallback={null}>
      <InvoicesView />
    </Suspense>
  );
}

function InvoicesView() {
  const { can } = useSession();
  const router = useRouter();
  const toast = useToast();
  const qc = useQueryClient();
  const [deleteTarget, setDeleteTarget] = useState<InvoiceRow | null>(null);
  const [cancelTarget, setCancelTarget] = useState<InvoiceRow | null>(null);
  const [cancelReason, setCancelReason] = useState('');
  const [actionBusy, setActionBusy] = useState(false);
  // Links such as the dashboard's overdue card arrive with ?status=overdue.
  const wanted = useSearchParams().get('status') ?? '';
  const [status, setStatus] = useState(STATUSES.includes(wanted) ? wanted : '');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [search, setSearch] = useState('');
  const term = useDebounced(search.trim());
  const [offset, setOffset] = useState(0);
  const q = useApi<{ invoices: InvoiceRow[]; total?: number }>('/accounting/invoices', {
    status,
    from,
    to,
    search: term,
    limit: PAGE + 1,
    offset,
  });
  const rows = q.data?.invoices.slice(0, PAGE) ?? [];
  const more = (q.data?.invoices.length ?? 0) > PAGE;
  const filtered = Boolean(term || status || from || to);
  const reset = (fn: () => void) => () => {
    fn();
    setOffset(0);
  };

  return (
    <>
      <PageHead
        title="Sales invoices"
        sub={
          typeof q.data?.total === 'number'
            ? `${q.data.total.toLocaleString()} ${q.data.total === 1 ? 'invoice' : 'invoices'} · Invoices you have raised, and what is owed on each.`
            : 'Invoices you have raised, and what is owed on each.'
        }
        actions={
          <div className="actions">
            <ExportCsv preset="invoices" query={{ status, from, to, search: term }} />
            <ImportCsv kind="invoices" />
            {can('accounting:invoice:create') && (
              <Link className={buttonClass('primary')} href="/accounting/invoices/new">
                New invoice
              </Link>
            )}
          </div>
        }
      />
      <div className="toolbar">
        <SearchBox
          value={search}
          onChange={(v) => {
            setSearch(v);
            setOffset(0);
          }}
          placeholder="Number or customer"
        />
        <SelectField
          label="Status"
          value={status}
          onChange={(e) => reset(() => setStatus(e.target.value))()}
        >
          <option value="">All</option>
          {STATUSES.map((s) => (
            <option key={s} value={s}>
              {LABEL[s]}
            </option>
          ))}
        </SelectField>
        <TextField
          label="From"
          type="date"
          value={from}
          onChange={(e) => reset(() => setFrom(e.target.value))()}
        />
        <TextField
          label="To"
          type="date"
          value={to}
          onChange={(e) => reset(() => setTo(e.target.value))()}
        />
        {filtered && (
          <Button
            allowReadOnly
            variant="ghost"
            onClick={reset(() => {
              setSearch('');
              setStatus('');
              setFrom('');
              setTo('');
            })}
          >
            Clear filters
          </Button>
        )}
      </div>
      {q.isPending ? (
        <Skeleton lines={5} />
      ) : q.isError ? (
        <Alert tone="danger">{q.error.message}</Alert>
      ) : rows.length === 0 ? (
        <EmptyState
          title={filtered ? 'No invoices match' : 'No invoices yet'}
          action={
            !filtered && can('accounting:invoice:create') ? (
              <Link className={buttonClass('primary')} href="/accounting/invoices/new">
                Create your first invoice
              </Link>
            ) : undefined
          }
        >
          {filtered
            ? 'Try different words or dates, or another status.'
            : 'Create one to see it here with what is owed.'}
        </EmptyState>
      ) : (
        <>
          <div className="table-wrap stack" tabIndex={0} role="region" aria-label="Sales invoices">
            <table className="table">
              <caption className="visually-hidden">Sales invoices</caption>
              <thead>
                <tr>
                  <th>Number</th>
                  <th>Customer</th>
                  <th>Issued</th>
                  <th>Due</th>
                  <th>Status</th>
                  <th className="num-col">Amount</th>
                  <th className="num-col">Owing</th>
                  <th>
                    <span className="visually-hidden">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map((i) => {
                  const isOpen = ['submitted', 'partially_paid', 'overdue'].includes(i.status);
                  return (
                    <tr key={i.id}>
                      <td>
                        <Link className="link" href={`/accounting/invoices/${i.id}`}>
                          {i.number ?? 'Draft'}
                        </Link>
                      </td>
                      <td>
                        <Link className="link" href={`/accounting/customers/${i.contact.id}`}>
                          <PartyCell name={i.contact.name} />
                        </Link>
                      </td>
                      <td>{showDate(i.issueDate)}</td>
                      <td className={i.status === 'overdue' ? 'due-late' : undefined}>
                        {showDate(i.dueDate)}
                      </td>
                      <td>
                        <StatusBadge
                          status={
                            i.status === 'draft' && i.approval
                              ? i.approval
                              : i.status === 'submitted'
                                ? 'approved'
                                : i.status
                          }
                        />
                      </td>
                      <td className="num-col">
                        <div>
                          <Money kobo={i.total} />
                          {i.foreign && (
                            <div className="muted small">
                              <ForeignAmount
                                currency={i.foreign.currency}
                                minor={i.foreign.total}
                              />
                            </div>
                          )}
                        </div>
                      </td>
                      <td className="num-col">
                        <Money kobo={i.outstanding} />
                      </td>
                      <td className="num-col">
                        <RowActions
                          title={i.number ? `Invoice ${i.number}` : 'Draft invoice'}
                          sub={i.contact.name}
                          actions={[
                            {
                              label: 'Open invoice',
                              icon: 'eye',
                              allowReadOnly: true,
                              onSelect: () => router.push(`/accounting/invoices/${i.id}`),
                            },
                            {
                              label: 'Edit draft',
                              icon: 'pencil',
                              hidden: !(i.status === 'draft' && can('accounting:invoice:edit')),
                              onSelect: () => router.push(`/accounting/invoices/${i.id}/edit`),
                            },
                            {
                              label: 'Credit note',
                              icon: 'file-minus',
                              hidden: !(
                                i.status !== 'draft' &&
                                i.status !== 'cancelled' &&
                                can('accounting:credit_note:create')
                              ),
                              onSelect: () =>
                                router.push(`/accounting/credit-notes/new?invoiceId=${i.id}`),
                            },
                            {
                              label: 'Cancel invoice',
                              icon: 'ban',
                              danger: true,
                              hidden: !(isOpen && can('accounting:invoice:approve')),
                              onSelect: () => {
                                setCancelTarget(i);
                                setCancelReason('');
                              },
                            },
                            {
                              label: 'Delete draft',
                              icon: 'trash-2',
                              danger: true,
                              hidden: !(i.status === 'draft' && can('accounting:invoice:delete')),
                              onSelect: () => setDeleteTarget(i),
                            },
                          ]}
                        />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <Pager
            offset={offset}
            shown={rows.length}
            size={PAGE}
            more={more}
            total={q.data?.total}
            onChange={setOffset}
          />

          <Modal
            open={Boolean(deleteTarget)}
            onClose={() => setDeleteTarget(null)}
            title="Delete draft invoice"
          >
            <p className="small muted">
              Delete this draft invoice for <strong>{deleteTarget?.contact.name}</strong>? This
              cannot be undone.
            </p>
            <div className="actions" style={{ justifyContent: 'flex-end', marginTop: '1rem' }}>
              <Button variant="ghost" onClick={() => setDeleteTarget(null)}>
                Keep draft
              </Button>
              <Button
                variant="danger"
                loading={actionBusy}
                onClick={async () => {
                  if (!deleteTarget) return;
                  setActionBusy(true);
                  try {
                    await api(`/accounting/invoices/${deleteTarget.id}`, { method: 'DELETE' });
                    await qc.invalidateQueries();
                    toast('Draft deleted');
                    setDeleteTarget(null);
                  } catch (err) {
                    toast(messageFor(err), 'danger');
                  } finally {
                    setActionBusy(false);
                  }
                }}
              >
                Delete draft
              </Button>
            </div>
          </Modal>

          <Modal
            open={Boolean(cancelTarget)}
            onClose={() => setCancelTarget(null)}
            title={`Cancel ${cancelTarget?.number ?? 'invoice'}`}
          >
            <p className="small muted">
              Cancelling reverses the accounting entry for{' '}
              <strong>{cancelTarget?.contact.name}</strong>. The invoice stays on record for audit
              and its number is not reused.
            </p>
            <TextField
              label="Reason for cancelling"
              required
              placeholder="e.g. Wrong quantity or duplicate invoice"
              value={cancelReason}
              onChange={(e) => setCancelReason(e.target.value)}
            />
            <div className="actions" style={{ justifyContent: 'flex-end', marginTop: '1rem' }}>
              <Button variant="ghost" onClick={() => setCancelTarget(null)}>
                Back
              </Button>
              <Button
                variant="danger"
                loading={actionBusy}
                disabled={cancelReason.trim().length < 3}
                onClick={async () => {
                  if (!cancelTarget) return;
                  setActionBusy(true);
                  try {
                    await api(`/accounting/invoices/${cancelTarget.id}/cancel`, {
                      method: 'POST',
                      body: { reason: cancelReason.trim() },
                    });
                    await qc.invalidateQueries();
                    toast('Invoice cancelled');
                    setCancelTarget(null);
                  } catch (err) {
                    toast(messageFor(err), 'danger');
                  } finally {
                    setActionBusy(false);
                  }
                }}
              >
                Confirm cancel
              </Button>
            </div>
          </Modal>
        </>
      )}
    </>
  );
}
