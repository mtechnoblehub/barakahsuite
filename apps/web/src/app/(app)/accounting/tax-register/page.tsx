'use client';
import { TAX_FILING_TYPE_KEYS, TAX_FILING_TYPES, type TaxFilingType } from '@barakah/contracts';
import { Alert, Badge, Card, EmptyState, Money, PageHead, Skeleton, plainLabel } from '@barakah/ui';
import Link from 'next/link';
import { useState } from 'react';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';

interface TaxRegisterRow {
  id: string;
  date: string;
  number: string;
  party: string;
  sourceType:
    | 'invoice'
    | 'bill'
    | 'supplier_payment'
    | 'tax_payment'
    | 'tax_refund'
    | 'owner_entry';
  sourceId: string;
  amountKobo: string;
  status: string;
  note: string | null;
}

interface TaggedTaxRow extends TaxRegisterRow {
  taxTag: 'VAT' | 'WHT';
}

interface TaxRegisterBucket {
  totalKobo: string;
  ledgerBalanceKobo?: string;
  items: TaxRegisterRow[];
}

interface TaxRegisters {
  vatReceivable: TaxRegisterBucket;
  vatPayable: TaxRegisterBucket;
  vatReceived: TaxRegisterBucket;
  vatPaid: TaxRegisterBucket;
  whtReceivable: TaxRegisterBucket;
  whtPayable: TaxRegisterBucket;
  whtReceived: TaxRegisterBucket;
  whtPaid: TaxRegisterBucket;
}

interface TaxComplianceOverview {
  filings: Array<{
    id: string;
    number: string;
    taxType: TaxFilingType;
    taxLabel: string;
    authority: string;
    periodLabel: string;
    periodStart: string;
    periodEnd: string;
    dueDate: string;
    assessedKobo: string;
    status: string;
    filingReference: string | null;
    filedAt: string | null;
    notes: string | null;
  }>;
}

type TaxTab = 'receivable' | 'payable' | 'received' | 'paid' | 'filingHistory';

const TABS: Array<{ key: TaxTab; label: string; description: string }> = [
  {
    key: 'receivable',
    label: 'Tax Receivable',
    description:
      'Combined VAT Receivable (Input VAT on open bills & VAT withheld by customers) and Withholding Tax Receivable.',
  },
  {
    key: 'payable',
    label: 'Tax Payable',
    description:
      'Combined VAT Payable (Output VAT on open invoices) and Withholding Tax Payable deducted from supplier payments.',
  },
  {
    key: 'received',
    label: 'Tax Received',
    description:
      'Combined Output VAT and Withholding Tax settled/received on paid customer invoices.',
  },
  {
    key: 'paid',
    label: 'Tax Paid',
    description:
      'Combined VAT and Withholding Tax remitted to NRS plus Input VAT paid on settled supplier bills.',
  },
  {
    key: 'filingHistory',
    label: 'Filing History',
    description:
      'All tax returns created, accrued, filed, or paid, with filing dates and references.',
  },
];

function sourceHref(r: TaxRegisterRow): string {
  if (r.sourceType === 'invoice') return `/accounting/invoices/${r.sourceId}`;
  if (r.sourceType === 'bill') return `/accounting/bills/${r.sourceId}`;
  if (r.sourceType === 'supplier_payment') return `/accounting/supplier-payments/${r.sourceId}`;
  if (r.sourceType === 'owner_entry') return '/accounting/owner-money';
  return '/accounting/tax';
}

function mergeBuckets(
  vat: TaxRegisterBucket,
  wht: TaxRegisterBucket,
): {
  totalKobo: string;
  ledgerBalanceKobo?: string;
  items: TaggedTaxRow[];
} {
  const items: TaggedTaxRow[] = [
    ...vat.items.map((r) => ({ ...r, taxTag: 'VAT' as const })),
    ...wht.items.map((r) => ({ ...r, taxTag: 'WHT' as const })),
  ].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));

  const totalKobo = (BigInt(vat.totalKobo) + BigInt(wht.totalKobo)).toString();
  const ledgerBalanceKobo =
    vat.ledgerBalanceKobo !== undefined || wht.ledgerBalanceKobo !== undefined
      ? (BigInt(vat.ledgerBalanceKobo ?? '0') + BigInt(wht.ledgerBalanceKobo ?? '0')).toString()
      : undefined;

  return { totalKobo, ledgerBalanceKobo, items };
}

export default function TaxRegisterPage() {
  const { can } = useSession();
  const allowed = can('accounting:payment:read');

  const regQ = useApi<TaxRegisters>('/accounting/tax-compliance/registers', undefined, {
    enabled: allowed,
  });
  const overviewQ = useApi<TaxComplianceOverview>('/accounting/tax-compliance', undefined, {
    enabled: allowed,
  });

  const [tab, setTab] = useState<TaxTab>('receivable');
  const [taxFilter, setTaxFilter] = useState<'all' | 'VAT' | 'WHT'>('all');
  const [historyTaxType, setHistoryTaxType] = useState<string>('all');
  const [historyStatus, setHistoryStatus] = useState<string>('all');

  if (!allowed) {
    return <Alert tone="warning">You do not have permission to view tax registers.</Alert>;
  }

  const meta = TABS.find((t) => t.key === tab)!;

  return (
    <>
      <PageHead
        title="Tax"
        sub="Track Tax Receivable, Tax Payable, Tax Received, Tax Paid, and Filing History across your books."
      />

      <nav className="tabs" aria-label="Tax sections" style={{ flexWrap: 'wrap' }}>
        {TABS.map((t) => (
          <button
            key={t.key}
            type="button"
            className="tab"
            aria-current={tab === t.key ? 'page' : undefined}
            onClick={() => setTab(t.key)}
          >
            {t.label}
          </button>
        ))}
      </nav>

      {tab === 'filingHistory' ? (
        overviewQ.isPending ? (
          <Skeleton lines={5} />
        ) : overviewQ.isError ? (
          <Alert tone="danger">{overviewQ.error.message}</Alert>
        ) : (
          (() => {
            const allFilings = overviewQ.data.filings;
            const filtered = allFilings.filter((f) => {
              if (historyTaxType !== 'all' && f.taxType !== historyTaxType) return false;
              if (historyStatus === 'submitted') {
                return f.status === 'filed' || f.status === 'paid' || f.status === 'amended';
              }
              if (historyStatus !== 'all' && f.status !== historyStatus) return false;
              return true;
            });
            const totalAssessed = filtered
              .reduce((acc, f) => acc + BigInt(f.assessedKobo), 0n)
              .toString();
            const submittedCount = filtered.filter(
              (f) => f.status === 'filed' || f.status === 'paid' || f.status === 'amended',
            ).length;
            return (
              <Card title="Filing History">
                <p className="muted" style={{ marginBlockStart: 0 }}>
                  {meta.description}
                </p>
                <div className="form-grid" style={{ marginBlockEnd: 16 }}>
                  <div className="field">
                    <label htmlFor="tax-fh-type">Tax type</label>
                    <select
                      id="tax-fh-type"
                      className="input"
                      value={historyTaxType}
                      onChange={(e) => setHistoryTaxType(e.target.value)}
                    >
                      <option value="all">All tax types</option>
                      {TAX_FILING_TYPE_KEYS.map((k) => (
                        <option key={k} value={k}>
                          {TAX_FILING_TYPES[k]}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="field">
                    <label htmlFor="tax-fh-status">Status</label>
                    <select
                      id="tax-fh-status"
                      className="input"
                      value={historyStatus}
                      onChange={(e) => setHistoryStatus(e.target.value)}
                    >
                      <option value="all">All statuses</option>
                      <option value="submitted">Filed / Paid / Amended</option>
                      <option value="filed">Filed</option>
                      <option value="paid">Paid</option>
                      <option value="amended">Amended</option>
                      <option value="accrued">Accrued</option>
                      <option value="draft">Draft</option>
                    </select>
                  </div>
                </div>
                <div className="actions" style={{ gap: 24, marginBlockEnd: 16 }}>
                  <div>
                    <span className="muted small">Returns shown</span>
                    <div>
                      <strong>{filtered.length}</strong>
                    </div>
                  </div>
                  <div>
                    <span className="muted small">Filed / Paid</span>
                    <div>
                      <strong>{submittedCount}</strong>
                    </div>
                  </div>
                  <div>
                    <span className="muted small">Total assessed</span>
                    <div>
                      <strong>
                        <Money kobo={totalAssessed} />
                      </strong>
                    </div>
                  </div>
                </div>
                {filtered.length === 0 ? (
                  <EmptyState title="No filing history yet">
                    Create and file tax returns under{' '}
                    <Link href="/accounting/tax-compliance">Tax compliance &amp; NRS</Link> to see
                    them recorded here.
                  </EmptyState>
                ) : (
                  <div
                    className="table-wrap"
                    tabIndex={0}
                    role="region"
                    aria-label="Tax filing history"
                  >
                    <table className="table">
                      <thead>
                        <tr>
                          <th>Return</th>
                          <th>Tax type &amp; Period</th>
                          <th>Authority</th>
                          <th>Filed on</th>
                          <th>Due date</th>
                          <th>Reference</th>
                          <th>Status</th>
                          <th className="num-col">Assessed</th>
                        </tr>
                      </thead>
                      <tbody>
                        {filtered.map((f) => (
                          <tr key={f.id}>
                            <td>
                              <strong>{f.number}</strong>
                            </td>
                            <td>
                              <div>{f.taxLabel}</div>
                              <div className="muted small">
                                {f.periodLabel} ({f.periodStart} to {f.periodEnd})
                              </div>
                            </td>
                            <td>{f.authority}</td>
                            <td>
                              {f.filedAt
                                ? new Date(f.filedAt).toLocaleDateString('en-NG', {
                                    day: '2-digit',
                                    month: 'short',
                                    year: 'numeric',
                                  })
                                : '—'}
                            </td>
                            <td>{f.dueDate}</td>
                            <td className="muted small">{f.filingReference ?? '—'}</td>
                            <td>
                              <Badge
                                tone={
                                  f.status === 'filed' || f.status === 'paid'
                                    ? 'success'
                                    : f.status === 'accrued'
                                      ? 'info'
                                      : 'warning'
                                }
                              >
                                {plainLabel(f.status)}
                              </Badge>
                            </td>
                            <td className="num-col money">
                              <Money kobo={f.assessedKobo} />
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </Card>
            );
          })()
        )
      ) : regQ.isPending ? (
        <Skeleton lines={5} />
      ) : regQ.isError ? (
        <Alert tone="danger">{regQ.error.message}</Alert>
      ) : (
        (() => {
          const merged =
            tab === 'receivable'
              ? mergeBuckets(regQ.data.vatReceivable, regQ.data.whtReceivable)
              : tab === 'payable'
                ? mergeBuckets(regQ.data.vatPayable, regQ.data.whtPayable)
                : tab === 'received'
                  ? mergeBuckets(regQ.data.vatReceived, regQ.data.whtReceived)
                  : mergeBuckets(regQ.data.vatPaid, regQ.data.whtPaid);

          const visible =
            taxFilter === 'all' ? merged.items : merged.items.filter((r) => r.taxTag === taxFilter);
          const visibleTotal = visible
            .reduce((acc, r) => acc + BigInt(r.amountKobo), 0n)
            .toString();

          return (
            <Card title={meta.label}>
              <p className="muted" style={{ marginBlockStart: 0 }}>
                {meta.description}
              </p>
              <div
                className="actions"
                style={{
                  justifyContent: 'space-between',
                  alignItems: 'flex-end',
                  marginBlockEnd: 16,
                }}
              >
                <div className="actions" style={{ gap: 24 }}>
                  <div>
                    <span className="muted small">Register total</span>
                    <div>
                      <strong>
                        <Money kobo={visibleTotal} />
                      </strong>
                    </div>
                  </div>
                  {taxFilter === 'all' && merged.ledgerBalanceKobo !== undefined && (
                    <div>
                      <span className="muted small">Ledger balance</span>
                      <div>
                        <strong>
                          <Money kobo={merged.ledgerBalanceKobo} />
                        </strong>
                      </div>
                    </div>
                  )}
                </div>
                <div className="field" style={{ minInlineSize: 160 }}>
                  <label htmlFor="tax-kind-filter">Filter by tax</label>
                  <select
                    id="tax-kind-filter"
                    className="input"
                    value={taxFilter}
                    onChange={(e) => setTaxFilter(e.target.value as 'all' | 'VAT' | 'WHT')}
                  >
                    <option value="all">All (VAT &amp; WHT)</option>
                    <option value="VAT">VAT only</option>
                    <option value="WHT">Withholding only</option>
                  </select>
                </div>
              </div>
              {visible.length === 0 ? (
                <EmptyState title={`No ${meta.label.toLowerCase()} records yet`}>
                  Records appear here automatically as invoices, bills, supplier payments, and tax
                  remittances are posted.
                </EmptyState>
              ) : (
                <div className="table-wrap" tabIndex={0} role="region" aria-label={meta.label}>
                  <table className="table">
                    <thead>
                      <tr>
                        <th>Date</th>
                        <th>Tax</th>
                        <th>Document</th>
                        <th>Party</th>
                        <th>Details</th>
                        <th>Status</th>
                        <th className="num-col">Amount</th>
                      </tr>
                    </thead>
                    <tbody>
                      {visible.map((r) => (
                        <tr key={r.id}>
                          <td>{r.date}</td>
                          <td>
                            <Badge tone={r.taxTag === 'VAT' ? 'info' : 'neutral'}>{r.taxTag}</Badge>
                          </td>
                          <td>
                            <Link href={sourceHref(r)}>
                              <strong>{r.number}</strong>
                            </Link>
                          </td>
                          <td>{r.party}</td>
                          <td className="muted small">{r.note ?? '—'}</td>
                          <td>
                            <Badge
                              tone={
                                r.status === 'paid' || r.status === 'posted' ? 'success' : 'info'
                              }
                            >
                              {plainLabel(r.status)}
                            </Badge>
                          </td>
                          <td className="num-col money">
                            <Money kobo={r.amountKobo} />
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </Card>
          );
        })()
      )}
    </>
  );
}
