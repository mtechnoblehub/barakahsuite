'use client';
import { ImportCsv } from '@/components/csv-import';
import { ExportCsv } from '@/components/list-export';
import {
  Alert,
  Badge,
  Button,
  buttonClass,
  EmptyState,
  Modal,
  Money,
  PageHead,
  SelectField,
  Skeleton,
  StatusBadge,
  useToast,
} from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useMemo, useState } from 'react';
import { Pager, PartyCell } from '@/components/list-kit';
import { api } from '@/lib/api';
import { showDate } from '@/lib/invoice-form';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';
import type { Expense } from '@/lib/types';

const PAGE = 100;

const STATES: Array<[string, string]> = [
  ['draft', 'Draft'],
  ['pending_approval', 'Pending approval'],
  ['under_review', 'Under review'],
  ['changes_requested', 'Changes requested'],
  ['approved', 'Approved'],
  ['rejected', 'Rejected'],
  ['posted', 'Posted'],
  ['cancelled', 'Cancelled'],
];

const APPROVABLE_STATES = new Set([
  'draft',
  'changes_requested',
  'pending_approval',
  'under_review',
]);

interface BulkApproveResponse {
  approved: number;
  skipped: number;
  failed: number;
  failedIds: string[];
  errors: Array<{ id: string; error: string }>;
  remaining: number;
}

export default function ExpensesPage() {
  const { can } = useSession();
  const canApprove = can('accounting:expense:approve');
  const toast = useToast();
  const qc = useQueryClient();

  const [state, setState] = useState('');
  const [offset, setOffset] = useState(0);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());

  const [bulkMode, setBulkMode] = useState<'selected' | 'all' | null>(null);
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<{ approved: number; failed: number; total: number }>({
    approved: 0,
    failed: 0,
    total: 0,
  });
  const [bulkErrors, setBulkErrors] = useState<Array<{ id: string; error: string }>>([]);

  const q = useApi<{ expenses: Expense[]; total?: number; approvableCount?: number }>(
    '/accounting/expenses',
    {
      state,
      limit: PAGE + 1,
      offset,
    },
  );

  const rows = useMemo(() => q.data?.expenses.slice(0, PAGE) ?? [], [q.data]);
  const more = (q.data?.expenses.length ?? 0) > PAGE;
  const approvableOnPage = useMemo(
    () =>
      rows.filter(
        (e) =>
          e.source !== 'payment_out' &&
          e.source !== 'external_commission' &&
          APPROVABLE_STATES.has(e.state),
      ),
    [rows],
  );
  const approvableCount = q.data?.approvableCount ?? approvableOnPage.length;

  const allOnPageSelected =
    approvableOnPage.length > 0 && approvableOnPage.every((e) => selected.has(e.id));

  const toggleAllOnPage = () => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (allOnPageSelected) {
        for (const e of approvableOnPage) next.delete(e.id);
      } else {
        for (const e of approvableOnPage) next.add(e.id);
      }
      return next;
    });
  };

  const toggleOne = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const openBulkModal = (mode: 'selected' | 'all') => {
    setBulkErrors([]);
    setProgress({
      approved: 0,
      failed: 0,
      total: mode === 'selected' ? selected.size : approvableCount,
    });
    setBulkMode(mode);
  };

  const runBulkApprove = async () => {
    if (!bulkMode || running) return;
    setRunning(true);
    setBulkErrors([]);
    let totalApproved = 0;
    let totalFailed = 0;
    const allErrors: Array<{ id: string; error: string }> = [];

    try {
      if (bulkMode === 'selected') {
        const ids = Array.from(selected);
        setProgress({ approved: 0, failed: 0, total: ids.length });
        for (let i = 0; i < ids.length; i += 100) {
          const chunk = ids.slice(i, i + 100);
          const res = await api<BulkApproveResponse>('/accounting/expenses/bulk-approve', {
            method: 'POST',
            body: { ids: chunk },
          });
          totalApproved += res.approved;
          totalFailed += res.failed;
          allErrors.push(...res.errors);
          setProgress({ approved: totalApproved, failed: totalFailed, total: ids.length });
        }
      } else {
        const excludeIds: string[] = [];
        const expectedTotal = approvableCount;
        setProgress({ approved: 0, failed: 0, total: expectedTotal });
        const stateFilter = APPROVABLE_STATES.has(state) ? state : undefined;

        for (;;) {
          const res = await api<BulkApproveResponse>('/accounting/expenses/bulk-approve', {
            method: 'POST',
            body: {
              allPending: true,
              ...(stateFilter ? { state: stateFilter } : {}),
              ...(excludeIds.length ? { excludeIds: excludeIds.slice(0, 500) } : {}),
              limit: 100,
            },
          });
          totalApproved += res.approved;
          totalFailed += res.failed;
          excludeIds.push(...res.failedIds);
          allErrors.push(...res.errors);
          setProgress({
            approved: totalApproved,
            failed: totalFailed,
            total: Math.max(expectedTotal, totalApproved + totalFailed + res.remaining),
          });
          if (res.remaining <= 0 || (res.approved === 0 && res.skipped === 0)) break;
        }
      }

      setSelected(new Set());
      await qc.invalidateQueries();
      if (allErrors.length > 0) {
        setBulkErrors(allErrors.slice(0, 20));
        toast(
          `${totalApproved.toLocaleString()} approved & posted, ${totalFailed.toLocaleString()} could not be approved`,
          'danger',
        );
      } else {
        setBulkMode(null);
        toast(
          `${totalApproved.toLocaleString()} ${totalApproved === 1 ? 'expense' : 'expenses'} approved and posted`,
        );
      }
    } catch (err) {
      toast((err as Error).message || 'Could not approve expenses', 'danger');
    } finally {
      setRunning(false);
    }
  };

  return (
    <>
      <PageHead
        title="Expenses"
        sub={`${typeof q.data?.total === 'number' ? `${q.data.total.toLocaleString()} ${q.data.total === 1 ? 'expense' : 'expenses'} · ` : ''}${
          canApprove ? 'Expenses claimed by everyone in the business.' : 'Your expenses.'
        }`}
        actions={
          <div className="actions">
            <ExportCsv preset="expenses" query={{ state }} />
            <ImportCsv kind="expenses" />
            {canApprove && approvableCount > 0 && (
              <Button variant="secondary" onClick={() => openBulkModal('all')}>
                Approve all ({approvableCount.toLocaleString()})
              </Button>
            )}
            {can('accounting:expense:create') && (
              <Link className={buttonClass('primary')} href="/accounting/expenses/new">
                New expense
              </Link>
            )}
          </div>
        }
      />
      <div className="toolbar">
        <SelectField
          label="Status"
          value={state}
          onChange={(e) => {
            setState(e.target.value);
            setOffset(0);
            setSelected(new Set());
          }}
        >
          <option value="">All</option>
          {STATES.map(([v, l]) => (
            <option key={v} value={v}>
              {l}
            </option>
          ))}
        </SelectField>
      </div>

      {canApprove && selected.size > 0 && (
        <div
          className="card stack"
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '0.75rem',
            padding: '0.75rem 1rem',
          }}
        >
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.75rem' }}>
            <strong>
              {selected.size.toLocaleString()} {selected.size === 1 ? 'expense' : 'expenses'}{' '}
              selected
            </strong>
            {allOnPageSelected && approvableCount > selected.size && (
              <Button variant="ghost" onClick={() => openBulkModal('all')}>
                Approve all {approvableCount.toLocaleString()} unposted instead
              </Button>
            )}
          </div>
          <div className="actions">
            <Button variant="ghost" onClick={() => setSelected(new Set())}>
              Clear selection
            </Button>
            <Button onClick={() => openBulkModal('selected')}>
              Approve &amp; post selected ({selected.size.toLocaleString()})
            </Button>
          </div>
        </div>
      )}

      {q.isPending ? (
        <Skeleton lines={5} />
      ) : q.isError ? (
        <Alert tone="danger">{q.error.message}</Alert>
      ) : rows.length === 0 ? (
        <EmptyState title={state ? 'No expenses match' : 'No expenses yet'}>
          Record a cost (with an optional receipt) and send it for approval, or import expenses from
          a CSV.
        </EmptyState>
      ) : (
        <>
          <div className="table-wrap stack" tabIndex={0} role="region" aria-label="Expenses">
            <table className="table">
              <caption className="visually-hidden">Expenses</caption>
              <thead>
                <tr>
                  {canApprove && (
                    <th style={{ width: '2.25rem' }}>
                      <input
                        type="checkbox"
                        aria-label="Select all unposted expenses on this page"
                        checked={allOnPageSelected}
                        disabled={approvableOnPage.length === 0}
                        onChange={toggleAllOnPage}
                      />
                    </th>
                  )}
                  <th>Date</th>
                  <th>Expense</th>
                  <th>Category</th>
                  <th>Claimed by</th>
                  <th>Status</th>
                  <th className="num-col">Amount</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((e) => {
                  const isPaymentOut = e.source === 'payment_out';
                  const isExtComm = e.source === 'external_commission';
                  const canSelect = !isPaymentOut && !isExtComm && APPROVABLE_STATES.has(e.state);
                  return (
                    <tr key={`${e.source ?? 'expense'}-${e.id}`}>
                      {canApprove && (
                        <td>
                          {canSelect ? (
                            <input
                              type="checkbox"
                              aria-label={`Select ${e.description}`}
                              checked={selected.has(e.id)}
                              onChange={() => toggleOne(e.id)}
                            />
                          ) : null}
                        </td>
                      )}
                      <td>{showDate(e.date)}</td>
                      <td>
                        <Link
                          className="link"
                          href={
                            isPaymentOut
                              ? `/accounting/supplier-payments/${e.id}`
                              : isExtComm
                                ? '/accounting/commission'
                                : `/accounting/expenses/${e.id}`
                          }
                        >
                          {e.description}
                        </Link>
                        {isPaymentOut && (
                          <>
                            {' '}
                            <Badge tone="neutral">Payment out</Badge>
                          </>
                        )}
                        {isExtComm && (
                          <>
                            {' '}
                            <Badge tone="info">Commission</Badge>
                          </>
                        )}
                      </td>
                      <td>{e.category.name}</td>
                      <td>
                        <PartyCell name={e.claimant.name} />
                      </td>
                      <td>
                        <StatusBadge status={e.state} />
                      </td>
                      <td className="num-col">
                        <Money kobo={e.amount} />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <Pager
            offset={offset}
            size={PAGE}
            shown={rows.length}
            more={more}
            total={q.data?.total}
            onChange={(next) => {
              setOffset(next);
              setSelected(new Set());
            }}
          />
        </>
      )}

      <Modal
        open={bulkMode !== null}
        onClose={() => {
          if (!running) setBulkMode(null);
        }}
        title={
          bulkMode === 'all'
            ? `Approve and post all ${approvableCount.toLocaleString()} unposted expenses?`
            : `Approve and post ${selected.size.toLocaleString()} selected ${selected.size === 1 ? 'expense' : 'expenses'}?`
        }
      >
        {bulkErrors.length > 0 ? (
          <>
            <Alert tone="warning">
              {progress.approved.toLocaleString()} approved and posted,{' '}
              {progress.failed.toLocaleString()} could not be approved.
            </Alert>
            <ul className="todo-list">
              {bulkErrors.map((err) => (
                <li key={err.id}>{err.error}</li>
              ))}
            </ul>
            <div className="modal-actions">
              <Button allowReadOnly onClick={() => setBulkMode(null)}>
                Done
              </Button>
            </div>
          </>
        ) : (
          <>
            <p className="muted">
              Each expense will be approved and posted straight into your books (receipts are
              optional). Posted expenses cannot be edited afterwards.
            </p>
            {running && (
              <Alert tone="info">
                Approving and posting… {progress.approved.toLocaleString()} of{' '}
                {progress.total.toLocaleString()} done
                {progress.failed > 0 ? ` (${progress.failed.toLocaleString()} skipped)` : ''}. Keep
                this tab open until finished.
              </Alert>
            )}
            <div className="modal-actions">
              <Button
                allowReadOnly
                variant="ghost"
                disabled={running}
                onClick={() => setBulkMode(null)}
              >
                Cancel
              </Button>
              <Button loading={running} onClick={() => void runBulkApprove()}>
                {bulkMode === 'all'
                  ? `Approve & post all (${approvableCount.toLocaleString()})`
                  : `Approve & post (${selected.size.toLocaleString()})`}
              </Button>
            </div>
          </>
        )}
      </Modal>
    </>
  );
}
