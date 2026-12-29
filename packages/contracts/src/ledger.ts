import type { ACCOUNT_TYPES } from './chart.js';

type AccountType = (typeof ACCOUNT_TYPES)[number];

/** Where a movement on an account belongs in the cash flow statement. `non_cash` is added back to profit. */
export type CashFlowKind = 'cash' | 'operating' | 'investing' | 'financing' | 'non_cash';

export interface AccountClass {
  type: AccountType;
  label: string;
  cashFlow: CashFlowKind;
  /** a person may choose it for an account of their own; the others belong to accounts the system keeps */
  selectable?: boolean;
}

const c = (
  type: AccountType,
  label: string,
  cashFlow: CashFlowKind,
  selectable = false,
): AccountClass => ({ type, label, cashFlow, selectable });

/**
 * What an account is, beyond its kind: the statements group and classify by this, never by account number.
 * Stored in accounts.subtype.
 */
export const ACCOUNT_CLASSES = {
  cash: c('asset', 'Cash', 'cash', true),
  bank: c('asset', 'Bank or wallet', 'cash', true),
  restricted_cash: c('asset', 'Restricted or dedicated cash', 'operating', true),
  settlement: c('asset', 'Payment settlement receivable', 'operating', true),
  receivable: c('asset', 'Trade receivables', 'operating'),
  current_asset: c('asset', 'Other current asset', 'operating', true),
  inventory: c('asset', 'Stock', 'operating', true),
  tax: c('asset', 'Tax', 'operating'),
  wht_receivable: c('asset', 'Withholding tax receivable', 'operating'),
  vat_withheld: c('asset', 'VAT withheld by customers', 'operating'),
  qard_staff_receivable: c('asset', 'Qard Hasan to staff', 'operating'),
  islamic_receivable: c('asset', 'Islamic financing receivable', 'operating', true),
  qard_receivable: c('asset', 'Qard Hasan given', 'investing', true),
  fixed_asset: c('asset', 'Property, plant and equipment', 'investing', true),
  intangible_asset: c('asset', 'Intangible asset', 'investing', true),
  accum_depreciation: c('asset', 'Accumulated depreciation or impairment', 'non_cash', true),
  investment: c('asset', 'Investment', 'investing', true),
  waqf_asset: c('asset', 'Waqf asset', 'investing', true),
  other_asset: c('asset', 'Other non-current asset', 'operating', true),

  payable: c('liability', 'Trade payables', 'operating'),
  reimbursements: c('liability', 'Employee reimbursements', 'operating'),
  current_liability: c('liability', 'Other current liability', 'operating', true),
  tax_payable: c('liability', 'Tax payable', 'operating', true),
  payroll_tax: c('liability', 'Payroll deductions', 'operating'),
  payroll: c('liability', 'Payroll', 'operating'),
  islamic: c('liability', 'Zakah, Sadaqah and purification', 'operating'),
  agency_fund: c('liability', 'Funds held for others', 'operating', true),
  loan: c('liability', 'Qard Hasan or financing received', 'financing', true),
  long_term: c('liability', 'Long-term financing', 'financing', true),
  member_fund: c('liability', 'Cooperative member funds', 'financing', true),
  other_liability: c('liability', 'Provision or other liability', 'operating', true),

  capital: c('equity', 'Capital', 'financing', true),
  drawings: c('equity', 'Drawings and distributions', 'financing', true),
  retained: c('equity', 'Retained earnings', 'financing'),
  reserve: c('equity', 'Reserve', 'financing', true),
  fund: c('equity', 'Fund balance', 'financing', true),

  revenue: c('income', 'Sales and services', 'operating', true),
  contra_revenue: c('income', 'Sales discounts and returns', 'operating', true),
  islamic_income: c('income', 'Islamic financing income', 'operating', true),
  grant_income: c('income', 'Grants and donations', 'operating', true),
  other_income: c('income', 'Other income', 'operating', true),

  cogs: c('expense', 'Cost of sales', 'operating', true),
  payroll_cost: c('expense', 'Staff cost', 'operating', true),
  operating: c('expense', 'Administrative expense', 'operating', true),
  selling: c('expense', 'Sales and marketing', 'operating', true),
  technology: c('expense', 'Technology and payments', 'operating', true),
  depreciation: c('expense', 'Depreciation, amortisation and impairment', 'operating', true),
  charitable: c('expense', 'Charity and social responsibility', 'operating', true),
  other_expense: c('expense', 'Other expense or loss', 'operating', true),
  finance_cost: c('expense', 'Financing expense', 'operating', true),
  tax_expense: c('expense', 'Income tax', 'operating', true),
  zakah_expense: c('expense', 'Zakah expense', 'operating', true),
} satisfies Record<string, AccountClass>;
export type AccountClassKey = keyof typeof ACCOUNT_CLASSES;
export const ACCOUNT_CLASS_KEYS = Object.keys(ACCOUNT_CLASSES) as [
  AccountClassKey,
  ...AccountClassKey[],
];

export const accountClass = (subtype: string): AccountClass | undefined =>
  (ACCOUNT_CLASSES as Record<string, AccountClass>)[subtype];

/**
 * The accounts automatic postings use, by name. Code asks for the name; each business decides which account answers.
 * `control` accounts are kept by a register (customers, suppliers, stock), so a manual journal may not touch them.
 */
export interface MappingDef {
  label: string;
  types: readonly AccountType[];
  control?: boolean;
}
const m = (label: string, types: AccountType | AccountType[], control = false): MappingDef => ({
  label,
  types: Array.isArray(types) ? types : [types],
  control,
});
export const ACCOUNT_MAPPING_KEYS = {
  CASH: m('Cash received and paid', 'asset'),
  BANK_DEFAULT: m('Bank, when no bank account is chosen', 'asset'),
  AR_CONTROL: m('What customers owe', 'asset', true),
  AP_CONTROL: m('What is owed to suppliers', 'liability', true),
  INVENTORY: m('Stock', 'asset', true),
  EMP_PAYABLE: m('Staff expenses to pay back', 'liability', true),
  CUSTOMER_ADVANCES: m('Money customers paid in advance', 'liability', true),
  CUSTOMER_REFUNDS: m('Credit owed back to customers', 'liability', true),
  SUPPLIER_ADVANCES: m('Money paid to suppliers in advance', 'asset', true),
  SUPPLIER_REFUNDS: m('Credit suppliers owe back', 'asset', true),
  GOODS_RECEIVED: m('Goods received, not yet billed', 'liability', true),
  PURCHASE_VARIANCE: m('Difference between order price and bill', 'expense'),
  POS_SETTLEMENT: m('Card and POS money the bank has not paid out', 'asset', true),
  GATEWAY_SETTLEMENT: m('Online payments not yet paid out', 'asset', true),
  PROCESSING_FEES: m('Card, POS and online payment fees', 'expense'),
  VIRTUAL_ACCOUNT: m('Money in the virtual account', 'asset'),
  UNIDENTIFIED_RECEIPTS: m('Money received, sender not yet known', 'liability'),
  VAT_INPUT: m('VAT on purchases', 'asset'),
  VAT_OUTPUT: m('VAT on sales', 'liability'),
  WHT_RECEIVABLE: m('Withholding tax customers deducted', 'asset'),
  WHT_PAYABLE: m('Withholding tax kept from suppliers', 'liability'),
  INCOME_TAX_PAYABLE: m('Company income tax to pay', 'liability'),
  VAT_WITHHELD: m('VAT customers withheld', 'asset'),
  SALES_REVENUE: m('Sales', 'income'),
  COGS: m('Cost of goods sold', 'expense'),
  OWNER_CAPITAL: m('Opening balances and owner’s capital', 'equity'),
  RETAINED_EARNINGS: m('Profit kept from closed years', 'equity'),
  OTHER_INCOME: m('Other income', 'income'),
  FIXED_ASSET_COST: m('Cost of property and equipment', 'asset'),
  ACCUM_DEPRECIATION: m('Accumulated depreciation', 'asset'),
  DEPRECIATION_EXPENSE: m('Depreciation', 'expense'),
  INTANGIBLE_COST: m('Cost of intangible assets', 'asset'),
  ACCUM_AMORTIZATION: m('Accumulated amortisation', 'asset'),
  AMORTIZATION_EXPENSE: m('Amortisation', 'expense'),
  DONATED_ASSET_INCOME: m('Assets given to the business', 'income'),
  ASSET_DISPOSAL_GAIN: m('Gain on selling an asset', 'income'),
  ASSET_DISPOSAL_LOSS: m('Loss on selling or writing off an asset', 'expense'),
  MAINTENANCE_EXPENSE: m('Asset repairs and maintenance', 'expense'),
  PAYROLL_EXPENSE: m('Salaries and wages', 'expense'),
  EMPLOYER_PENSION_EXPENSE: m('Employer pension', 'expense'),
  SALARIES_PAYABLE: m('Salaries to pay', 'liability'),
  PAYE_PAYABLE: m('PAYE to pay', 'liability'),
  PENSION_PAYABLE: m('Pension to pay', 'liability'),
  NHF_PAYABLE: m('National Housing Fund to pay', 'liability'),
  ZAKAH_PAYABLE: m('Zakah to pay', 'liability'),
  ZAKAH_DISTRIBUTION: m('Zakah expense', 'expense'),
  CHARITY_DISTRIBUTION: m('Charity given', 'expense'),
  NON_COMPLIANT_INCOME: m('Non-compliant income held for purification', 'liability'),
  FUND_RESTRICTED_NET: m('Restricted donations', ['equity', 'liability']),
  WAQF_CORPUS: m('Waqf capital, kept for ever', 'equity', true),
  WAQF_INCOME_FUND: m('Waqf income not yet spent, from closed years', 'equity', true),
  FUND_UNRESTRICTED: m('Charity funds with no restriction', 'equity', true),
  FUND_ZAKAH: m('Zakah funds of the organisation', 'equity', true),
  FUND_SADAQAH: m('Sadaqah funds of the organisation', 'equity', true),
  FUND_QARD: m('Qard Hasan funds of the organisation', 'equity', true),
  AGENCY_ZAKAH: m('Zakah held for others', 'liability', true),
  AGENCY_SADAQAH: m('Sadaqah held for others', 'liability', true),
  AGENCY_WAQF: m('Waqf money held for others', 'liability', true),
  AGENCY_QARD: m('Qard Hasan money held for others', 'liability', true),
  AGENCY_OTHER: m('Other money held for others', 'liability', true),
  ZAKAH_CASH: m('Zakah money kept apart', 'asset', true),
  SADAQAH_CASH: m('Sadaqah money kept apart', 'asset', true),
  QARD_CASH: m('Qard Hasan money kept apart', 'asset', true),
  WAQF_CASH: m('Waqf money kept apart', 'asset', true),
  RESTRICTED_CASH: m('Other restricted money kept apart', 'asset', true),
  IN_KIND_ASSETS: m('Donated goods not yet given out', 'asset', true),
  WAQF_PROPERTY: m('Waqf land, buildings and equipment', 'asset', true),
  WAQF_INVESTMENTS: m('Waqf investments', 'asset', true),
  WAQF_INCOME: m('Income earned by Waqf', 'income'),
  WAQF_MAINTENANCE: m('Upkeep of Waqf property', 'expense'),
  WAQF_CONTRIBUTION: m('Waqf given by the business', 'expense'),
  BENEFICIARY_DISTRIBUTION: m('Waqf income given to beneficiaries', 'expense'),
  SOCIAL_FINANCE_ADMIN: m('Cost of running charity funds', 'expense'),
  QARD_RECEIVABLE: m('Qard Hasan lent to beneficiaries', 'asset', true),
  QARD_ALLOWANCE: m('Qard Hasan that may not be repaid', 'asset', true),
  QARD_IMPAIRMENT: m('Qard Hasan forgiven or not repaid', 'expense'),
  QARD_PAYABLE: m('Qard Hasan the business has to repay', 'liability', true),
  OWNER_DRAWINGS: m('Money the owner took out', 'equity'),
  MUSHARAKAH_CAPITAL: m('Musharakah capital of partners', 'equity', true),
  MUDARABAH_CAPITAL: m('Mudarabah capital of financiers', 'equity', true),
  PARTNER_DISTRIBUTION: m('Profit given to partners whose capital is equity', 'equity'),
  MURABAHA_PAYABLE: m('Murabaha to pay', 'liability', true),
  IJARAH_LIABILITY: m('Long leases to pay', 'liability', true),
  ISTISNA_OBLIGATION: m('Paid for work we still have to finish', 'liability', true),
  SALAM_OBLIGATION: m('Paid for goods we still have to deliver', 'liability', true),
  MUDARABAH_OBLIGATION: m('Mudarabah capital to pay back', 'liability', true),
  MUSHARAKAH_OBLIGATION: m('Musharakah capital to pay back', 'liability', true),
  FINANCIER_PROFIT: m('Profit owed to financiers', 'liability', true),
  SUKUK_OBLIGATION: m('Sukuk issued', 'liability', true),
  CLIENT_FUNDS: m('Money held as an agent (Wakala)', 'liability', true),
  SUKUK_INVESTMENT: m('Sukuk held', 'asset', true),
  FUND_INVESTMENT: m('Islamic funds and agency investments held', 'asset', true),
  MUDARABAH_INVESTMENT: m('Mudarabah investments', 'asset', true),
  MUSHARAKAH_INVESTMENT: m('Musharakah investments', 'asset', true),
  MURABAHA_RECEIVABLE: m('Murabaha to collect', 'asset', true),
  MURABAHA_GOODS: m('Goods bought for a Murabaha, not yet sold', 'asset', true),
  SALAM_ASSETS: m('Paid for goods still to be delivered to us', 'asset', true),
  ISTISNA_ASSETS: m('Paid for work still being made for us', 'asset', true),
  IJARAH_ASSETS: m('Assets rented out under Ijarah', 'asset', true),
  RIGHT_OF_USE: m('Right to use leased assets', 'asset'),
  PREPAID_TAKAFUL: m('Takaful paid in advance', 'asset'),
  TAKAFUL_CLAIMS: m('Takaful claims to collect', 'asset'),
  MURABAHA_PROFIT: m('Murabaha profit earned', 'income'),
  MUDARABAH_PROFIT: m('Mudarabah profit earned', 'income'),
  MUSHARAKAH_PROFIT: m('Musharakah profit earned', 'income'),
  IJARAH_INCOME: m('Ijarah rent earned', 'income'),
  WAKALA_FEES: m('Wakala fees earned', 'income'),
  ISTISNA_REVENUE: m('Istisna sales', 'income'),
  SALAM_SALES: m('Salam sales', 'income'),
  INVESTMENT_INCOME: m('Investment income and gains', 'income'),
  SUKUK_INCOME: m('Sukuk distributions received', 'income'),
  IJARAH_COSTS: m('Direct costs of rented-out assets', 'expense'),
  INVESTMENT_LOSS: m('Losses on investments and financing', 'expense'),
  MURABAHA_EXPENSE: m('Profit paid on Murabaha', 'expense'),
  FINANCIER_PROFIT_EXPENSE: m('Profit given to financiers whose capital is owed back', 'expense'),
  FINANCING_COST: m('Other cost of financing', 'expense'),
  TAKAFUL_EXPENSE: m('Takaful contributions', 'expense'),
  CREDIT_LOSS_ALLOWANCE: m('Set aside for customers who may not pay', 'asset', true),
  RETENTION_RECEIVABLE: m('Retention customers are holding', 'asset', true),
  DISPUTE_RECEIVABLE: m('Card payments in dispute', 'asset', true),
  RETENTION_PAYABLE: m('Retention held from suppliers', 'liability', true),
  RECEIVABLE_IMPAIRMENT: m('Cost of customers who may not pay', 'expense'),
  BAD_DEBT_EXPENSE: m('Bad debts written off, not set aside before', 'expense'),
  CHARGEBACK_LOSS: m('Card disputes lost', 'expense'),
  CASH_VARIANCE: m('Cash short or over at the till', 'expense'),
} satisfies Record<string, MappingDef>;
export type AccountMappingKey = keyof typeof ACCOUNT_MAPPING_KEYS;

/** The journal catalogue (accounting framework, section 4). A label on an entry, never a second ledger. */
export const JOURNAL_TYPES = {
  J01: 'General',
  J02: 'Opening balance',
  J03: 'Sales',
  J04: 'Sales return',
  J05: 'Purchase',
  J06: 'Purchase return',
  J07: 'Cash receipt',
  J08: 'Cash payment',
  J09: 'Bank receipt',
  J10: 'Bank payment',
  J11: 'Contra/internal transfer',
  J12: 'Inventory',
  J13: 'Cost of sales',
  J14: 'Manufacturing',
  J15: 'Payroll',
  J16: 'Fixed asset acquisition',
  J17: 'Depreciation/amortisation',
  J18: 'Asset disposal',
  J19: 'Accrual',
  J20: 'Prepayment',
  J21: 'Adjustment',
  J22: 'Reversal',
  J23: 'Closing',
  J24: 'Foreign exchange',
  J25: 'Tax',
  J26: 'Capital contribution',
  J27: 'Capital withdrawal',
  J28: 'Islamic financing',
  J29: 'Partnership profit allocation',
  J30: 'Partnership loss allocation',
  J31: 'Qard Hasan',
  J32: 'Zakah',
  J33: 'Waqf',
  J34: 'Sadaqah',
  J35: 'Grants',
  J36: 'Cooperative',
  J37: 'Intercompany',
  J38: 'Payment settlement',
  J39: 'Commission',
  J40: 'Impairment',
  J41: 'Fund allocation/adjustment',
  J42: 'Consolidation/elimination',
} as const;
export type JournalType = keyof typeof JOURNAL_TYPES;
export const JOURNAL_TYPE_CODES = Object.keys(JOURNAL_TYPES) as [JournalType, ...JournalType[]];

/** Types a person may not give a journal they write: the system sets these on what it posts itself. */
const SYSTEM_ONLY: ReadonlySet<JournalType> = new Set(['J22', 'J23', 'J42']);
export const MANUAL_JOURNAL_TYPES = JOURNAL_TYPE_CODES.filter((t) => !SYSTEM_ONLY.has(t)) as [
  JournalType,
  ...JournalType[],
];
