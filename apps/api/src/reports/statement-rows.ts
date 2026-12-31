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

// --------------------------------------------------------- profit and loss

/** Which part of the profit and loss an account's class belongs to. Anything unknown is ordinary trading. */
const PL_PART: Record<string, string> = {
  contra_revenue: 'deductions',
  other_income: 'other',
  other_expense: 'other',
  finance_cost: 'other',
  tax_expense: 'tax',
  zakah_expense: 'tax',
  cogs: 'cost',
  selling: 'selling',
  technology: 'selling',
  depreciation: 'depreciation',
  charitable: 'otherOperating',
};
const plPart = (a: Acc) => PL_PART[a.subtype] ?? (a.type === 'income' ? 'revenue' : 'admin');

export function profitRows(accounts: Acc[], n: number) {
  const pl = byCode(
    accounts.filter((a) => (a.type === 'income' || a.type === 'expense') && some(a.net)),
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

  const revenue = earned(part('revenue'));
  const deductions = earned(part('deductions'));
  const cost = spent(part('cost'));
  const groups = [
    { label: 'Administration and staff', rows: spent(part('admin')) },
    { label: 'Selling, technology and payments', rows: spent(part('selling')) },
    { label: 'Depreciation, amortisation and impairment', rows: spent(part('depreciation')) },
    { label: 'Other operating costs', rows: spent(part('otherOperating')) },
  ].filter((g) => g.rows.length);
  const other = earned(part('other'));
  const tax = spent(part('tax'));

  const gross = sum(revenue);
  const netRevenue = add(gross, sum(deductions));
  const costTotal = sum(cost);
  const grossProfit = sub(netRevenue, costTotal);
  const operatingExpenses = sum(groups.flatMap((g) => g.rows));
  const operatingProfit = sub(grossProfit, operatingExpenses);
  const otherTotal = sum(other);
  const beforeTax = add(operatingProfit, otherTotal);
  const taxTotal = sum(tax);
  const netProfit = sub(beforeTax, taxTotal);
  const ebitda = add(operatingProfit, sum(spent(part('depreciation'))));

  const rows: Row[] = [
    { kind: 'heading', label: 'Revenue' },
    ...revenue,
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
    { kind: 'total', key: 'operatingProfit', label: 'Operating profit', amounts: operatingProfit },
    ...(other.length
      ? ([
          { kind: 'heading', label: 'Other income and expenses' },
          ...other,
          {
            kind: 'subtotal',
            key: 'other',
            label: 'Other income less expenses',
            amounts: otherTotal,
          },
        ] as Row[])
      : []),
    {
      kind: 'total',
      key: 'profitBeforeTax',
      label: 'Profit before tax and Zakah',
      amounts: beforeTax,
    },
    ...(tax.length ? ([{ kind: 'heading', label: 'Tax and Zakah' }, ...tax] as Row[]) : []),
    { kind: 'total', key: 'netProfit', label: 'Net profit', amounts: netProfit },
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
  return {
    rows,
    netProfit,
    measures: {
      grossMargin: margin(grossProfit),
      operatingMargin: margin(operatingProfit),
      netMargin: margin(netProfit),
      ebitda,
    },
  };
}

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
export function balanceRows(accounts: Acc[], thisYear: bigint[], n: number, branch = false) {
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
  const equity = pick('equity');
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
  const other = sub(sub(assets, liabilities), equityTotal);
  const totalRight = add(add(liabilities, equityTotal), branch ? other : zero(n));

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
    { kind: 'heading', label: 'Equity and funds' },
    ...equity,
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
