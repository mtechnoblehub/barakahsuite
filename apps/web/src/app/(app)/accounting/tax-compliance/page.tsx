'use client';
import {
  DEFERRED_TAX_CATEGORIES,
  DEFERRED_TAX_CATEGORY_KEYS,
  TAX_FILING_TYPE_KEYS,
  TAX_FILING_TYPES,
  type DeferredTaxCategory,
  type TaxFilingType,
} from '@barakah/contracts';
import {
  Alert,
  Badge,
  Button,
  Card,
  EmptyState,
  Modal,
  Money,
  PageHead,
  Skeleton,
  useToast,
  plainLabel,
} from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useState } from 'react';
import { PostingRequests, savedMessage, type MaybeRequested } from '@/components/posting-requests';
import { ActionForm, type FormAction, reverseAction } from '@/components/action-form';
import { EInvoiceModal } from '@/components/e-invoice-modal';
import { api } from '@/lib/api';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';
import { useSubmit } from '@/lib/use-submit';
import { lagosToday } from '@/lib/invoice-form';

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
    taxableProfitKobo: string | null;
    rateBp: number | null;
    assessedKobo: string;
    status: string;
    filingReference: string | null;
    filedAt: string | null;
    accrualEntryId: string | null;
    notes: string | null;
  }>;
  deferredTax: {
    totalAssetKobo: string;
    totalLiabilityKobo: string;
    items: Array<{
      id: string;
      asOfDate: string;
      title: string;
      categoryLabel: string;
      basisType: 'asset' | 'liability';
      temporaryDiffKobo: string;
      rateBp: number;
      kind: 'asset' | 'liability';
      amountKobo: string;
      status: string;
    }>;
  };
  eInvoicing: {
    canSend: boolean;
    setup: { businessId: string; serviceId: string; city: string; productCode: string } | null;
  };
  fiscalInvoices: Array<{
    id: string;
    sourceType: string;
    sourceNumber: string;
    irn: string;
    accessPoint: string;
    status: string;
    attemptCount: number;
    authorityReference: string | null;
    rejectionReason: string | null;
    waiting: boolean;
    lastError: string | null;
  }>;
}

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

type RegisterKey = keyof TaxRegisters;
type PageTab = 'overview' | 'filingHistory' | RegisterKey;

const REGISTER_TABS: Array<{ key: RegisterKey; label: string; description: string }> = [
  {
    key: 'vatReceivable',
    label: 'VAT Receivable',
    description: 'Input VAT on open supplier bills and VAT withheld by customers.',
  },
  {
    key: 'vatPayable',
    label: 'VAT Payable',
    description: 'Output VAT on open/unpaid customer invoices owed to NRS.',
  },
  {
    key: 'vatReceived',
    label: 'VAT Received',
    description: 'Output VAT collected on paid customer invoices.',
  },
  {
    key: 'vatPaid',
    label: 'VAT Paid',
    description: 'VAT remitted to NRS and Input VAT paid on settled supplier bills.',
  },
  {
    key: 'whtReceivable',
    label: 'Withholding Receivable',
    description: 'Withholding tax deducted by customers on open invoices.',
  },
  {
    key: 'whtPayable',
    label: 'Withholding Payable',
    description: 'Withholding tax deducted from supplier payments owed to NRS.',
  },
  {
    key: 'whtReceived',
    label: 'Withholding Received',
    description: 'Withholding tax settled/received on paid customer invoices.',
  },
  {
    key: 'whtPaid',
    label: 'Withholding Paid',
    description: 'Withholding tax remitted to NRS.',
  },
];

function sourceHref(r: TaxRegisterRow): string {
  if (r.sourceType === 'invoice') return `/accounting/invoices/${r.sourceId}`;
  if (r.sourceType === 'bill') return `/accounting/bills/${r.sourceId}`;
  if (r.sourceType === 'supplier_payment') return `/accounting/supplier-payments/${r.sourceId}`;
  if (r.sourceType === 'owner_entry') return '/accounting/owner-money';
  return '/accounting/tax';
}

const today = () => lagosToday();

export default function TaxCompliancePage() {
  const { can } = useSession();
  const toast = useToast();
  const qc = useQueryClient();
  const submit = useSubmit();

  const allowed = can('accounting:payment:read');
  const canCreate = can('accounting:payment:create');
  const canApprove = can('accounting:payment:approve');
  const canJournalApprove = can('accounting:journal:approve');

  const q = useApi<TaxComplianceOverview>('/accounting/tax-compliance', undefined, {
    enabled: allowed,
  });
  const regQ = useApi<TaxRegisters>('/accounting/tax-compliance/registers', undefined, {
    enabled: allowed,
  });
  const [tab, setTab] = useState<PageTab>('overview');
  const [historyTaxType, setHistoryTaxType] = useState<string>('all');
  const [historyStatus, setHistoryStatus] = useState<string>('all');

  const [action, setAction] = useState<FormAction | null>(null);
  const [preparing, setPreparing] = useState(false);
  const [showNewFiling, setShowNewFiling] = useState(false);
  const [taxType, setTaxType] = useState<TaxFilingType>('cit');
  const [periodLabel, setPeriodLabel] = useState('FY2026');
  const [periodStart, setPeriodStart] = useState('2026-01-01');
  const [periodEnd, setPeriodEnd] = useState('2026-12-31');
  const [dueDate, setDueDate] = useState('2027-06-30');
  const [accProfit, setAccProfit] = useState('');
  const [taxAdj, setTaxAdj] = useState('0');
  const [ratePercent, setRatePercent] = useState('30');

  const [showNewDt, setShowNewDt] = useState(false);
  const [dtTitle, setDtTitle] = useState('');
  const [dtCat, setDtCat] = useState<DeferredTaxCategory>('ppe');
  const [dtBasis, setDtBasis] = useState<'asset' | 'liability'>('asset');
  const [dtCarrying, setDtCarrying] = useState('');
  const [dtTaxBase, setDtTaxBase] = useState('');
  const [dtRate, setDtRate] = useState('30');

  if (!allowed) {
    return <Alert tone="warning">You do not have permission to view tax compliance.</Alert>;
  }

  return (
    <>
      <PageHead
        title="Nigeria tax compliance & e-invoicing"
        sub="Company income tax and development levy returns, tax to pay or recover in later years, and e-invoices prepared for NRS."
        actions={
          <div className="actions">
            {canCreate && (
              <Button variant="primary" onClick={() => setShowNewFiling(true)}>
                New tax return
              </Button>
            )}
            {canJournalApprove && (
              <Button variant="secondary" onClick={() => setShowNewDt(true)}>
                New deferred tax item
              </Button>
            )}
          </div>
        }
      />
      {can('accounting:journal:read') && (
        <PostingRequests kinds={['tax_accrual', 'deferred_tax']} />
      )}

      <nav className="tabs" aria-label="Tax compliance sections" style={{ flexWrap: 'wrap' }}>
        <button
          type="button"
          className="tab"
          aria-current={tab === 'overview' ? 'page' : undefined}
          onClick={() => setTab('overview')}
        >
          Compliance &amp; NRS
        </button>
        <button
          type="button"
          className="tab"
          aria-current={tab === 'filingHistory' ? 'page' : undefined}
          onClick={() => setTab('filingHistory')}
        >
          Filing History
        </button>
        {REGISTER_TABS.map((t) => (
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
        q.isPending ? (
          <Skeleton lines={5} />
        ) : q.isError ? (
          <Alert tone="danger">{q.error.message}</Alert>
        ) : (
          (() => {
            const allFilings = q.data.filings;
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
              <div className="stack">
                <Card title="Filing History">
                  <div className="form-grid" style={{ marginBlockEnd: 16 }}>
                    <div className="field">
                      <label htmlFor="fh-tax-type">Tax type</label>
                      <select
                        id="fh-tax-type"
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
                      <label htmlFor="fh-status">Status</label>
                      <select
                        id="fh-status"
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
                    <EmptyState title="No filing history matches your filter">
                      Tax returns you create, accrue, file, or pay will appear here with their
                      filing date and authority reference.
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
              </div>
            );
          })()
        )
      ) : tab !== 'overview' ? (
        (() => {
          const meta = REGISTER_TABS.find((t) => t.key === tab)!;
          if (regQ.isPending) return <Skeleton lines={5} />;
          if (regQ.isError) return <Alert tone="danger">{regQ.error.message}</Alert>;
          const bucket = regQ.data[tab];
          return (
            <div className="stack">
              <Card title={meta.label}>
                <p className="muted" style={{ marginBlockStart: 0 }}>
                  {meta.description}
                </p>
                <div className="actions" style={{ gap: 24, marginBlockEnd: 16 }}>
                  <div>
                    <span className="muted small">Register total</span>
                    <div>
                      <strong>
                        <Money kobo={bucket.totalKobo} />
                      </strong>
                    </div>
                  </div>
                  {bucket.ledgerBalanceKobo !== undefined && (
                    <div>
                      <span className="muted small">Ledger balance</span>
                      <div>
                        <strong>
                          <Money kobo={bucket.ledgerBalanceKobo} />
                        </strong>
                      </div>
                    </div>
                  )}
                </div>
                {bucket.items.length === 0 ? (
                  <EmptyState title={`No ${meta.label.toLowerCase()} records yet`}>
                    Records will appear here automatically as invoices, bills, supplier payments,
                    and tax remittances are posted.
                  </EmptyState>
                ) : (
                  <div className="table-wrap" tabIndex={0} role="region" aria-label={meta.label}>
                    <table className="table">
                      <thead>
                        <tr>
                          <th>Date</th>
                          <th>Document</th>
                          <th>Party</th>
                          <th>Details</th>
                          <th>Status</th>
                          <th className="num-col">Amount</th>
                        </tr>
                      </thead>
                      <tbody>
                        {bucket.items.map((r) => (
                          <tr key={r.id}>
                            <td>{r.date}</td>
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
            </div>
          );
        })()
      ) : q.isPending ? (
        <Skeleton lines={5} />
      ) : q.isError ? (
        <Alert tone="danger">{q.error.message}</Alert>
      ) : (
        <div className="stack">
          <Card title="Tax returns">
            {q.data.filings.length === 0 ? (
              <EmptyState title="No tax returns yet">
                Add a company income tax, development levy, VAT, withholding tax or PAYE return to
                keep its amount, due date and reference.
              </EmptyState>
            ) : (
              <div className="table-wrap" tabIndex={0} role="region" aria-label="Tax filings">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Return</th>
                      <th>Type &amp; Period</th>
                      <th>Due date</th>
                      <th className="num-col">Assessed</th>
                      <th>Status</th>
                      <th>
                        <span className="visually-hidden">Actions</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {q.data.filings.map((f) => (
                      <tr key={f.id}>
                        <td>
                          <strong>{f.number}</strong>
                          <div className="muted small">{f.authority}</div>
                        </td>
                        <td>
                          {f.taxLabel}
                          <div className="muted small">
                            {f.periodLabel}
                            {f.rateBp !== null ? ` · ${(f.rateBp / 100).toFixed(2)}%` : ''}
                          </div>
                        </td>
                        <td>{f.dueDate}</td>
                        <td className="num-col">
                          <Money kobo={f.assessedKobo} />
                        </td>
                        <td>
                          <Badge tone={f.status === 'filed' ? 'success' : 'warning'}>
                            {plainLabel(f.status)}
                          </Badge>
                          {f.filingReference && (
                            <div className="muted small">Ref: {f.filingReference}</div>
                          )}
                        </td>
                        <td>
                          {canApprove &&
                            !f.accrualEntryId &&
                            (f.taxType === 'cit' || f.taxType === 'development_levy') &&
                            BigInt(f.assessedKobo) > 0n && (
                              <Button
                                small
                                variant="secondary"
                                loading={submit.pending}
                                onClick={() =>
                                  void submit.run(async () => {
                                    const r = await api<MaybeRequested>(
                                      `/accounting/tax-compliance/filings/${f.id}/accrue`,
                                      {
                                        method: 'POST',
                                        body: { date: today() },
                                      },
                                    );
                                    await qc.invalidateQueries();
                                    toast(
                                      savedMessage(r, `${f.number} accrued to ledger`),
                                      'success',
                                    );
                                  })
                                }
                              >
                                Accrue
                              </Button>
                            )}
                          {canApprove && !['filed', 'paid', 'cancelled'].includes(f.status) && (
                            <Button
                              small
                              variant="ghost"
                              onClick={() =>
                                setAction({
                                  title: `Mark ${f.number} as filed`,
                                  intro: `${f.taxLabel}, ${f.periodLabel}. Do this after you have sent the return yourself.`,
                                  path: `/accounting/tax-compliance/filings/${f.id}/file`,
                                  submit: 'Mark as filed',
                                  done: `${f.number} marked as filed`,
                                  fields: [
                                    {
                                      name: 'filingReference',
                                      label: 'Reference from the tax authority',
                                      min: 2,
                                    },
                                    { name: 'filedDate', label: 'Date filed', kind: 'date' },
                                  ],
                                })
                              }
                            >
                              Mark as filed
                            </Button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>

          <Card title="Deferred tax">
            <div className="row small" style={{ gap: '1.5rem', marginBottom: '0.75rem' }}>
              <span>
                To recover in later years:{' '}
                <strong>
                  <Money kobo={q.data.deferredTax.totalAssetKobo} />
                </strong>
              </span>
              <span>
                To pay in later years:{' '}
                <strong>
                  <Money kobo={q.data.deferredTax.totalLiabilityKobo} />
                </strong>
              </span>
            </div>
            {q.data.deferredTax.items.length === 0 ? (
              <p className="muted small">No deferred tax recorded yet.</p>
            ) : (
              <div className="table-wrap" tabIndex={0} role="region" aria-label="Deferred tax">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Date</th>
                      <th>Item</th>
                      <th>Category</th>
                      <th>Type</th>
                      <th className="num-col">Deferred tax</th>
                      <th>Status</th>
                      <th>
                        <span className="visually-hidden">Action</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {q.data.deferredTax.items.map((d) => (
                      <tr key={d.id}>
                        <td>{d.asOfDate}</td>
                        <td>{d.title}</td>
                        <td className="small">{d.categoryLabel}</td>
                        <td>
                          <Badge tone={d.kind === 'asset' ? 'info' : 'warning'}>
                            {d.kind === 'asset' ? 'To recover' : 'To pay'} (
                            {(d.rateBp / 100).toFixed(1)}%)
                          </Badge>
                        </td>
                        <td className="num-col">
                          <Money kobo={d.amountKobo} />
                        </td>
                        <td>
                          <Badge tone={d.status === 'posted' ? 'success' : 'neutral'}>
                            {plainLabel(d.status)}
                          </Badge>
                        </td>
                        <td>
                          {d.status === 'posted' && canJournalApprove && (
                            <Button
                              small
                              variant="ghost"
                              onClick={() =>
                                setAction(
                                  reverseAction(
                                    `Reverse ${d.title}`,
                                    `/accounting/tax-compliance/deferred-tax/${d.id}/reverse`,
                                    'An opposite entry is posted and the position before it stands again.',
                                    'Deferred tax reversed',
                                  ),
                                )
                              }
                            >
                              Reverse
                            </Button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>

          <Card title="E-invoices for NRS">
            <p className="muted small">
              {q.data.eInvoicing.canSend
                ? 'Prepared in the layout NRS asks for, then sent through our access point provider. Once NRS accepts one, its reference number and QR code are printed on the invoice.'
                : 'Prepared in the layout NRS asks for and kept here. They cannot be sent from here yet: no access point provider is connected.'}
            </p>
            {can('accounting:invoice:approve') && (
              <div className="actions">
                <Button small onClick={() => setPreparing(true)}>
                  Prepare an e-invoice
                </Button>
                <Button
                  small
                  variant="secondary"
                  onClick={() => {
                    const e = q.data!.eInvoicing.setup;
                    setAction({
                      title: 'NRS e-invoice details',
                      intro:
                        'NRS gives you the business ID and service ID when you enrol for e-invoicing on its portal.',
                      path: '/accounting/tax-compliance/e-invoices/setup',
                      method: 'PUT',
                      submit: 'Save details',
                      done: 'NRS details saved',
                      fields: [
                        { name: 'businessId', label: 'Business ID', value: e?.businessId, min: 36 },
                        { name: 'serviceId', label: 'Service ID', value: e?.serviceId, min: 4 },
                        { name: 'city', label: 'Town or city', value: e?.city, min: 2 },
                        {
                          name: 'productCode',
                          label: 'Usual product code',
                          value: e?.productCode,
                          min: 4,
                          hint: 'For lines whose item has no NRS code. An HS code for goods, such as 2523.10, or a four-digit ISIC code for a service, such as 6201',
                        },
                      ],
                    });
                  }}
                >
                  NRS details
                </Button>
              </div>
            )}
            {q.data.fiscalInvoices.length === 0 ? (
              <p className="muted small">
                No e-invoices prepared yet. Issued invoices, debit notes and credit notes can be
                prepared.
              </p>
            ) : (
              <div className="table-wrap" tabIndex={0} role="region" aria-label="Fiscal invoices">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Document</th>
                      <th>Invoice reference number</th>
                      <th>Access point</th>
                      <th>Attempts</th>
                      <th>Status</th>
                      <th>
                        <span className="visually-hidden">Action</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {q.data.fiscalInvoices.map((e) => (
                      <tr key={e.id}>
                        <td>
                          <strong>{e.sourceNumber}</strong>
                          <div className="muted small">
                            {e.sourceType === 'credit_note'
                              ? 'Credit note'
                              : e.sourceType === 'debit_note'
                                ? 'Debit note'
                                : 'Invoice'}
                          </div>
                        </td>
                        <td className="small">{e.irn}</td>
                        <td className="small">{e.accessPoint}</td>
                        <td>{e.attemptCount}</td>
                        <td>
                          <Badge
                            tone={
                              e.status === 'accepted'
                                ? 'success'
                                : e.status === 'rejected'
                                  ? 'danger'
                                  : 'warning'
                            }
                          >
                            {e.waiting ? 'Waiting to be sent' : plainLabel(e.status)}
                          </Badge>
                          {e.lastError && <div className="muted small">{e.lastError}</div>}
                          {e.authorityReference && (
                            <div className="muted small">Ref: {e.authorityReference}</div>
                          )}
                          {e.rejectionReason && (
                            <div className="muted small">{e.rejectionReason}</div>
                          )}
                        </td>
                        <td>
                          {q.data!.eInvoicing.canSend &&
                            e.status === 'pending' &&
                            !e.waiting &&
                            can('accounting:invoice:approve') && (
                              <Button
                                small
                                loading={submit.pending}
                                onClick={() =>
                                  void submit.run(async () => {
                                    const r = await api<{ status: string; reason: string | null }>(
                                      `/accounting/tax-compliance/e-invoices/${e.id}/send`,
                                      { method: 'POST' },
                                    );
                                    await qc.invalidateQueries();
                                    if (r.status === 'accepted')
                                      toast('NRS accepted it', 'success');
                                    else if (r.status === 'rejected')
                                      toast(`NRS refused it: ${r.reason}`, 'danger');
                                    else toast('Not sent yet. It is tried again by itself');
                                  })
                                }
                              >
                                Send to NRS
                              </Button>
                            )}
                          {e.status !== 'accepted' && can('accounting:invoice:approve') && (
                            <Button
                              small
                              variant="ghost"
                              onClick={() =>
                                setAction({
                                  title: `Answer for ${e.sourceNumber}`,
                                  intro:
                                    'If you sent this e-invoice to NRS another way, keep their answer here.',
                                  path: `/accounting/tax-compliance/e-invoices/${e.id}/response`,
                                  submit: 'Save answer',
                                  done: 'Answer saved',
                                  fields: [
                                    {
                                      name: 'status',
                                      label: 'Answer',
                                      kind: 'select',
                                      value: 'accepted',
                                      options: [
                                        { value: 'accepted', label: 'Accepted' },
                                        { value: 'rejected', label: 'Rejected' },
                                      ],
                                    },
                                    {
                                      name: 'authorityReference',
                                      label: 'Reference from NRS',
                                      min: 2,
                                      when: (v) => v.status === 'accepted',
                                    },
                                    {
                                      name: 'rejectionReason',
                                      label: 'Reason given',
                                      min: 3,
                                      when: (v) => v.status === 'rejected',
                                    },
                                  ],
                                })
                              }
                            >
                              Record answer
                            </Button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        </div>
      )}

      {showNewFiling && (
        <Modal open title="New tax return" onClose={() => setShowNewFiling(false)}>
          <form
            className="stack"
            onSubmit={(e) => {
              e.preventDefault();
              void submit.run(async () => {
                await api('/accounting/tax-compliance/filings', {
                  method: 'POST',
                  body: {
                    taxType,
                    periodLabel: periodLabel.trim(),
                    periodStart,
                    periodEnd,
                    dueDate,
                    accountingProfitKobo: accProfit
                      ? String(Math.round(Number(accProfit) * 100))
                      : undefined,
                    taxAdjustmentsKobo: String(Math.round((Number(taxAdj) || 0) * 100)),
                    rateBp: ratePercent ? Math.round(Number(ratePercent) * 100) : undefined,
                  },
                });
                await qc.invalidateQueries();
                setShowNewFiling(false);
                toast('Tax return saved', 'success');
              });
            }}
          >
            {submit.message && <Alert tone="danger">{submit.message}</Alert>}
            <label className="field" htmlFor="tf-type">
              <span>Tax type</span>
              <select
                id="tf-type"
                className="input"
                value={taxType}
                onChange={(e) => setTaxType(e.target.value as TaxFilingType)}
              >
                {TAX_FILING_TYPE_KEYS.map((k) => (
                  <option key={k} value={k}>
                    {TAX_FILING_TYPES[k]}
                  </option>
                ))}
              </select>
            </label>
            <label className="field" htmlFor="tf-period">
              <span>Period label</span>
              <input
                id="tf-period"
                className="input"
                required
                value={periodLabel}
                onChange={(e) => setPeriodLabel(e.target.value)}
              />
            </label>
            <div className="row" style={{ gap: '0.75rem' }}>
              <label className="field" htmlFor="tf-ps">
                <span>Period start</span>
                <input
                  id="tf-ps"
                  className="input"
                  type="date"
                  required
                  value={periodStart}
                  onChange={(e) => setPeriodStart(e.target.value)}
                />
              </label>
              <label className="field" htmlFor="tf-pe">
                <span>Period end</span>
                <input
                  id="tf-pe"
                  className="input"
                  type="date"
                  required
                  value={periodEnd}
                  onChange={(e) => setPeriodEnd(e.target.value)}
                />
              </label>
            </div>
            <label className="field" htmlFor="tf-due">
              <span>Filing due date</span>
              <input
                id="tf-due"
                className="input"
                type="date"
                required
                value={dueDate}
                onChange={(e) => setDueDate(e.target.value)}
              />
            </label>
            <div className="row" style={{ gap: '0.75rem' }}>
              <label className="field" htmlFor="tf-profit">
                <span>Accounting profit (₦)</span>
                <input
                  id="tf-profit"
                  className="input"
                  type="number"
                  step="0.01"
                  value={accProfit}
                  onChange={(e) => setAccProfit(e.target.value)}
                />
              </label>
              <label className="field" htmlFor="tf-adj">
                <span>Tax adjustments (₦)</span>
                <input
                  id="tf-adj"
                  className="input"
                  type="number"
                  step="0.01"
                  value={taxAdj}
                  onChange={(e) => setTaxAdj(e.target.value)}
                />
              </label>
            </div>
            <label className="field" htmlFor="tf-rate">
              <span>Tax rate (%)</span>
              <input
                id="tf-rate"
                className="input"
                type="number"
                min="0"
                max="100"
                step="0.01"
                value={ratePercent}
                onChange={(e) => setRatePercent(e.target.value)}
              />
            </label>
            <div className="actions">
              <Button type="button" variant="secondary" onClick={() => setShowNewFiling(false)}>
                Cancel
              </Button>
              <Button type="submit" variant="primary" loading={submit.pending}>
                Save return
              </Button>
            </div>
          </form>
        </Modal>
      )}

      {showNewDt && (
        <Modal open title="New deferred tax item" onClose={() => setShowNewDt(false)}>
          <form
            className="stack"
            onSubmit={(e) => {
              e.preventDefault();
              void submit.run(async () => {
                const r = await api<MaybeRequested>('/accounting/tax-compliance/deferred-tax', {
                  method: 'POST',
                  body: {
                    asOfDate: today(),
                    title: dtTitle.trim(),
                    category: dtCat,
                    basisType: dtBasis,
                    carryingAmountKobo: String(Math.round((Number(dtCarrying) || 0) * 100)),
                    taxBaseKobo: String(Math.round((Number(dtTaxBase) || 0) * 100)),
                    rateBp: Math.round((Number(dtRate) || 30) * 100),
                    postToLedger: true,
                  },
                });
                await qc.invalidateQueries();
                setShowNewDt(false);
                setDtTitle('');
                toast(savedMessage(r, 'Deferred tax posted'), 'success');
              });
            }}
          >
            {submit.message && <Alert tone="danger">{submit.message}</Alert>}
            <label className="field" htmlFor="dt-title">
              <span>Description</span>
              <input
                id="dt-title"
                className="input"
                required
                value={dtTitle}
                onChange={(e) => setDtTitle(e.target.value)}
                placeholder="e.g. Accelerated capital allowance on machinery"
              />
            </label>
            <div className="row" style={{ gap: '0.75rem' }}>
              <label className="field" htmlFor="dt-cat">
                <span>Category</span>
                <select
                  id="dt-cat"
                  className="input"
                  value={dtCat}
                  onChange={(e) => setDtCat(e.target.value as DeferredTaxCategory)}
                >
                  {DEFERRED_TAX_CATEGORY_KEYS.map((k) => (
                    <option key={k} value={k}>
                      {DEFERRED_TAX_CATEGORIES[k]}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field" htmlFor="dt-basis">
                <span>Balance sheet item</span>
                <select
                  id="dt-basis"
                  className="input"
                  value={dtBasis}
                  onChange={(e) => setDtBasis(e.target.value as 'asset' | 'liability')}
                >
                  <option value="asset">Asset</option>
                  <option value="liability">Liability</option>
                </select>
              </label>
            </div>
            <div className="row" style={{ gap: '0.75rem' }}>
              <label className="field" htmlFor="dt-car">
                <span>Value in the books (₦)</span>
                <input
                  id="dt-car"
                  className="input"
                  type="number"
                  required
                  step="0.01"
                  value={dtCarrying}
                  onChange={(e) => setDtCarrying(e.target.value)}
                />
              </label>
              <label className="field" htmlFor="dt-tb">
                <span>Value for tax (₦)</span>
                <input
                  id="dt-tb"
                  className="input"
                  type="number"
                  required
                  step="0.01"
                  value={dtTaxBase}
                  onChange={(e) => setDtTaxBase(e.target.value)}
                />
              </label>
            </div>
            <label className="field" htmlFor="dt-rate">
              <span>Tax rate (%)</span>
              <input
                id="dt-rate"
                className="input"
                type="number"
                required
                min="0.01"
                max="100"
                step="0.01"
                value={dtRate}
                onChange={(e) => setDtRate(e.target.value)}
              />
            </label>
            <div className="actions">
              <Button type="button" variant="secondary" onClick={() => setShowNewDt(false)}>
                Cancel
              </Button>
              <Button type="submit" variant="primary" loading={submit.pending}>
                Post deferred tax
              </Button>
            </div>
          </form>
        </Modal>
      )}
      {action && <ActionForm key={action.path} action={action} onClose={() => setAction(null)} />}
      {preparing && <EInvoiceModal onClose={() => setPreparing(false)} />}
    </>
  );
}
