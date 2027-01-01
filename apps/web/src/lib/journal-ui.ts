import { ADJUSTMENT_KINDS, ADJUSTMENTS, type JournalType } from '@barakah/contracts';

/** What a ledger line belongs to, by name. */
export interface Dimensions {
  contact: string | null;
  project: string | null;
  department: string | null;
  fund: string | null;
  branch: string | null;
}
/** The same on a line being written, by id. */
export interface DimensionIds {
  contactId?: string | null;
  projectId?: string | null;
  fundId?: string | null;
  branchId?: string | null;
  departmentId?: string | null;
}
export interface Named {
  id: string;
  name: string;
}
export interface JournalOptions {
  contacts: Named[];
  projects: Named[];
  funds: Named[];
  branches: Named[];
  departments: Named[];
  people: Named[];
}

export interface JournalRow {
  id: string;
  number: number;
  date: string;
  source: string;
  type: JournalType;
  typeName: string;
  memo: string | null;
  reversal: boolean;
  reversed: boolean;
  by: string | null;
  total: string;
}
/** Bad debts, retention and card disputes, by the name each has as a ledger source. */
export const ADJUSTMENT_LABEL: Record<string, string> = Object.fromEntries(
  ADJUSTMENT_KINDS.map((k) => [k, ADJUSTMENTS[k].label]),
);
export const SOURCE_LABEL: Record<string, string> = {
  manual_journal: 'Manual journal',
  sales_invoice: 'Invoice',
  receipt: 'Receipt',
  credit_note: 'Credit note',
  bill: 'Bill',
  supplier_payment: 'Supplier payment',
  requisition: 'Requisition',
  transfer: 'Bank transfer',
  bank_opening_balance: 'Opening balance',
  bank_statement_line: 'Bank statement',
  year_end_close: 'Year-end closing',
  ...ADJUSTMENT_LABEL,
  landed_cost: 'Landed cost',
  till_float: 'Till float',
  till_difference: 'Till difference',
  till_surplus: 'Extra cash explained',
  receipt_unapplied: 'Receipt taken off an invoice',
  security_deposit: 'Security deposit',
  security_deposit_event: 'Security deposit settled',
  petty_cash_count: 'Petty cash difference',
  petty_cash_surplus: 'Extra petty cash explained',
  accounting_schedule_cancel: 'Schedule ended early',
  revaluation_release: 'Revaluation reserve kept as profit',
  asset_revaluation: 'Asset revaluation',
  asset_impairment: 'Asset impairment',
  lease_recognition: 'New lease',
  lease_change: 'Lease changed',
  lease_end: 'Lease ended early',
  stock_write_down: 'Stock written down',
  employee_benefit_run: 'Leave and gratuity earned',
  employee_benefit_payment: 'Leave or gratuity paid',
  cwip_spend: 'Capital project cost',
  cwip_commission: 'Capital project finished',
  cost_allocation: 'Shared cost',
  production_overhead: 'Production cost',
  production_complete: 'Production waste',
  intangible_spend: 'Development cost',
  intangible_amortisation: 'Amortisation',
  accounting_provision: 'Provision',
  tax_filing_accrual: 'Tax accrual',
  investment_pool_movement: 'Investment pool',
  investment_pool_transfer: 'Transfer between pools',
  investment_pool_reserve: 'Investment pool reserve',
  quasi_equity_subscription: 'Investor money in',
  quasi_equity_redemption: 'Investor money out',
  aum_fee: 'Management fee',
  commission_run: 'Commission',
  commission_payment: 'Commission payment',
  marketplace_order: 'Marketplace order',
  marketplace_return: 'Marketplace return',
  marketplace_payout: 'Marketplace payout',
  marketplace_owner_payment: 'Payment to goods owner',
  fx_revaluation: 'Exchange rate update',
  coop_payment: 'Member payment',
  coop_distribution: 'Surplus shared',
};
export const sourceLabel = (s: string) => SOURCE_LABEL[s] ?? s.replace(/_/g, ' ');

export interface JournalDoc {
  id: string;
  number: string;
  date: string;
  memo: string;
  type: JournalType;
  typeName: string;
  state: string;
  currency: string;
  /** naira for one unit, when it was written in another currency */
  fxRate: string | null;
  /** how many documents are attached */
  evidence: number;
  evidenceRequired: boolean;
  workflowId: string;
  createdBy: { id: string; name: string };
  entryId: string | null;
  reverses: { id: string; number: number; memo: string | null } | null;
  total: string;
  lines: Array<
    Dimensions &
      DimensionIds & {
        accountId: string;
        code: string;
        account: string;
        debit: string;
        credit: string;
        memo: string | null;
        /** the amount in the journal's own currency */
        foreign: string | null;
      }
  >;
}
