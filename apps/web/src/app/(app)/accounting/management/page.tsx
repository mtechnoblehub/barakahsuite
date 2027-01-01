'use client';
import {
  Alert,
  Badge,
  Button,
  Card,
  Modal,
  Money,
  PageHead,
  Skeleton,
  TextField,
  useToast,
  plainLabel,
} from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useState } from 'react';
import { PostingRequests, savedMessage, type MaybeRequested } from '@/components/posting-requests';
import { ActionForm, type FormAction } from '@/components/action-form';
import { AllocationProfileModal } from '@/components/allocation-profile-modal';
import { LeasePlan } from '@/components/lease-plan';
import { api } from '@/lib/api';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';
import { useSubmit } from '@/lib/use-submit';
import { lagosToday } from '@/lib/invoice-form';

interface ManagementOverview {
  analytics: {
    label: string;
    from: string;
    to: string;
    cashKobo: string;
    receivablesKobo: string;
    inventoryKobo: string;
    payablesKobo: string;
    netWorkingCapitalKobo: string;
    projectedCashKobo: string;
    /** money due in and out by 30, 60 and 90 days, and the cash that leaves */
    expectedCash: Array<{ days: number; inKobo: string; outKobo: string; cashKobo: string }>;
    netRevenueKobo: string;
    variableCostsKobo: string;
    fixedCostsKobo: string;
    breakEven: {
      valid: boolean;
      contributionMarginRatioBp: number | null;
      breakEvenRevenueKobo: string | null;
      reason?: string;
    };
  };
  allocationProfiles: Array<{
    id: string;
    name: string;
    driverLabel: string;
    sourceAccountCode: string;
    sourceAccountName: string;
    targets: Array<{ departmentId: string; label: string; weightBp: number }>;
    isActive: boolean;
  }>;
  allocationRuns: Array<{
    id: string;
    number: string;
    profileName: string;
    date: string;
    amountKobo: string;
    reversed: boolean;
  }>;
  leases: Array<{
    id: string;
    number: string;
    title: string;
    lessorName: string;
    commencementDate: string;
    termMonths: number;
    rouCarryingKobo: string;
    carryingLiabilityKobo: string;
    status: string;
    initialEntryId: string | null;
  }>;
  cwipProjects: Array<{
    id: string;
    number: string;
    title: string;
    targetAccountCode: string;
    targetAccountName: string;
    accumulatedKobo: string;
    status: string;
    commissionedDate: string | null;
    assetId: string | null;
  }>;
  revaluations: Array<{
    id: string;
    number: string;
    kind: 'revaluation_up' | 'impairment';
    assetAccountCode: string;
    assetAccountName: string;
    date: string;
    amountKobo: string;
    valuer: string;
    assetId: string | null;
    assetCode: string | null;
    assetName: string | null;
    entryId: string;
    reversed: boolean;
  }>;
}

const today = () => lagosToday();

const newLease: FormAction = {
  title: 'New lease',
  intro:
    'A long lease goes in the books as something you may use and something you owe. Give a yearly rate and its value today is worked out from the payments, or type the value yourself.',
  path: '/accounting/management/leases',
  submit: 'Add lease',
  done: 'Lease added to the books',
  fields: [
    { name: 'title', label: 'Leased asset description', min: 2 },
    { name: 'lessorName', label: 'Lessor', min: 2, hint: 'Who you lease it from.' },
    { name: 'commencementDate', label: 'Start date', kind: 'date' },
    { name: 'termMonths', label: 'Length (months)', kind: 'number', value: '24' },
    { name: 'monthlyPaymentKobo', label: 'Monthly payment (₦)', kind: 'money' },
    {
      name: 'paidIn',
      label: 'When each month is paid',
      kind: 'select',
      value: 'arrears',
      options: [
        { value: 'arrears', label: 'At the end of the month' },
        { value: 'advance', label: 'At the start of the month' },
      ],
    },
    {
      name: 'annualRateBp',
      label: 'Yearly rate (%)',
      kind: 'percent',
      optional: true,
      hint: 'Ask your accountant which rate to use. Leave blank if you type the value.',
    },
    {
      name: 'initialValueKobo',
      label: 'Value of the lease today (₦)',
      kind: 'money',
      optional: true,
      hint: 'Leave blank to work it out from the rate.',
    },
  ],
};

export default function ManagementAccountingPage() {
  const { can } = useSession();
  const toast = useToast();
  const qc = useQueryClient();
  const submit = useSubmit();

  const allowed = can('reports:report:read');
  const canApprove = can('accounting:journal:approve');
  const canPay = can('accounting:payment:create');
  const canCreate = can('accounting:journal:create');
  const cats = useApi<{ categories: Array<{ id: string; name: string }> }>(
    '/assets/categories',
    undefined,
    { enabled: canApprove && can('assets:asset:read') },
  );

  const [from, setFrom] = useState(() => `${lagosToday().slice(0, 4)}-01-01`);
  const [to, setTo] = useState(today);
  const q = useApi<ManagementOverview>(
    '/accounting/management',
    { ...(from && { from }), ...(to && { to }) },
    { enabled: allowed },
  );
  const assets = useApi<{
    assets: Array<{ id: string; code: string; name: string; status: string }>;
  }>('/assets', { limit: 200 }, { enabled: canApprove && can('assets:asset:read') });

  const [action, setAction] = useState<FormAction | null>(null);
  const [showProfile, setShowProfile] = useState(false);
  const [viewing, setViewing] = useState<string | null>(null);

  if (!allowed) {
    return <Alert tone="warning">You do not have permission to view management accounting.</Alert>;
  }

  return (
    <>
      <PageHead
        title="Cost, leases & management accounting"
        sub="Working capital, break-even and expected cash, with leases, capital projects, changes in asset value and costs shared between departments."
        actions={
          canApprove ? (
            <Button variant="primary" onClick={() => setAction(newLease)}>
              New lease
            </Button>
          ) : undefined
        }
      />
      {can('accounting:journal:read') && (
        <PostingRequests kinds={['lease', 'lease_change', 'lease_end', 'revaluation']} />
      )}

      <div className="toolbar">
        <TextField
          label="From"
          type="date"
          value={from}
          onChange={(e) => setFrom(e.target.value)}
        />
        <TextField label="To" type="date" value={to} onChange={(e) => setTo(e.target.value)} />
      </div>
      {q.isPending ? (
        <Skeleton lines={5} />
      ) : q.isError ? (
        <Alert tone="danger">{q.error.message}</Alert>
      ) : (
        <div className="stack">
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))',
              gap: '0.75rem',
            }}
          >
            <Card title="Net working capital">
              <strong>
                <Money kobo={q.data.analytics.netWorkingCapitalKobo} />
              </strong>
              <p className="muted small">
                Cash, stock and what customers owe you, less what you owe suppliers, on{' '}
                {q.data.analytics.to}
              </p>
            </Card>
            <Card title="Expected cash">
              <strong>
                <Money kobo={q.data.analytics.projectedCashKobo} />
              </strong>
              <p className="muted small">In 90 days, if everyone pays when it is due</p>
            </Card>
            <Card title="Break-even revenue">
              {q.data.analytics.breakEven.valid &&
              q.data.analytics.breakEven.breakEvenRevenueKobo ? (
                <>
                  <strong>
                    <Money kobo={q.data.analytics.breakEven.breakEvenRevenueKobo} />
                  </strong>
                  <p className="muted small">
                    Kept from each sale after variable costs:{' '}
                    {((q.data.analytics.breakEven.contributionMarginRatioBp ?? 0) / 100).toFixed(1)}
                    %. Worked out from {q.data.analytics.from} to {q.data.analytics.to}.
                  </p>
                </>
              ) : (
                <p className="muted small">
                  {q.data.analytics.breakEven.reason ?? 'Not enough data yet'}
                </p>
              )}
            </Card>
          </div>

          <Card title="Expected cash, step by step">
            <p className="muted small">
              What is already owed to you and by you, by the date it is due. Anything overdue is
              counted in the first 30 days. New sales and costs are not guessed.
            </p>
            <div className="table-wrap" tabIndex={0} role="region" aria-label="Expected cash">
              <table className="table">
                <thead>
                  <tr>
                    <th>By</th>
                    <th className="num-col">Money in</th>
                    <th className="num-col">Money out</th>
                    <th className="num-col">Cash left</th>
                  </tr>
                </thead>
                <tbody>
                  {q.data.analytics.expectedCash.map((x) => (
                    <tr key={x.days}>
                      <td>{x.days} days</td>
                      <td className="num-col">
                        <Money kobo={x.inKobo} />
                      </td>
                      <td className="num-col">
                        <Money kobo={x.outKobo} />
                      </td>
                      <td className="num-col">
                        <Money kobo={x.cashKobo} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>

          <Card title="Leases">
            {q.data.leases.length === 0 ? (
              <p className="muted small">No leases yet.</p>
            ) : (
              <div className="table-wrap" tabIndex={0} role="region" aria-label="Leases">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Lease</th>
                      <th>Lessor</th>
                      <th>Term</th>
                      <th className="num-col">Value left to use</th>
                      <th className="num-col">Still owed</th>
                      <th>Status</th>
                      <th>
                        <span className="visually-hidden">Action</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {q.data.leases.map((l) => (
                      <tr key={l.id}>
                        <td>
                          <strong>{l.number}</strong>
                          <div className="small">{l.title}</div>
                        </td>
                        <td>{l.lessorName}</td>
                        <td className="small">
                          {l.termMonths} mos from {l.commencementDate}
                        </td>
                        <td className="num-col">
                          <Money kobo={l.rouCarryingKobo} />
                        </td>
                        <td className="num-col">
                          <Money kobo={l.carryingLiabilityKobo} />
                        </td>
                        <td>
                          <Badge
                            tone={
                              l.status === 'active'
                                ? 'info'
                                : l.status === 'reversed'
                                  ? 'neutral'
                                  : 'success'
                            }
                          >
                            {plainLabel(l.status)}
                          </Badge>
                        </td>
                        <td>
                          <div className="actions">
                            <Button
                              allowReadOnly
                              small
                              variant="secondary"
                              aria-label={`Payments of ${l.number}`}
                              onClick={() => setViewing(l.id)}
                            >
                              Payments
                            </Button>
                            {l.initialEntryId && can('accounting:journal:read') && (
                              <Link
                                className="link"
                                href={`/accounting/journal-entries/${l.initialEntryId}`}
                              >
                                See the entry
                              </Link>
                            )}
                            {canPay &&
                              l.status !== 'reversed' &&
                              BigInt(l.carryingLiabilityKobo) > 0n && (
                                <Button
                                  small
                                  variant="secondary"
                                  onClick={() =>
                                    setAction({
                                      title: `Pay ${l.number}`,
                                      intro: l.title,
                                      path: `/accounting/management/leases/${l.id}/payments`,
                                      submit: 'Record payment',
                                      done: 'Lease payment recorded',
                                      fields: [
                                        { name: 'date', label: 'Date', kind: 'date' },
                                        {
                                          name: 'principalKobo',
                                          label: 'Part that reduces the lease owed (₦)',
                                          kind: 'money',
                                        },
                                        {
                                          name: 'costKobo',
                                          label: 'Lease cost (₦)',
                                          kind: 'money',
                                          optional: true,
                                          hint: 'The part of this payment that is an expense',
                                        },
                                        { name: 'bankAccountId', label: 'Paid from', kind: 'bank' },
                                        { name: 'notes', label: 'Notes', optional: true },
                                      ],
                                    })
                                  }
                                >
                                  Pay
                                </Button>
                              )}
                            {canApprove &&
                              l.status !== 'reversed' &&
                              l.status !== 'terminated' &&
                              BigInt(l.rouCarryingKobo) > 0n && (
                                <Button
                                  small
                                  variant="secondary"
                                  onClick={() =>
                                    setAction({
                                      title: `Depreciate ${l.number}`,
                                      intro: `${l.title}, over ${l.termMonths} months`,
                                      path: `/accounting/management/leases/${l.id}/depreciation`,
                                      submit: 'Post depreciation',
                                      done: 'Depreciation posted',
                                      fields: [
                                        { name: 'date', label: 'Date', kind: 'date' },
                                        { name: 'amountKobo', label: 'Amount (₦)', kind: 'money' },
                                        { name: 'notes', label: 'Notes', optional: true },
                                      ],
                                    })
                                  }
                                >
                                  Depreciate
                                </Button>
                              )}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>

          <Card title="Capital projects">
            {canCreate && (
              <div className="actions">
                <Button
                  small
                  onClick={() =>
                    setAction({
                      title: 'New capital project',
                      intro:
                        'Costs are gathered here while the asset is being built, then moved to the asset register.',
                      path: '/accounting/management/cwip',
                      submit: 'Start project',
                      done: 'Project started',
                      fields: [
                        { name: 'title', label: 'What is being built', min: 2 },
                        {
                          name: 'targetAccountId',
                          label: 'Fixed asset account it will belong to',
                          kind: 'account',
                          types: ['asset'],
                        },
                        { name: 'budgetKobo', label: 'Budget (₦)', kind: 'money', optional: true },
                        { name: 'notes', label: 'Notes', optional: true },
                      ],
                    })
                  }
                >
                  New project
                </Button>
              </div>
            )}
            {q.data.cwipProjects.length === 0 ? (
              <p className="muted small">No capital projects yet.</p>
            ) : (
              <div className="table-wrap" tabIndex={0} role="region" aria-label="Capital projects">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Project</th>
                      <th>Asset account</th>
                      <th className="num-col">Spent so far</th>
                      <th>Status</th>
                      <th>
                        <span className="visually-hidden">Action</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {q.data.cwipProjects.map((c) => (
                      <tr key={c.id}>
                        <td>
                          <strong>{c.number}</strong> · {c.title}
                        </td>
                        <td className="small">
                          {c.targetAccountCode} {c.targetAccountName}
                        </td>
                        <td className="num-col">
                          <Money kobo={c.accumulatedKobo} />
                        </td>
                        <td>
                          <Badge tone={c.status === 'commissioned' ? 'success' : 'warning'}>
                            {plainLabel(c.status)}
                          </Badge>
                        </td>
                        <td>
                          <div className="actions">
                            {c.assetId && can('assets:asset:read') && (
                              <Link className="link" href={`/assets/${c.assetId}`}>
                                See the asset
                              </Link>
                            )}
                            {c.status === 'in_progress' && canPay && (
                              <Button
                                small
                                variant="secondary"
                                onClick={() =>
                                  setAction({
                                    title: `Add a cost to ${c.number}`,
                                    intro: c.title,
                                    path: `/accounting/management/cwip/${c.id}/spend`,
                                    submit: 'Record cost',
                                    done: 'Cost added to the project',
                                    fields: [
                                      { name: 'date', label: 'Date', kind: 'date' },
                                      { name: 'amountKobo', label: 'Amount (₦)', kind: 'money' },
                                      { name: 'description', label: 'What it was for', min: 3 },
                                      { name: 'bankAccountId', label: 'Paid from', kind: 'bank' },
                                    ],
                                  })
                                }
                              >
                                Add cost
                              </Button>
                            )}
                            {c.status === 'in_progress' &&
                              canApprove &&
                              BigInt(c.accumulatedKobo) > 0n && (
                                <Button
                                  small
                                  onClick={() =>
                                    setAction({
                                      title: `Finish ${c.number}`,
                                      intro: `${c.title} becomes a fixed asset in the register at what it cost, and depreciation starts.`,
                                      path: `/accounting/management/cwip/${c.id}/commission`,
                                      submit: 'Finish and add to assets',
                                      done: 'Added to the asset register',
                                      fields: [
                                        {
                                          name: 'date',
                                          label: 'Date it was ready for use',
                                          kind: 'date',
                                        },
                                        {
                                          name: 'categoryId',
                                          label: 'Asset category',
                                          kind: 'select',
                                          optional: true,
                                          options: (cats.data?.categories ?? []).map((x) => ({
                                            value: x.id,
                                            label: x.name,
                                          })),
                                          hint: 'Left out, the category that uses this account is taken',
                                        },
                                        {
                                          name: 'assetCode',
                                          label: 'Asset code',
                                          optional: true,
                                          min: 2,
                                        },
                                        {
                                          name: 'usefulLifeMonths',
                                          label: 'Useful life in months',
                                          kind: 'number',
                                          optional: true,
                                        },
                                        {
                                          name: 'residualValueKobo',
                                          label: 'Value at the end of its life (₦)',
                                          kind: 'money',
                                          optional: true,
                                        },
                                        { name: 'notes', label: 'Notes', optional: true },
                                      ],
                                    })
                                  }
                                >
                                  Finish
                                </Button>
                              )}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>

          <Card title="Shared costs between departments">
            {canApprove && (
              <div className="actions">
                <Button small onClick={() => setShowProfile(true)}>
                  New way to share a cost
                </Button>
              </div>
            )}
            {q.data.allocationProfiles.length === 0 ? (
              <p className="muted small">
                Nothing set up yet. Share one cost, such as rent, between departments by fixed
                shares.
              </p>
            ) : (
              <ul className="list">
                {q.data.allocationProfiles.map((p) => (
                  <li key={p.id}>
                    <span>
                      <strong>{p.name}</strong>
                      <span className="muted small" style={{ display: 'block' }}>
                        {p.sourceAccountCode} {p.sourceAccountName}:{' '}
                        {p.targets.map((t) => `${t.label} ${t.weightBp / 100}%`).join(', ')}
                      </span>
                    </span>
                    {canApprove && p.isActive && (
                      <Button
                        small
                        variant="secondary"
                        onClick={() =>
                          setAction({
                            title: `Share a cost: ${p.name}`,
                            intro: p.targets
                              .map((t) => `${t.label} ${t.weightBp / 100}%`)
                              .join(', '),
                            path: `/accounting/management/allocations/profiles/${p.id}/run`,
                            submit: 'Share the cost',
                            done: 'Cost shared between the departments',
                            fields: [
                              { name: 'date', label: 'Date', kind: 'date' },
                              { name: 'amountKobo', label: 'Amount to share (₦)', kind: 'money' },
                              { name: 'notes', label: 'Notes', optional: true },
                            ],
                          })
                        }
                      >
                        Share an amount
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            )}
            {q.data.allocationRuns.length > 0 && (
              <div
                className="table-wrap"
                tabIndex={0}
                role="region"
                aria-label="Costs shared so far"
              >
                <table className="table">
                  <thead>
                    <tr>
                      <th>Number</th>
                      <th>Date</th>
                      <th>Shared by</th>
                      <th className="num-col">Amount</th>
                    </tr>
                  </thead>
                  <tbody>
                    {q.data.allocationRuns.map((r) => (
                      <tr key={r.id}>
                        <td>
                          {r.number} {r.reversed && <Badge tone="neutral">Reversed</Badge>}
                        </td>
                        <td>{r.date}</td>
                        <td>{r.profileName}</td>
                        <td className="num-col">
                          <Money kobo={r.amountKobo} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>

          <Card title="Changes in asset value">
            {canApprove && (
              <div className="actions">
                <Button
                  small
                  onClick={() =>
                    setAction({
                      title: 'Revalue or impair an asset',
                      intro:
                        'This changes the value of the asset in the register and the books. Depreciation from then on uses the new value.',
                      path: '/accounting/management/revaluations',
                      body: ({ about: _, ...sent }) => sent,
                      submit: 'Record',
                      done: 'New value recorded',
                      fields: [
                        {
                          name: 'kind',
                          label: 'What happened',
                          kind: 'select',
                          value: 'revaluation_up',
                          options: [
                            { value: 'revaluation_up', label: 'It is worth more' },
                            { value: 'impairment', label: 'It is worth less (impairment)' },
                          ],
                        },
                        {
                          name: 'about',
                          label: 'What to change',
                          kind: 'select',
                          value: 'asset',
                          options: [
                            { value: 'asset', label: 'One asset in the register' },
                            {
                              value: 'account',
                              label: 'An account with no assets in the register',
                            },
                          ],
                        },
                        {
                          name: 'assetId',
                          label: 'Asset',
                          kind: 'select',
                          options: (assets.data?.assets ?? [])
                            .filter((x) => ['active', 'under_maintenance'].includes(x.status))
                            .map((x) => ({ value: x.id, label: `${x.code} ${x.name}` })),
                          when: (v) => v.about === 'asset',
                        },
                        {
                          name: 'assetAccountId',
                          label: 'Asset account',
                          kind: 'account',
                          types: ['asset'],
                          when: (v) => v.about === 'account',
                        },
                        {
                          name: 'monthsLeft',
                          label: 'Months of use left',
                          kind: 'number',
                          optional: true,
                          hint: 'Leave empty to keep the life it has now',
                          when: (v) => v.about === 'asset',
                        },
                        { name: 'date', label: 'Date', kind: 'date' },
                        { name: 'amountKobo', label: 'Change in value (₦)', kind: 'money' },
                        { name: 'valuer', label: 'Valued by', min: 2 },
                        { name: 'basis', label: 'How it was valued', min: 3 },
                      ],
                    })
                  }
                >
                  Revalue an asset
                </Button>
              </div>
            )}
            {q.data.revaluations.length === 0 ? (
              <p className="muted small">No changes in asset value yet.</p>
            ) : (
              <div className="table-wrap" tabIndex={0} role="region" aria-label="Revaluations">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Number</th>
                      <th>Date</th>
                      <th>Asset</th>
                      <th>Type</th>
                      <th>Valuer</th>
                      <th className="num-col">Amount</th>
                    </tr>
                  </thead>
                  <tbody>
                    {q.data.revaluations.map((r) => (
                      <tr key={r.id}>
                        <td>
                          {can('accounting:journal:read') ? (
                            <Link
                              className="link"
                              href={`/accounting/journal-entries/${r.entryId}`}
                            >
                              {r.number}
                            </Link>
                          ) : (
                            <strong>{r.number}</strong>
                          )}{' '}
                          {r.reversed && <Badge tone="neutral">Reversed</Badge>}
                        </td>
                        <td>{r.date}</td>
                        <td className="small">
                          {r.assetId
                            ? `${r.assetCode} ${r.assetName}`
                            : `${r.assetAccountCode} ${r.assetAccountName}`}
                        </td>
                        <td>
                          <Badge tone={r.kind === 'revaluation_up' ? 'success' : 'danger'}>
                            {r.kind === 'revaluation_up' ? 'Worth more' : 'Worth less'}
                          </Badge>
                        </td>
                        <td className="small">{r.valuer}</td>
                        <td className="num-col">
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
      )}

      {viewing && <LeasePlan id={viewing} onAction={setAction} onClose={() => setViewing(null)} />}
      {action && <ActionForm key={action.path} action={action} onClose={() => setAction(null)} />}
      {showProfile && <AllocationProfileModal onClose={() => setShowProfile(false)} />}
    </>
  );
}
