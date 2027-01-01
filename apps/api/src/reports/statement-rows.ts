import { accountClass } from '@barakah/contracts';
import type { AccountType } from './statements.logic.js';

/**
 * The financial statements as rows, one amount per column. The screen, the spreadsheet and the PDF are all drawn from
 * these rows, so an export always shows what the screen showed.
 */
export interface Row {
  kind: 'heading' | 'subheading' | 'line' | 'subtotal' | 'total' | 'muted';
  /** names a figure other code reads, whatever its label */
  key?: string;
  label: string;
  code?: string;
  accountId?: string;
  amounts?: bigint[];
}

/** An account's debits less credits in each column. */
export interface Acc {
  id: string;
  code: string;
  name: string;
  type: AccountType;
  subtype: string;
  term?: 'current' | 'non_current' | null;
  net: bigint[];
}

const zero = (n: number) => Array.from({ length: n }, () => 0n);
const add = (a: bigint[], b: bigint[]) => a.map((x, i) => x + b[i]!);
const sub = (a: bigint[], b: bigint[]) => a.map((x, i) => x - b[i]!);
const neg = (a: bigint[]) => a.map((x) => -x);
const some = (a: bigint[]) => a.some((x) => x !== 0n);
const total = (xs: bigint[][], n: number) => xs.reduce(add, zero(n));
const byCode = <T extends { code: string }>(xs: T[]) =>
  [...xs].sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0));

const line = (a: Acc, amounts: bigint[]): Row => ({
  kind: 'line',
  label: a.name,
  code: a.code,
  accountId: a.id,
  amounts,
});

// ------------------------------------------------------ the framework chosen

/** How a framework sets out its statements. `standard` is the plain layout of a business that follows none. */
export type Layout = 'standard' | 'ifrs' | 'ifrs18' | 'aaoifi';
export const layoutOf = (framework: string | null | undefined): Layout =>
  framework === 'ifrs_18'
    ? 'ifrs18'
    : framework === 'aaoifi'
      ? 'aaoifi'
      : framework === 'simplified_cash'
        ? 'standard'
        : 'ifrs';

/** Accounts the layouts have to tell apart, though their class is the same as others'. */
export interface Special {
  /** income and losses of investments, which IFRS 18 keeps out of operating profit */
  investing: ReadonlySet<string>;
  /** money of investment account holders and its reserves, which AAOIFI shows between debts and equity */
  quasiEquity: ReadonlySet<string>;
}
const NONE: Special = { investing: new Set(), quasiEquity: new Set() };

// --------------------------------------------------------- profit and loss

/** Which part of the profit and loss an account's class belongs to. Anything unknown is ordinary trading. */
const PL_PART: Record<string, string> = {
  contra_revenue: 'deductions',
  other_income: 'other',
  other_expense: 'other',
  finance_cost: 'finance',
  associates: 'associates',
  tax_expense: 'tax',
  zakah_expense: 'zakah',
  cogs: 'cost',
  selling: 'selling',
  technology: 'selling',
  depreciation: 'depreciation',
  charitable: 'otherOperating',
};
const plPart = (a: Acc) => PL_PART[a.subtype] ?? (a.type === 'income' ? 'revenue' : 'admin');

/**
 * `discontinued` is what the parts of the business being given up made in each account. It leaves the lines and comes
 * back as one figure after tax, so the profit at the end stays the same.
 */
export function profitRows(
  all: Acc[],
  n: number,
  o: { layout?: Layout; special?: Special; discontinued?: Acc[] } = {},
) {
  const layout = o.layout ?? 'standard';
  const special = o.special ?? NONE;
  const left = new Map((o.discontinued ?? []).map((a) => [a.id, a.net]));
  const isPl = (a: Acc) => a.type === 'income' || a.type === 'expense';
  const gone = neg(
    total(
      (o.discontinued ?? []).filter(isPl).map((a) => a.net),
      n,
    ),
  );
  const pl = byCode(
    all
      .filter(isPl)
      .map((a) => (left.has(a.id) ? { ...a, net: sub(a.net, left.get(a.id)!) } : a))
      .filter((a) => some(a.net)),
  );
  const part = (name: string) => pl.filter((a) => plPart(a) === name);
  /** as income: a credit adds */
  const earned = (xs: Acc[]) => xs.map((a) => line(a, neg(a.net)));
  const spent = (xs: Acc[]) => xs.map((a) => line(a, a.net));
  const sum = (rows: Row[]) =>
    total(
      rows.map((r) => r.amounts!),
      n,
    );
  const section = (label: string, rows: Row[], key: string, totalLabel: string): Row[] =>
    rows.length
      ? [
          { kind: 'heading', label },
          ...rows,
          { kind: 'subtotal', key, label: totalLabel, amounts: sum(rows) },
        ]
      : [];

  const revenueAccounts = part('revenue');
  const islamic =
    layout === 'aaoifi' ? revenueAccounts.filter((a) => a.subtype === 'islamic_income') : [];
  const revenue = earned(revenueAccounts);
  const deductions = earned(part('deductions'));
  const cost = spent(part('cost'));
  const groups = [
    { label: 'Administration and staff', rows: spent(part('admin')) },
    { label: 'Selling, technology and payments', rows: spent(part('selling')) },
    { label: 'Depreciation, amortisation and impairment', rows: spent(part('depreciation')) },
    { label: 'Other operating costs', rows: spent(part('otherOperating')) },
  ].filter((g) => g.rows.length);
  const otherAccounts = part('other');
  const invested = (a: Acc) =>
    layout !== 'standard' && layout !== 'ifrs' && special.investing.has(a.id);
  const investing = earned(otherAccounts.filter(invested));
  const other = earned(otherAccounts.filter((a) => !invested(a)));
  const associates = earned(part('associates'));
  const finance = earned(part('finance'));
  const taxOnly = spent(part('tax'));
  const zakah = spent(part('zakah'));

  const gross = sum(revenue);
  const netRevenue = add(gross, sum(deductions));
  const costTotal = sum(cost);
  const grossProfit = sub(netRevenue, costTotal);
  const operatingExpenses = sum(groups.flatMap((g) => g.rows));
  const trading = sub(grossProfit, operatingExpenses);
  // IFRS 18 leaves nothing between operating profit and the investing and financing parts
  const operatingProfit = layout === 'ifrs18' ? add(trading, sum(other)) : trading;
  const outside = [...investing, ...associates, ...finance];
  const beforeTax = add(add(trading, sum(other)), sum(outside));
  const taxTotal = add(sum(taxOnly), sum(zakah));
  const continuing = sub(beforeTax, taxTotal);
  const netProfit = add(continuing, gone);
  const depreciation = sum(spent(part('depreciation')));
  const ebitda = add(operatingProfit, depreciation);

  const operating: Row[] = [
    { kind: 'heading', label: 'Revenue' },
    ...(islamic.length
      ? ([
          { kind: 'subheading', label: 'Income from Islamic financing and investment' },
          ...earned(islamic),
          { kind: 'subheading', label: 'Income from trade and services' },
          ...earned(revenueAccounts.filter((a) => a.subtype !== 'islamic_income')),
        ] as Row[])
      : revenue),
    { kind: 'subtotal', key: 'grossRevenue', label: 'Gross revenue', amounts: gross },
    ...(deductions.length
      ? ([
          { kind: 'subheading', label: 'Less: discounts, returns and allowances' },
          ...deductions,
        ] as Row[])
      : []),
    { kind: 'subtotal', key: 'netRevenue', label: 'Net revenue', amounts: netRevenue },
    { kind: 'heading', label: 'Cost of sales' },
    ...cost,
    { kind: 'subtotal', key: 'costOfSales', label: 'Total cost of sales', amounts: costTotal },
    { kind: 'total', key: 'grossProfit', label: 'Gross profit', amounts: grossProfit },
    { kind: 'heading', label: 'Operating expenses' },
    ...groups.flatMap((g): Row[] => [{ kind: 'subheading', label: g.label }, ...g.rows]),
    {
      kind: 'subtotal',
      key: 'operatingExpenses',
      label: 'Total operating expenses',
      amounts: operatingExpenses,
    },
  ];
  const operatingRow: Row = {
    kind: 'total',
    key: 'operatingProfit',
    label: 'Operating profit',
    amounts: operatingProfit,
  };
  const beforeTaxRow = (label: string): Row => ({
    kind: 'total',
    key: 'profitBeforeTax',
    label,
    amounts: beforeTax,
  });
  const otherSection = (rows: Row[]) =>
    section('Other income and expenses', rows, 'other', 'Other income less expenses');
  const investSection = (label: string) =>
    section(label, [...investing, ...associates], 'investing', 'Result from investing');
  const financeSection = section('Financing', finance, 'financing', 'Result from financing');
  const middle: Record<Layout, () => Row[]> = {
    standard: () => [
      operatingRow,
      ...otherSection(byRowCode([...other, ...associates, ...finance])),
      beforeTaxRow('Profit before tax and Zakah'),
    ],
    ifrs: () => [
      operatingRow,
      ...otherSection(other),
      ...section('Finance costs', finance, 'financing', 'Net finance costs'),
      ...section('Associates', associates, 'associates', 'Share of the profit of associates'),
      beforeTaxRow('Profit before tax and Zakah'),
    ],
    ifrs18: () => [
      ...otherSection(other),
      operatingRow,
      ...investSection('Investing'),
      {
        kind: 'total',
        key: 'beforeFinancing',
        label: 'Profit before financing and income tax',
        amounts: sub(beforeTax, sum(finance)),
      },
      ...financeSection,
      beforeTaxRow('Profit before tax and Zakah'),
    ],
    aaoifi: () => [
      operatingRow,
      ...investSection('Income from investments'),
      ...otherSection(other),
      ...section('Return to financiers', finance, 'financing', 'Total return to financiers'),
      beforeTaxRow('Net income before Zakah and tax'),
    ],
  };
  const taxes: Row[] =
    layout === 'aaoifi'
      ? [
          ...section('Zakah', zakah, 'zakah', 'Total Zakah'),
          ...section('Tax', taxOnly, 'tax', 'Total tax'),
        ]
      : taxOnly.length + zakah.length
        ? [{ kind: 'heading', label: 'Tax and Zakah' }, ...byRowCode([...taxOnly, ...zakah])]
        : [];
  const rows: Row[] = [
    ...operating,
    ...middle[layout](),
    ...taxes,
    ...(o.discontinued?.length
      ? ([
          {
            kind: 'total',
            key: 'continuing',
            label: 'Profit from the operations that continue',
            amounts: continuing,
          },
          {
            kind: 'line',
            key: 'discontinued',
            label: 'Result of discontinued operations, after tax',
            amounts: gone,
          },
        ] as Row[])
      : []),
    {
      kind: 'total',
      key: 'netProfit',
      label: layout === 'aaoifi' ? 'Net income' : 'Net profit',
      amounts: netProfit,
    },
  ];
  /** percent of net revenue with one decimal, or null without revenue */
  const margin = (xs: bigint[]) =>
    xs.map((x, i) => {
      const base = netRevenue[i]!;
      if (base <= 0n) return null;
      const tenths = (x * 2000n + (x < 0n ? -base : base)) / (2n * base);
      const abs = tenths < 0n ? -tenths : tenths;
      return `${tenths < 0n ? '-' : ''}${abs / 10n}.${abs % 10n}`;
    });
  const totalCosts = add(costTotal, operatingExpenses);
  const financingCostTotal = sum(
    pl
      .filter((a) => a.type === 'expense' && a.subtype === 'financing_cost')
      .map((a) => line(a, a.net)),
  );
  const socialTotal = sum(
    pl
      .filter((a) => a.type === 'expense' && (a.subtype === 'charitable' || a.subtype === 'zakah'))
      .map((a) => line(a, a.net)),
  );
  const revenueGrowth = netRevenue.map((cur, i) => {
    if (i === 0) return null;
    const prev = netRevenue[i - 1]!;
    if (prev <= 0n) return null;
    const diff = cur - prev;
    const tenths = (diff * 2000n + (diff < 0n ? -prev : prev)) / (2n * prev);
    const abs = tenths < 0n ? -tenths : tenths;
    return `${tenths < 0n ? '-' : ''}${abs / 10n}.${abs % 10n}`;
  });
  return {
    rows,
    netProfit,
    continuing,
    discontinued: gone,
    /** EBITDA back to operating profit, as a measure of management's own has to be explained */
    bridge: { operatingProfit, depreciation, ebitda },
    measures: {
      grossMargin: margin(grossProfit),
      operatingMargin: margin(operatingProfit),
      netMargin: margin(netProfit),
      costsPctOfRevenue: margin(totalCosts),
      financingExpensePct: margin(financingCostTotal),
      socialContributionsPct: margin(socialTotal),
      revenueGrowth,
      ebitda,
    },
  };
}
const byRowCode = (xs: Row[]) =>
  [...xs].sort((a, b) => ((a.code ?? '') < (b.code ?? '') ? -1 : a.code === b.code ? 0 : 1));

// ----------------------------------------------------------- balance sheet

const NON_CURRENT: ReadonlySet<string> = new Set([
  'qard_receivable',
  'fixed_asset',
  'intangible_asset',
  'accum_depreciation',
  'investment',
  'waqf_asset',
  'other_asset',
  'long_term',
  'other_liability',
]);
export const isCurrent = (a: Pick<Acc, 'subtype' | 'term'>) =>
  a.term ? a.term === 'current' : !NON_CURRENT.has(a.subtype);

/**
 * `thisYear` is the profit of the financial year each column falls in, so far. What earlier years made and nobody has
 * closed yet is shown apart. Neither is posted anywhere: closing the year does that once.
 */
export function balanceRows(
  accounts: Acc[],
  thisYear: bigint[],
  n: number,
  branch = false,
  o: { layout?: Layout; special?: Special; nonprofit?: boolean } = {},
) {
  const quasiIds = o.layout === 'aaoifi' ? (o.special ?? NONE).quasiEquity : NONE.quasiEquity;
  const live = byCode(accounts.filter((a) => some(a.net)));
  const pick = (type: AccountType, current?: boolean) =>
    live
      .filter((a) => a.type === type && (current === undefined || isCurrent(a) === current))
      .map((a) => line(a, type === 'asset' ? a.net : neg(a.net)));
  const sum = (rows: Row[]) =>
    total(
      rows.map((r) => r.amounts!),
      n,
    );
  const currentAssets = pick('asset', true);
  const fixedAssets = pick('asset', false);
  const currentLiabilities = pick('liability', true);
  const longLiabilities = pick('liability', false);
  const equity = live
    .filter((a) => a.type === 'equity' && !quasiIds.has(a.id))
    .map((a) => line(a, neg(a.net)));
  const quasi = live
    .filter((a) => a.type === 'equity' && quasiIds.has(a.id))
    .map((a) => line(a, neg(a.net)));
  const earnings = neg(
    total(
      live.filter((a) => a.type === 'income' || a.type === 'expense').map((a) => a.net),
      n,
    ),
  );
  const earlier = sub(earnings, thisYear);
  const assets = add(sum(currentAssets), sum(fixedAssets));
  const liabilities = add(sum(currentLiabilities), sum(longLiabilities));
  const equityTotal = add(sum(equity), earnings);
  const held = add(liabilities, sum(quasi));
  const other = sub(sub(assets, held), equityTotal);
  const totalRight = add(add(held, equityTotal), branch ? other : zero(n));

  const block = (label: string, rows: Row[], key: string, totalLabel: string): Row[] =>
    rows.length
      ? [
          { kind: 'subheading', label },
          ...rows,
          { kind: 'subtotal', key, label: totalLabel, amounts: sum(rows) },
        ]
      : [];
  const rows: Row[] = [
    { kind: 'heading', label: 'Assets' },
    ...block('Current assets', currentAssets, 'currentAssets', 'Total current assets'),
    ...block('Non-current assets', fixedAssets, 'nonCurrentAssets', 'Total non-current assets'),
    { kind: 'total', key: 'assets', label: 'Total assets', amounts: assets },
    { kind: 'heading', label: 'Liabilities' },
    ...block(
      'Current liabilities',
      currentLiabilities,
      'currentLiabilities',
      'Total current liabilities',
    ),
    ...block(
      'Non-current liabilities',
      longLiabilities,
      'nonCurrentLiabilities',
      'Total non-current liabilities',
    ),
    { kind: 'subtotal', key: 'liabilities', label: 'Total liabilities', amounts: liabilities },
    ...(quasi.length
      ? ([
          { kind: 'heading', label: 'Quasi-equity' },
          ...quasi,
          {
            kind: 'subtotal',
            key: 'quasiEquity',
            label: 'Total equity of investment account holders',
            amounts: sum(quasi),
          },
        ] as Row[])
      : []),
    ...(o.nonprofit
      ? (() => {
          const RESTRICTED_CODES = new Set([
            '3401',
            '3402',
            '3404',
            '3405',
            '3406',
            '3407',
            '3408',
            '3409',
            '3501',
          ]);
          const restrictedEq = equity.filter((r) => r.code && RESTRICTED_CODES.has(r.code));
          const unrestrictedEq = equity.filter((r) => !r.code || !RESTRICTED_CODES.has(r.code));
          return [
            { kind: 'heading', label: 'Net assets and fund balances' },
            ...block(
              'Restricted funds and Waqf corpus',
              restrictedEq,
              'restrictedFunds',
              'Total restricted funds',
            ),
            ...block(
              'Unrestricted net assets',
              unrestrictedEq,
              'unrestrictedNetAssets',
              'Total unrestricted net assets',
            ),
          ] as Row[];
        })()
      : [
          {
            kind: 'heading',
            label: quasi.length ? 'Owners’ equity and funds' : 'Equity and funds',
          } as Row,
          ...equity,
        ]),
    ...(some(earlier)
      ? ([
          {
            kind: 'line',
            key: 'earlierYears',
            label: 'Earlier years’ results, not yet closed',
            amounts: earlier,
          },
        ] as Row[])
      : []),
    { kind: 'line', key: 'thisYear', label: 'Profit for the year so far', amounts: thisYear },
    { kind: 'subtotal', key: 'equity', label: 'Total equity and funds', amounts: equityTotal },
    ...(branch && some(other)
      ? ([
          {
            kind: 'line',
            key: 'otherBranches',
            label: 'Balance with other branches',
            amounts: other,
          },
        ] as Row[])
      : []),
    {
      kind: 'total',
      key: 'liabilitiesAndEquity',
      label: 'Total liabilities and equity',
      amounts: totalRight,
    },
  ];
  return { rows, difference: sub(assets, totalRight) };
}

// --------------------------------------------------------- cash movements

/** The other side of the entries that moved cash, added up. Positive brought cash in. */
export interface CashLine {
  accountId: string;
  code: string;
  name: string;
  type: AccountType;
  subtype: string;
  sourceType: string;
  cashFlow: 'operating' | 'investing' | 'financing' | null;
  amount: bigint;
}
export type CashSection = 'operating' | 'investing' | 'financing';
export const OPERATING_CASH = {
  customers: 'Received from customers',
  suppliers: 'Paid to suppliers for goods and services',
  staff: 'Paid to and for staff',
  costs: 'Paid for running costs',
  tax: 'Tax paid',
  charity: 'Zakah, donations and charity',
  other: 'Other operating receipts and payments',
} as const;
export type OperatingCash = keyof typeof OPERATING_CASH;

const CUSTOMER_SOURCES = new Set([
  'sales_invoice',
  'receipt',
  'credit_note',
  'customer_refund',
  'payment_settlement',
  'virtual_account_payment',
  'bad_debt_recovery',
  'chargeback_opened',
  'chargeback_won',
]);
const SUPPLIER_SOURCES = new Set(['bill', 'supplier_payment', 'supplier_refund']);
const CHARITY_SOURCES = new Set([
  'islamic_donation',
  'islamic_disbursement',
  'zakah_payment',
  'zakah_accrual',
  'zakah_remittance',
  'charity_payment',
  'fund_administration',
  'waqf_transaction',
]);
const CASH_BY_CLASS: Record<string, OperatingCash> = {
  receivable: 'customers',
  settlement: 'customers',
  revenue: 'customers',
  contra_revenue: 'customers',
  islamic_income: 'customers',
  islamic_receivable: 'customers',
  payable: 'suppliers',
  inventory: 'suppliers',
  cogs: 'suppliers',
  payroll: 'staff',
  payroll_tax: 'staff',
  payroll_cost: 'staff',
  reimbursements: 'staff',
  qard_staff_receivable: 'staff',
  tax: 'tax',
  tax_payable: 'tax',
  wht_receivable: 'tax',
  vat_withheld: 'tax',
  tax_expense: 'tax',
  islamic: 'charity',
  agency_fund: 'charity',
  zakah_expense: 'charity',
  charitable: 'charity',
  grant_income: 'charity',
};

/** What the money was for: the transaction first, then the account on the other side. */
export function classifyCash(l: Omit<CashLine, 'amount' | 'accountId' | 'code' | 'name'>): {
  section: CashSection;
  key: OperatingCash | null;
} {
  const by = accountClass(l.subtype)?.cashFlow;
  if (l.cashFlow && l.cashFlow !== 'operating') return { section: l.cashFlow, key: null };
  // everything on the other side of a disposal, the gain included, is what the asset was sold for
  if (l.sourceType === 'asset_disposal') return { section: 'investing', key: null };
  if (CHARITY_SOURCES.has(l.sourceType)) return { section: 'operating', key: 'charity' };
  if (!l.cashFlow) {
    if (by === 'investing' || (by === 'non_cash' && l.type === 'asset'))
      return { section: 'investing', key: null };
    if (l.type === 'equity' || by === 'financing') return { section: 'financing', key: null };
  }
  if (l.sourceType === 'tax_payment' || l.sourceType === 'tax_refund')
    return { section: 'operating', key: 'tax' };
  if (CUSTOMER_SOURCES.has(l.sourceType)) return { section: 'operating', key: 'customers' };
  if (SUPPLIER_SOURCES.has(l.sourceType) && l.type !== 'expense')
    return { section: 'operating', key: 'suppliers' };
  return {
    section: 'operating',
    key: CASH_BY_CLASS[l.subtype] ?? (l.type === 'expense' ? 'costs' : 'other'),
  };
}

export function cashSections(lines: CashLine[]) {
  const operating = new Map<OperatingCash, bigint>();
  const accounts = {
    investing: new Map<string, CashLine>(),
    financing: new Map<string, CashLine>(),
  };
  /** what a change of rate did to foreign money held: it moved no cash */
  let exchange = 0n;
  for (const l of lines) {
    if (l.sourceType === 'fx_revaluation') {
      exchange += l.amount;
      continue;
    }
    const c = classifyCash(l);
    if (c.section === 'operating') operating.set(c.key!, (operating.get(c.key!) ?? 0n) + l.amount);
    else {
      const m = accounts[c.section];
      const cur = m.get(l.accountId);
      m.set(l.accountId, { ...l, amount: (cur?.amount ?? 0n) + l.amount });
    }
  }
  const list = (m: Map<string, CashLine>) => {
    const xs = byCode([...m.values()].filter((l) => l.amount !== 0n));
    return { lines: xs, total: xs.reduce((s, l) => s + l.amount, 0n) };
  };
  const op = (Object.keys(OPERATING_CASH) as OperatingCash[])
    .filter((k) => (operating.get(k) ?? 0n) !== 0n)
    .map((k) => ({ key: k, label: OPERATING_CASH[k], amount: operating.get(k)! }));
  return {
    operating: { lines: op, total: op.reduce((s, l) => s + l.amount, 0n) },
    investing: list(accounts.investing),
    financing: list(accounts.financing),
    exchange,
  };
}

// ------------------------------------------------------ periods to compare

const iso = (d: Date) => d.toISOString().slice(0, 10);
const at = (s: string) => new Date(`${s}T00:00:00Z`);
export const addDays = (s: string, n: number) => {
  const d = at(s);
  d.setUTCDate(d.getUTCDate() + n);
  return iso(d);
};
/** The same day so many months on; the last day of a month stays the last day. */
export function addMonths(s: string, n: number): string {
  const [y, m, d] = s.split('-').map(Number) as [number, number, number];
  const last = (yy: number, mm: number) => new Date(Date.UTC(yy, mm, 0)).getUTCDate();
  const t = y * 12 + (m - 1) + n;
  const ny = Math.floor(t / 12);
  const nm = (t % 12) + 1;
  const day = d === last(y, m) ? last(ny, nm) : Math.min(d, last(ny, nm));
  return `${ny}-${String(nm).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export interface Span {
  from: string;
  to: string;
}
/** The span just before one: whole months step back by months, anything else by its length in days. */
export function previousSpan(s: Span): Span {
  const wholeMonths = s.from.endsWith('-01') && addDays(s.to, 1).endsWith('-01');
  const to = addDays(s.from, -1);
  if (wholeMonths) {
    const months =
      (Number(s.to.slice(0, 4)) - Number(s.from.slice(0, 4))) * 12 +
      Number(s.to.slice(5, 7)) -
      Number(s.from.slice(5, 7)) +
      1;
    return { from: addMonths(s.from, -months), to };
  }
  const days = Math.round((at(s.to).getTime() - at(s.from).getTime()) / 86_400_000);
  return { from: addDays(to, -days), to };
}
export const lastYear = (s: Span): Span => ({
  from: addMonths(s.from, -12),
  to: addMonths(s.to, -12),
});

/** A span cut into calendar months or quarters, the first and last as short as the span makes them. */
export function splitSpan(s: Span, by: 'month' | 'quarter'): Span[] {
  const out: Span[] = [];
  for (let from = s.from; from <= s.to; ) {
    const [y, m] = from.split('-').map(Number) as [number, number];
    const endMonth = by === 'month' ? m : Math.ceil(m / 3) * 3;
    const end = iso(new Date(Date.UTC(y, endMonth, 0)));
    const to = end < s.to ? end : s.to;
    out.push({ from, to });
    from = addDays(to, 1);
  }
  return out;
}
