'use client';
import { JOURNAL_TYPE_CODES, JOURNAL_TYPES } from '@barakah/contracts';
import { ImportCsv } from '@/components/csv-import';
import { ExportCsv } from '@/components/list-export';
import {
  Alert,
  buttonClass,
  Card,
  EmptyState,
  Money,
  PageHead,
  parseNairaToKobo,
  SelectField,
  Skeleton,
  StatusBadge,
  TextField,
} from '@barakah/ui';
import Link from 'next/link';
import { useState } from 'react';
import { showDate } from '@/lib/invoice-form';
import { PostingRequests } from '@/components/posting-requests';
import { Pager, SearchBox } from '@/components/list-kit';
import { useApi } from '@/lib/queries';
import { useDebounced } from '@/lib/use-debounced';
import { type JournalOptions, type JournalRow, sourceLabel } from '@/lib/journal-ui';
import { useSession } from '@/lib/session';

const PAGE = 20;
export default function JournalEntriesPage() {
  const { can } = useSession();
  const [search, setSearch] = useState('');
  const term = useDebounced(search.trim());
  const [f, setF] = useState<Record<string, string>>({});
  const [offset, setOffset] = useState(0);
  const kobo = (t: string | undefined) => {
    const n = t?.trim() ? parseNairaToKobo(t) : null;
    return n === null ? undefined : n.toString();
  };
  const { min, max, ...picked } = f;
  const query = Object.fromEntries(
    Object.entries({ search: term, ...picked, min: kobo(min), max: kobo(max) }).filter(
      (x): x is [string, string] => Boolean(x[1]),
    ),
  );
  const narrowed = Object.keys(query).length > 0;
  const set = (key: string, value: string) => {
    setF((x) => ({ ...x, [key]: value }));
    setOffset(0);
  };
  const options = useApi<JournalOptions>('/accounting/journal-options', undefined, {
    enabled: can('accounting:journal:read'),
  });
  const q = useApi<{ entries: JournalRow[]; more: boolean; total?: number }>(
    '/accounting/journal-entries',
    { ...query, limit: PAGE, offset },
    { enabled: can('accounting:journal:read') },
  );
  const docs = useApi<{
    journals: Array<{
      id: string;
      number: string;
      date: string;
      memo: string;
      state: string;
      by: string;
      reversal: boolean;
      total: string;
    }>;
  }>('/accounting/journals', { limit: 10 }, { enabled: can('accounting:journal:read') });
  if (!can('accounting:journal:read'))
    return <Alert tone="warning">You do not have permission to see journal entries.</Alert>;
  const rows = q.data?.entries ?? [];
  return (
    <>
      <PageHead
        title="Journal entries"
        sub={
          typeof q.data?.total === 'number'
            ? `${q.data.total.toLocaleString()} ${q.data.total === 1 ? 'entry' : 'entries'} · Every posting in your books. Invoices, receipts and payments post on their own; a manual journal is for an adjustment, and needs approval before it posts.`
            : 'Every posting in your books. Invoices, receipts and payments post on their own; a manual journal is for an adjustment, and needs approval before it posts.'
        }
        actions={
          <div className="actions">
            <ExportCsv preset="journalEntries" query={query} />
            <ImportCsv kind="journals" label="Import opening balances" />
            {can('accounting:journal:create') && (
              <Link className={buttonClass('primary')} href="/accounting/journals/new">
                New journal
              </Link>
            )}
          </div>
        }
      />
      <PostingRequests kinds={['entry_reversal']} />
      {docs.data && docs.data.journals.length > 0 && (
        <Card title="Manual journals">
          <ul className="list" aria-label="Manual journals">
            {docs.data.journals.map((j) => (
              <li key={j.id}>
                <span>
                  <Link className="link" href={`/accounting/journals/${j.id}`}>
                    {j.number}
                  </Link>{' '}
                  {j.memo} <span className="muted small">· {j.by}</span>
                </span>
                <span>
                  <StatusBadge status={j.state} /> {j.reversal ? '' : <Money kobo={j.total} />}
                </span>
              </li>
            ))}
          </ul>
        </Card>
      )}
      <div className="toolbar">
        <SearchBox
          value={search}
          onChange={(v) => {
            setSearch(v);
            setOffset(0);
          }}
          placeholder="Entry number or description"
        />
        <SelectField
          label="Type"
          value={f.type ?? ''}
          onChange={(e) => set('type', e.target.value)}
        >
          <option value="">All types</option>
          {JOURNAL_TYPE_CODES.map((t) => (
            <option key={t} value={t}>
              {JOURNAL_TYPES[t]}
            </option>
          ))}
        </SelectField>
        <TextField
          label="From"
          type="date"
          value={f.from ?? ''}
          onChange={(e) => set('from', e.target.value)}
        />
        <TextField
          label="To"
          type="date"
          value={f.to ?? ''}
          onChange={(e) => set('to', e.target.value)}
        />
        <SelectField
          label="Status"
          value={f.status ?? ''}
          onChange={(e) => set('status', e.target.value)}
        >
          <option value="">Any status</option>
          <option value="posted">Posted</option>
          <option value="reversed">Reversed</option>
          <option value="reversal">Reversals</option>
        </SelectField>
        {(options.data?.people.length ?? 0) > 1 && (
          <SelectField
            label="Posted by"
            value={f.userId ?? ''}
            onChange={(e) => set('userId', e.target.value)}
          >
            <option value="">Anyone</option>
            {options.data!.people.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </SelectField>
        )}
        {(options.data?.funds.length ?? 0) > 0 && (
          <SelectField
            label="Fund"
            value={f.fundId ?? ''}
            onChange={(e) => set('fundId', e.target.value)}
          >
            <option value="">Any fund</option>
            {options.data!.funds.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </SelectField>
        )}
        <TextField
          label="Amount from (₦)"
          inputMode="decimal"
          value={f.min ?? ''}
          onChange={(e) => set('min', e.target.value)}
        />
        <TextField
          label="Amount to (₦)"
          inputMode="decimal"
          value={f.max ?? ''}
          onChange={(e) => set('max', e.target.value)}
        />
      </div>
      {q.isPending ? (
        <Skeleton lines={5} />
      ) : q.isError ? (
        <Alert tone="danger">{q.error.message}</Alert>
      ) : rows.length === 0 ? (
        <EmptyState title={narrowed ? 'No entries match' : 'No entries yet'}>
          {narrowed
            ? 'Try a different number or word, or clear a filter.'
            : 'Entries appear here as you record sales and spending.'}
        </EmptyState>
      ) : (
        <>
          <div className="table-wrap stack" tabIndex={0} role="region" aria-label="Journal entries">
            <table className="table">
              <caption className="visually-hidden">Journal entries</caption>
              <thead>
                <tr>
                  <th>No.</th>
                  <th>Date</th>
                  <th>Type</th>
                  <th>From</th>
                  <th>Description</th>
                  <th>Posted by</th>
                  <th className="num-col">Amount</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id}>
                    <td>
                      <Link className="link" href={`/accounting/journal-entries/${r.id}`}>
                        {r.number}
                      </Link>
                    </td>
                    <td>{showDate(r.date)}</td>
                    <td>{r.typeName}</td>
                    <td>
                      {sourceLabel(r.source)}
                      {r.reversal ? ' (reversal)' : r.reversed ? ' (reversed)' : ''}
                    </td>
                    <td>{r.memo ?? '—'}</td>
                    <td>{r.by ?? '—'}</td>
                    <td className="num-col">
                      <Money kobo={r.total} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <Pager
            offset={offset}
            shown={rows.length}
            size={PAGE}
            more={q.data!.more}
            total={q.data!.total}
            onChange={setOffset}
          />
        </>
      )}
    </>
  );
}
