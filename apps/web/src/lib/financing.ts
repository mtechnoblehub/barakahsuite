import {
  financingRule,
  type FinancingSide,
  type FinancingSideRule,
  financingType,
  type PARTY_KINDS,
} from '@barakah/contracts';

export interface PartyRow {
  id: string;
  name: string;
  kind: (typeof PARTY_KINDS)[number];
  contact_id: string | null;
  contact_name: string | null;
  phone: string | null;
  email: string | null;
  notes: string | null;
  active_contracts: number;
  holds_kobo: string;
  profit_owed_kobo: string;
  profit_due_kobo: string;
  provided_kobo: string;
}
export interface ContractRow {
  id: string;
  contract_no: string;
  type: string;
  side: FinancingSide;
  title: string;
  status: 'draft' | 'active' | 'closed' | 'cancelled';
  party_id: string;
  party_name: string;
  project_name: string | null;
  start_date: string;
  end_date: string | null;
  amount_kobo: string;
  profit_kobo: string;
  share_bp: number;
  capital_treatment: 'equity' | 'liability' | null;
  loss_rule: string | null;
  terms: string | null;
  collateral: string | null;
  agreement_status: 'none' | 'to_sign' | 'signed';
  signing_method: 'electronic' | 'physical' | 'mixed' | null;
  agreement_ref: string | null;
  shariah_approved_by: string | null;
  shariah_reference: string | null;
  close_reason: string | null;
  created_by_name: string | null;
  approved_by_name: string | null;
  outstanding_kobo: string;
  asset_kobo: string;
  profit_owed_kobo: string;
  profit_left_kobo: string;
}
export interface ContractsData {
  contracts: ContractRow[];
  projects: Array<{ id: string; code: string; name: string }>;
}

export const PARTY_KIND_LABEL: Record<PartyRow['kind'], string> = {
  friend: 'Friend',
  relative: 'Relative',
  customer: 'Customer',
  business: 'Business',
  bank: 'Bank or finance house',
  organisation: 'Organisation',
  other: 'Other',
};
export const AGREEMENT_LABEL = {
  none: 'No written agreement yet',
  to_sign: 'Waiting to be signed',
  signed: 'Signed',
} as const;
export const SIGNING_LABEL = {
  electronic: 'Signed online',
  physical: 'Signed on paper',
  mixed: 'Some online, some on paper',
} as const;
export const TREATMENT_LABEL = {
  liability: 'Owed back to them',
  equity: 'A share in the business',
} as const;

/** Someone with money on either side of a contract that is settled by a guarantee, a pledge or a transfer. */
export interface ContractContact {
  id: string;
  name: string;
  owes_kobo: string;
  owed_kobo: string;
}
/** Rent or profit waiting to be paid: to them when they finance us, to us when we finance them. */
export const unpaidProfitLabel = (side: FinancingSide) =>
  side === 'received' ? 'Profit or rent owed to them' : 'Profit or rent due to us';

export const typeLabel = (type: string) => financingType(type)?.label ?? type;
export const sideRule = (type: string, side: FinancingSide) =>
  financingRule(type, side) as FinancingSideRule;
export const eventLabel = (type: string, side: FinancingSide, kind: string) =>
  kind === 'profit_shared'
    ? 'Share of profit'
    : kind === 'loss_shared'
      ? 'Share of loss'
      : (financingRule(type, side)?.events[kind]?.label ?? kind);
export const percent = (bp: number) => `${bp / 100}%`;
/** "12.5" gives 1250; anything that is not a percentage gives null. */
export const percentToBp = (v: string) =>
  /^\d{1,3}(\.\d{1,2})?$/.test(v.trim()) && Number(v) <= 100 ? Math.round(Number(v) * 100) : null;
