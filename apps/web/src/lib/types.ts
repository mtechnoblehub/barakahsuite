import type { LineDimension } from '@barakah/contracts';

/** An invoice or bill in another currency: its own amounts, in that currency's smallest unit. */
export interface ForeignDocument {
  currency: string;
  rate: string;
  total: string;
  outstanding: string;
}
/** Money received or paid in another currency; `difference` is the naira the rate made or lost. */
export interface ForeignPayment {
  currency: string;
  amount: string;
  rate: string;
  difference: string;
}
export interface InvoiceRow {
  foreign?: ForeignDocument | null;
  approval?: string | null;
  id: string;
  number: string | null;
  status: string;
  contact: { id: string; name: string };
  issueDate: string;
  dueDate: string;
  total: string;
  outstanding: string;
}
export interface InvoiceLine {
  lineNo: number;
  description: string;
  revenueAccountId?: string | null;

  itemId?: string | null;
  quantityMilli: string;
  unitPrice: string;
  discountBp: number;
  taxRateBp: number;
  whtRateBp?: number;
  /** in the document's own currency, when that is not naira */
  foreignUnitPrice?: string | null;
  net: string;
  vat: string;
  wht?: string;
  total: string;
}
export interface Invoice {
  id: string;
  foreign?: ForeignDocument | null;

  receivableAccount?: { code: string; name: string } | null;
  number: string | null;
  /** a debit note is an extra charge on `relatedInvoice` */
  kind?: 'invoice' | 'debit_note';
  kindReason?: string | null;
  relatedInvoice?: { id: string; number: string } | null;
  status: string;

  workflowId?: string | null;
  approval?: string | null;
  approvalsGiven?: number;
  approvalsRequired?: number;
  contact: { id: string; name: string; phone?: string | null; email?: string | null };
  branchId?: string | null;
  branch?: { id: string; code: string; name: string } | null;
  /** where its goods left from, or will */
  warehouse?: { id: string; name: string } | null;
  salesPerson?: { id: string; name: string } | null;
  location?: {
    id: string;
    label: string;
    address: string | null;
    phone: string | null;
    contactPerson: string | null;
  } | null;
  project?: { id: string; code: string; name: string } | null;
  issueDate: string;
  dueDate: string;
  currency: string;
  vatWithheld?: boolean;
  totals: {
    gross: string;
    discount: string;
    net: string;
    vat: string;
    wht?: string;
    vatWithheld?: string;
    total: string;
  };
  settled: string;
  outstanding: string;
  notes: string | null;
  cancelReason: string | null;
  lines: InvoiceLine[];
  payments: Array<{ type: string; id: string; amount: string; at: string }>;
}
export interface Contact {
  id: string;
  name: string;
  contactPerson: string | null;
  email: string | null;
  phone: string | null;
  address: string | null;
  taxId: string | null;
  category?: string | null;
  isCustomer: boolean;
  isSupplier: boolean;
  creditLimit: string | null;
  paymentTermsDays: number;
  isActive: boolean;
  balance?: string;

  receivable?: string;
  unusedCredit?: string;
  payable?: string;
  prepaid?: string;
}
export interface Ageing {
  asOf: string;
  totals: {
    total: string;
    unappliedCredit: string;
    net: string;
    current: string;
    d1_30: string;
    d31_60: string;
    d61_90: string;
    over_90: string;
  };
}
export interface CashAndBank {
  total: string;
  accounts: Array<{
    accountId: string;
    code: string;
    name: string;
    kind: string;
    active: boolean;
    bankAccountId: string | null;
    balance: string;
    currency: string;
    /** in the account's own currency */
    ownBalance: string;
  }>;
}
export interface ProfitAndLoss {
  from: string;
  to: string;
  basis?: 'accrual' | 'cash';
  income: { total: string };
  expenses: { total: string };
  costOfSales?: { total: string };
  grossProfit?: string;
  operatingExpenses?: { total: string };
  netProfit: string;
}

export interface Plan {
  key: string;
  name: string;
  tier: string;
  description: string | null;
  userLimit: number | null;
  modules: string[];
  features: {
    multi_currency?: boolean;
    api_access?: boolean;
    priority_support?: boolean;
    custom_pricing?: boolean;
  };
  monthlyPrice: string;
  yearlyPrice: string;
  yearlySavings: string;
  currency: string;
}
export interface Subscription {
  status: string;
  readOnly: boolean;
  /** a lapsed paid plan: everything but billing waits until it is renewed or changed */
  paused?: boolean;
  /** the trial ended and the company is on Free Bookkeeping */
  trialEnded?: boolean;
  daysLeft: number | null;
  graceEndsAt: string | null;
  plan: {
    key: string;
    name: string;
    tier: string;
    userLimit: number | null;
    modules: string[];
    features: Plan['features'];
  };
  billingPeriod: 'monthly' | 'yearly';
  trialEndsAt: string | null;
  currentPeriodStart: string | null;
  currentPeriodEnd: string | null;
  cancelAtPeriodEnd: boolean;
  pendingChange: {
    planKey: string;
    planName: string;
    billingPeriod: string;
    effectiveAt: string;
  } | null;
  usage: {
    users: number;
    userLimit: number | null;
    freeTierQuota?: {
      limit: number;
      used: number;
      remaining: number;
      percentUsed: number;
      limitReached: boolean;
      cycleEnded: boolean;
      cycleStartedAt: string;
      cycleEndsAt: string;
      exportDownloadedAt: string | null;
      canResetNow: boolean;
      lastResetAt: string | null;
      resetCount: number;
      breakdown: {
        invoices: number;
        receipts: number;
        creditNotes: number;
        bills: number;
        expenses: number;
        journals: number;
        waybills: number;
      };
      supplierBills?: {
        used: number;
        limit: number;
        remaining: number;
        percentUsed: number;
        limitReached: boolean;
      };
      customers?: {
        used: number;
        limit: number;
        remaining: number;
        percentUsed: number;
        limitReached: boolean;
      };
      suppliers?: {
        used: number;
        limit: number;
        remaining: number;
        percentUsed: number;
        limitReached: boolean;
      };
    } | null;
  };
}
export interface BillingInvoiceRow {
  id: string;
  number: string;
  kind: string;
  billingPeriod: string;
  total: string;
  currency: string;
  status: string;
  plan: string;
  createdAt: string;
  paidAt: string | null;
}
export interface BillingInvoice extends BillingInvoiceRow {
  company: string;
  amount: string;
  vat: string;
  payment: { provider: string; method: string | null; paidAt: string } | null;
  authorizationUrl: string | null;
}
export type CheckoutResult =
  | {
      invoice: {
        id: string;
        number: string;
        total: string;
        currency: string;
        status: string;
        reference: string;
      };
      authorizationUrl: string | null;
    }
  | { scheduled: true; planName: string; effectiveAt: string }
  | { applied: true; planName: string };

export interface BankAccount {
  id: string;
  name: string;
  isDefault: boolean;
  isActive: boolean;
  ledgerAccount: { id: string; code: string; name: string };
}
export interface QuickSaleResult {
  invoice: Invoice;
  receipt: {
    id: string;
    number: string;
    method: string;
    methodName?: string | null;
    amount: string;
    salesPerson?: { id: string; name: string } | null;
  };
  tendered: string | null;
  change: string | null;
}
export interface QuickSaleSummary {
  date: string;
  sales: number;
  total: string;
  byMethod: Array<{ method: string; sales: number; total: string }>;
}

export interface Member {
  id: string;
  userId: string;
  name: string;
  email: string;
  status: 'invited' | 'active' | 'deactivated';
  role: { id: string; key: string; name: string };
  branchIds: string[] | null;
  twoFactorEnabled: boolean;

  avatarVersion: number | null;
  lastUsedAt: string | null;
}
export interface Invitation {
  id: string;
  email: string;
  role: { id: string; name: string };
  expiresAt: string;
  createdAt: string;
}
export interface RoleRow {
  id: string;
  key: string;
  name: string;
  description: string | null;
  isSystem: boolean;
  permissionCount: number;
  memberCount: number;
}
export interface RoleDetail {
  id: string;
  key: string;
  name: string;
  description: string | null;
  isSystem: boolean;
  permissions: string[];
}
export interface WorkflowItem {
  id: string;
  docType: string;
  docId?: string;
  label: string;
  title: string;
  amount: string | null;
  currency?: string;
  requestedBy?: { id: string; name: string };
  waitingSeconds?: number;
  approvalsGiven: number;
  approvalsRequired: number;
  state?: string;
  updatedAt?: string;
}
export interface WorkflowDetail {
  id: string;
  docType: string;
  docId?: string;
  label: string;
  title: string;
  state: string;
  version: number;
  amount: string | null;
  approvalsGiven: number;
  approvalsRequired: number;
  actions: Array<{ action: string; allowed: boolean; reason?: string; requireComment: boolean }>;
  history: Array<{
    from: string | null;
    to: string;
    action: string;
    comment: string | null;
    at: string;
    by: { id: string; name: string } | null;
  }>;
}
export interface NotificationItem {
  id: string;
  category: string;
  title: string;
  body: string | null;
  link: string | null;
  read: boolean;
  createdAt: string;
}
export interface NotificationPage {
  data: NotificationItem[];
  nextCursor: string | null;
  unreadCount: number;
}
export interface Session {
  id: string;
  startedAt: string;
  lastActiveAt: string;
  userAgent: string | null;
  ip: string | null;
  current: boolean;
}

export interface Account {
  id: string;
  code: string;
  name: string;
  type: string;
  subtype?: string | null;
  isControl?: boolean;
  isActive: boolean;
}
export interface BillRow {
  foreign?: ForeignDocument | null;
  id: string;
  approval?: string | null;
  number: string | null;
  supplierRef: string | null;
  status: string;
  contact: { id: string; name: string };
  department?: { id: string; name: string } | null;
  billDate: string;
  dueDate: string;
  total: string;
  outstanding: string;
}
export interface BillLine {
  lineNo: number;
  /** in the bill's own currency, when that is not naira */
  foreignUnitPrice?: string | null;
  description: string;
  account: { id: string; code: string; name: string };

  itemId?: string | null;
  quantityMilli: string;
  unitPrice: string;
  discountBp: number;
  taxRateBp: number;
  whtRateBp?: number;
  net: string;
  vat: string;
  wht?: string;
  total: string;
}
export interface Bill {
  id: string;
  /** the document AI filled this bill in from */
  aiDocument?: string | null;
  foreign?: ForeignDocument | null;

  payableAccount?: { code: string; name: string } | null;
  workflowId?: string | null;
  approval?: string | null;
  number: string | null;
  supplierRef: string | null;
  status: string;
  contact: { id: string; name: string };
  department?: { id: string; name: string } | null;
  branchId?: string | null;
  /** where its goods went, or will */
  warehouse?: { id: string; name: string } | null;
  projectId?: string | null;
  billDate: string;
  dueDate: string;
  totals: {
    gross: string;
    discount: string;
    net: string;
    vat: string;
    wht?: string;
    total: string;
  };
  settled: string;
  outstanding: string;
  notes: string | null;
  cancelReason: string | null;
  lines: BillLine[];
  payments: Array<{ type: string; id: string; amount: string; at: string }>;
  goodsReceipts?: Array<{ id: string; number: string; date: string; value: string }>;
}
export interface SupplierPaymentRow {
  foreign?: ForeignPayment | null;
  id: string;
  number: string | null;
  status: string;
  approval: string | null;
  date: string;
  method: string;
  methodName?: string | null;

  bank?: string | null;
  amount: string;
  contact: { id: string; name: string };
}
export interface SupplierPayment extends Omit<SupplierPaymentRow, 'bank'> {
  expenseAccount?: { id: string; code: string; name: string } | null;
  bank?: { id: string; name: string } | null;
  workflowId: string | null;
  reference: string | null;
  allocations: Array<{ billId: string; bill?: string; amount: string }>;
  unallocated: string;
  /** kept back for the tax authority, out of `amount` */
  wht?: string;
  refunded?: string;
  reversedAt?: string | null;
  reversedBy?: string | null;
  reversalReason?: string | null;
}

export interface Requisition {
  id: string;
  number: string;
  title: string;
  purpose: string | null;
  amount: string;
  state: string;
  requester: { id: string; name: string };
  employee?: { id: string; name: string } | null;
  payee: { id: string; name: string } | null;
  department?: { id: string; name: string } | null;
  account?: { id: string; name: string } | null;
  neededBy: string | null;
  workflowId: string;
  paidAt: string | null;
  createdAt: string;
}
export interface WaybillRow {
  id: string;
  number: string | null;
  status: string;
  dispatchDate: string | null;
  invoice: { id: string; number: string | null } | null;
  contact: { id: string; name: string };
}
export interface Waybill {
  id: string;
  number: string | null;
  status: string;
  invoice: { id: string; number: string | null } | null;
  contact: { id: string; name: string };
  dispatchDate: string | null;
  deliveryAddress: string | null;
  vehicle: string | null;
  driver: string | null;
  driverPhone?: string | null;
  receiver: {
    name: string;
    phone: string | null;
    receivedAt: string;
    byScan?: boolean;
  } | null;
  notes: string | null;
  cancelReason: string | null;
  lines: Array<{
    lineNo: number;
    invoiceLineNo: number | null;
    description: string;
    quantityMilli: string;
    deliveredMilli: string | null;
  }>;
}
export interface DeliveryStatus {
  invoice: { id: string; number: string | null };
  lines: Array<{
    lineNo: number;
    description: string;
    invoicedMilli: string;
    committedMilli: string;
    remainingMilli: string;
  }>;
}

export interface ReceiptRow {
  foreign?: ForeignPayment | null;
  id: string;
  number: string;
  status?: 'posted' | 'reversed';
  date: string;
  method: string;
  methodName?: string | null;

  bank?: string | null;
  amount: string;
  unallocated: string;
  contact: { id: string; name: string; phone?: string | null; email?: string | null };
}
export interface Receipt extends Omit<ReceiptRow, 'bank'> {
  salesPerson?: { id: string; name: string } | null;
  bank?: { id: string; name: string } | null;
  reference: string | null;
  allocations: Array<{ invoiceId: string; invoice: string; amount: string }>;
  reversedAt?: string | null;
  reversedBy?: string | null;
  reversalReason?: string | null;
  reversalEntryId?: string | null;
  entryId?: string;
  refunded?: string;
  settlement?: {
    channel: 'pos' | 'gateway' | 'virtual_account';
    number: string | null;
    date: string | null;
  } | null;
}
export interface CreditNote {
  id: string;
  number: string | null;
  status: string;
  invoice: { id: string; number: string };
  contact: { id: string; name: string };
  date: string;
  reason: string;
  lines: Array<{
    lineNo: number;
    description: string;
    quantityMilli: string;
    unitPrice: string;
    discountBp: number;
    taxRateBp: number;
    net: string;
    vat: string;
    total: string;
  }>;
  totals: { net: string; vat: string; wht?: string; vatWithheld?: string; total: string };
  applied: string;
  unapplied: string;
}
export interface Statement {
  contact: { id: string; name: string };
  from: string | null;
  to: string | null;
  openingBalance: string;
  closingBalance: string;
  rows: Array<{
    date: string;
    entryNo: number;
    type: string;
    document: string | null;

    sourceId?: string | null;
    memo: string | null;
    reversal: boolean;
    debit: string;
    credit: string;
    balance: string;
  }>;
}

export interface BankAccount {
  id: string;
  name: string;
  bankName: string | null;
  accountNumber: string | null;

  accountHolder?: string | null;
  verified?: boolean;
  currency: string;
  isDefault: boolean;
  isActive: boolean;
  ledgerAccount: { id: string; code: string; name: string };
  /** in naira; `balance` is in the account's own currency */
  ledgerBalance: string;
  balance: string;
  unmatchedStatementLines: number;
  unclearedLedgerLines: number;
  lastReconciledTo: string | null;
}
export interface Transfer {
  id: string;
  number: string;
  date: string;
  from: { id: string; code: string; name: string; currency: string; amount: string };
  to: { id: string; code: string; name: string; currency: string; amount: string };
  amount: string;
  reference: string | null;
}
export interface CashBook {
  account: { id: string; code: string; name: string; currency: string };
  from: string | null;
  to: string | null;
  openingBalance: string;
  totalReceived: string;
  totalPaid: string;
  closingBalance: string;
  rows: Array<{
    date: string;
    entryNo: number;
    type: string;
    memo: string | null;
    reversal: boolean;
    received: string;
    paid: string;
    balance: string;
  }>;
}

export interface StatementLine {
  id: string;
  date: string;
  description: string;
  reference: string | null;
  amount: string;
  balance: string | null;
  /** the entry is left out when several are set against the line: see `parts` */
  matched: {
    journalLineId: string | null;
    entryNo: number | null;
    memo: string | null;
    at: string | null;
    booked: boolean;
  } | null;
  /** what is left to match */
  open: string;
  parts: Array<{ entryNo: number; memo: string | null; amount: string }>;
  /** days it has waited for a match; null once matched */
  waiting: number | null;
  /** who is finding out about it */
  assigned: { userId: string; name: string; note: string | null; at: string } | null;
}
export interface LedgerLine {
  id: string;
  date: string;
  amount: string;
  memo: string | null;
  type: string;
  entryNo: number;
  reversal: boolean;
  /** part of it is matched already; the amount is the rest */
  partly?: boolean;
}
export interface Suggestion extends LedgerLine {
  score: number;
  daysApart: number;
  reason: string;
}
export interface ReconciliationRow {
  id: string;
  asOf: string;
  statementBalance: string;
  status: string;
  finishedAt: string | null;
  reopenedCount: number;
}
export interface Reconciliation {
  id: string;
  bankAccount: { id: string; name: string; currency: string };
  asOf: string;
  status: string;
  note: string | null;
  statementBalance: string;
  ledgerBalance: string;
  matchedLines: number;
  outstandingLedger: { total: string; lines: LedgerLine[] };
  unbookedStatement: { total: string; lines: StatementLine[] };
  adjustedBankBalance: string;
  adjustedBookBalance: string;
  difference: string;
  balanced: boolean;
}

export interface SupplierCreditNote {
  id: string;
  /** a debit note is one the business raised itself */
  kind?: 'credit_note' | 'debit_note';
  number: string | null;
  supplierRef: string | null;
  status: string;
  bill: { id: string; number: string | null };
  contact: { id: string; name: string };
  date: string;
  reason: string;
  lines: Array<{
    lineNo: number;
    description: string;
    quantityMilli: string;
    unitPrice: string;
    net: string;
    vat: string;
    total: string;
  }>;
  totals: { net: string; vat: string; total: string };
  applied: string;
  unapplied: string;
}

export interface CompanyProfile {
  name: string;
  hasLogo: boolean;
  category: string | null;
  address: string | null;
  state: string | null;
  lga: string | null;
  country: string;
  phone: string | null;
  email: string | null;
  baseCurrency: string;
  fiscalYearStartMonth: number;
  planKey: string | null;
  trialEndsAt: string | null;
  status: string;
}

export interface AuditEntry {
  id: string;
  createdAt: string;
  actorType: string;
  actorId: string | null;
  actorRole: string | null;
  module: string;
  action: string;
  category: string;
  entityType: string | null;
  entityId: string | null;
  summary: string | null;
  changes: Record<string, { from: unknown; to: unknown }> | null;
  ip: string | null;
  source: string;
}

export interface Item {
  id: string;
  name: string;
  description: string | null;
  sku: string | null;
  nrsCode?: string | null;
  unit: string | null;
  unitPrice: string;

  costPrice: string | null;
  otherCosts?: Array<{ label: string; amount: string }>;
  otherCostsTotal?: string;
  taxRateBp: number;
  isActive: boolean;
  trackStock?: boolean;

  stockMilli?: string | null;
}

export interface StockHistory {
  item: { id: string; name: string; unit: string | null; trackStock: boolean };
  onHandMilli: string;
  movements: Array<{
    id: string;
    date: string;
    quantityMilli: string;
    kind: string;
    note: string | null;
    by: string | null;
  }>;
}

export interface Expense {
  id: string;
  number: string | null;
  state: string;
  claimant: { id: string; name: string };
  category: { id: string; code: string; name: string };
  department?: { id: string; name: string } | null;
  amount: string;
  date: string;
  description: string;
  merchant: string | null;
  paidBy: 'company' | 'employee';
  method: string;
  methodName?: string | null;
  paymentMethodId?: string | null;
  bankAccountId: string | null;
  workflowId: string;
  entryId: string | null;
  approvalsGiven: number;
  approvalsRequired: number;
  awaitingReimbursement: boolean;
  reimbursedAt: string | null;
  source?: 'expense' | 'payment_out' | 'external_commission';
}

export interface ChartAccount {
  id: string;
  code: string;
  name: string;
  type: 'asset' | 'liability' | 'equity' | 'income' | 'expense';
  parentId: string | null;
  isActive: boolean;
  isSystem: boolean;
  isGroup: boolean;
  hasPostings: boolean;
  isMapped: boolean;
  accountClass: string;
  /** when it falls due; null follows the class */
  term: 'current' | 'non_current' | null;
  description: string | null;
  isControl: boolean;
  normalBalance: 'debit' | 'credit';
  /** the only currency it takes; null for any */
  currency: string | null;
  taxRate: { id: string; name: string } | null;
  /** the only fund whose money it may hold */
  fund: { id: string; name: string } | null;
  validFrom: string | null;
  validTo: string | null;
  /** what every line on it has to name */
  requiredDimensions: LineDimension[];
  /** its number before the business moved to the standard chart */
  formerCode: string | null;

  balance: string;

  total: string;
}

export interface ContactLocation {
  id: string;
  label: string;
  address: string | null;
  phone: string | null;
  contactPerson: string | null;
  isActive: boolean;
}

export interface Branch {
  id: string;
  code: string;
  name: string;
  isDefault: boolean;
  isActive: boolean;
  address: string | null;
  phone: string | null;
  email: string | null;
  bankAccountId: string | null;
  bankAccountName: string | null;
  invoicePrefix: string | null;
}
