import { Inject, Injectable } from '@nestjs/common';
import {
  type AccountMappingKey,
  FINANCING_TYPES,
  type FinancingSideRule,
  type FinancingTypeRule,
} from '@barakah/contracts';
import { currentContext } from '../common/request-context.js';
import { DbService, type Tx } from '../db/db.service.js';
import { CUSTOMER_KEYS, SUPPLIER_KEYS } from './credits.js';
import { COOP_BALANCES } from './cooperative.service.js';
import { PurchasesService } from './purchases.service.js';
import { SalesService } from './sales.service.js';
import { fail } from './shared.js';

export interface ControlCheck {
  key: string;
  label: string;
  /** what the general ledger says */
  ledger: string;
  /** what the register behind it adds up to */
  records: string;
  difference: string;
  agrees: boolean;
  source: string;
  href: string;
}

/** Accounts other things are recorded in too, so a contract's own total need not match them. */
const SHARED_ACCOUNTS: readonly AccountMappingKey[] = [
  'RIGHT_OF_USE',
  'PENSION_PAYABLE', // payroll's too: counted with it, under Pension to pay
  'PREPAID_TAKAFUL',
  'TAKAFUL_CLAIMS',
  'GUARANTEE_OBLIGATION',
  'GUARANTEE_RECEIVABLE',
  'GUARANTOR_OWED',
  'PLEDGE_RECEIVED',
  'PLEDGE_PAID',
  'HAWALA_PAYABLE',
  'HAWALA_RECEIVABLE',
];

/** Which posting names, and which kinds of contract, stand behind each check. */
function financingAccounts() {
  const group = () => ({ keys: [] as AccountMappingKey[], pairs: [] as string[] });
  const out = { received: group(), provided: group(), assets: group() };
  for (const [type, rule] of Object.entries(FINANCING_TYPES) as Array<[string, FinancingTypeRule]>)
    for (const side of ['received', 'provided'] as const) {
      const r: FinancingSideRule | undefined = rule[side];
      if (!r) continue;
      const put = (to: ReturnType<typeof group>, keys: AccountMappingKey[]) => {
        const own = keys.filter((k) => !SHARED_ACCOUNTS.includes(k));
        if (!own.length) return;
        to.keys.push(...own);
        to.pairs.push(`${type}:${side}`);
      };
      if (r.carry) put(out[side], typeof r.carry === 'object' ? Object.values(r.carry) : [r.carry]);
      if (r.asset) put(out.assets, [r.asset]);
    }
  return out;
}

/** Later than anything recorded, so both sides of a check count everything there is. */
const EVER = '9999-12-31';

/**
 * Does each register agree with the books? Customers, suppliers, stock, assets, payroll, money in transit and charity funds are each
 * added up from their own records and set beside the ledger. A difference is shown, never forced away.
 */
@Injectable()
export class ControlChecksService {
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(SalesService) private readonly sales: SalesService,
    @Inject(PurchasesService) private readonly purchases: PurchasesService,
  ) {}

  /** Debits less credits of the accounts these posting names use. */
  private async books(tx: Tx, keys: readonly string[], extraAccounts = 'NULL::uuid') {
    const r = await tx.query(
      `SELECT COALESCE(SUM(debit - credit), 0) AS net FROM journal_lines
        WHERE account_id IN (SELECT account_id FROM account_mappings WHERE key = ANY($1::text[]) UNION SELECT ${extraAccounts})`,
      [keys],
    );
    return BigInt(r.rows[0].net);
  }

  /** What investment pools hold in these accounts, less what another register already counts. */
  private async pools(tx: Tx, keys: readonly string[]) {
    const r = await tx.query(
      `SELECT COALESCE(SUM(p.carrying_kobo - COALESCE((SELECT SUM(m.amount_kobo) FROM investment_pool_movements m
                                                        WHERE m.pool_id = p.id AND m.kind = 'already_held'), 0)), 0) AS net
         FROM investment_pools p
        WHERE p.asset_account_id IN (SELECT account_id FROM account_mappings WHERE key = ANY($1::text[]))`,
      [keys],
    );
    return BigInt(r.rows[0].net);
  }

  async run(tenantId: string): Promise<{ checks: ControlCheck[]; differences: number }> {
    // Funds, loans and members belong to no branch, so one branch's books cannot be set beside them.
    const scope = currentContext()?.branchScope;
    if (scope && scope !== 'all')
      throw fail(
        'BRANCH_LIMITED',
        403,
        'These checks compare the books of the whole company. Choose all branches to see them',
      );
    const receivables = await this.sales.ageing(tenantId, EVER);
    const payables = await this.purchases.ageing(tenantId, EVER);
    return this.db.forTenant(tenantId, async (tx) => {
      const one = async (sql: string) => BigInt((await tx.query(sql)).rows[0]?.v ?? 0);
      const checks: ControlCheck[] = [];
      const add = (
        key: string,
        label: string,
        ledger: bigint,
        records: bigint,
        source: string,
        href: string,
      ) => {
        // a register never used has nothing to agree with
        if (ledger === 0n && records === 0n) return;
        checks.push({
          key,
          label,
          ledger: ledger.toString(),
          records: records.toString(),
          difference: (ledger - records).toString(),
          agrees: ledger === records,
          source,
          href,
        });
      };
      const unallocatedArOffset = await one(
        `SELECT COALESCE(SUM(
                  o.amount_kobo - COALESCE((SELECT SUM(a.amount) FROM allocations a WHERE a.source_type = 'ar_ap_offset' AND a.source_id = o.id), 0)
                ), 0) AS v
           FROM ar_ap_offsets o
          WHERE o.status = 'posted'`,
      );
      const unallocatedApOffset = await one(
        `SELECT COALESCE(SUM(
                  o.amount_kobo - COALESCE((SELECT SUM(a.amount) FROM payables_allocations a WHERE a.source_type = 'ar_ap_offset' AND a.source_id = o.id), 0)
                ), 0) AS v
           FROM ar_ap_offsets o
          WHERE o.status = 'posted'`,
      );
      // settled by a guarantee, a pledge or a transfer of debt, with no money from the customer or to the supplier
      const settledBy = (who: 'customer_id' | 'supplier_id') =>
        one(
          `SELECT SUM(CASE WHEN reverses_id IS NULL THEN amount_kobo ELSE -amount_kobo END) AS v FROM financing_events WHERE ${who} IS NOT NULL`,
        );
      add(
        'receivables',
        'What customers owe, less credit held',
        await this.books(tx, CUSTOMER_KEYS),
        BigInt(receivables.totals.net) - unallocatedArOffset - (await settledBy('customer_id')),
        'Receivables ageing',
        '/accounting/reports?r=receivables-ageing',
      );
      add(
        'exchange',
        'Exchange differences on unpaid invoices and bills',
        await this.books(tx, ['FX_OPEN_BALANCES']),
        await one(
          `SELECT (detail->>'open')::bigint AS v FROM fx_revaluations WHERE status = 'posted' ORDER BY as_of DESC LIMIT 1`,
        ),
        'The last revaluation',
        '/accounting/currencies',
      );
      add(
        'payables',
        'What is owed to suppliers, less credit held',
        -(await this.books(tx, SUPPLIER_KEYS)),
        BigInt(payables.totals.net) - unallocatedApOffset - (await settledBy('supplier_id')),
        'Payables ageing',
        '/accounting/reports?r=payables-ageing',
      );
      add(
        'inventory',
        'Stock',
        await this.books(tx, ['INVENTORY']),
        await one(`SELECT SUM(value) AS v FROM stock_balances`),
        'Value of stock in the stores',
        '/inventory',
      );
      add(
        'goods_received',
        'Goods received, not yet billed',
        -(await this.books(tx, ['GOODS_RECEIVED'])),
        await one(
          `SELECT SUM(g.value - g.billed_value) AS v FROM goods_receipt_stock g JOIN procurement_goods_receipts r ON r.id = g.receipt_id AND r.status = 'posted'`,
        ),
        'Goods received notes',
        '/procurement',
      );
      add(
        'assets',
        'Cost of property, equipment and intangibles',
        await this.books(
          tx,
          ['FIXED_ASSET_COST', 'INTANGIBLE_COST'],
          `asset_account_id FROM asset_categories WHERE asset_account_id IS NOT NULL`,
        ),
        await one(
          `SELECT COALESCE((SELECT SUM(purchase_cost + revaluation_kobo) FROM fixed_assets WHERE status IN ('active','under_maintenance')), 0)
                + COALESCE((SELECT SUM(r.amount_kobo) FROM asset_revaluations r
                             WHERE r.kind = 'revaluation_up' AND r.asset_id IS NULL AND r.reversed_at IS NULL AND (
                                   r.asset_account_id IN (SELECT asset_account_id FROM asset_categories WHERE asset_account_id IS NOT NULL)
                                OR r.asset_account_id IN (SELECT account_id FROM account_mappings WHERE key IN ('FIXED_ASSET_COST', 'INTANGIBLE_COST')))), 0) AS v`,
        ),
        'Asset register',
        '/assets',
      );
      add(
        'impairment',
        'Value written off assets',
        -(await one(
          `SELECT SUM(l.debit - l.credit) AS v FROM journal_lines l JOIN accounts a ON a.id = l.account_id
            WHERE (CASE WHEN EXISTS (SELECT 1 FROM tenant_settings WHERE chart_version = 'framework_v1') THEN a.code ELSE a.framework_code END) = '1513'`,
        )),
        await one(
          `SELECT COALESCE((SELECT SUM(impairment_kobo) FROM fixed_assets WHERE status IN ('active','under_maintenance')), 0)
                + COALESCE((SELECT SUM(amount_kobo) FROM asset_revaluations WHERE kind = 'impairment' AND asset_id IS NULL AND reversed_at IS NULL), 0) AS v`,
        ),
        'Asset register',
        '/assets',
      );
      add(
        'depreciation',
        'Accumulated depreciation and amortisation',
        -(await this.books(
          tx,
          ['ACCUM_DEPRECIATION', 'ACCUM_AMORTIZATION'],
          `accum_dep_account_id FROM asset_categories WHERE accum_dep_account_id IS NOT NULL`,
        )),
        await one(
          `SELECT SUM(accumulated_depreciation) AS v FROM fixed_assets WHERE status IN ('active','under_maintenance')`,
        ),
        'Asset register',
        '/assets',
      );
      add(
        'payroll',
        'Salaries to pay',
        -(await this.books(tx, ['SALARIES_PAYABLE'])),
        await one(`SELECT SUM(total_net) AS v FROM payroll_runs WHERE status = 'posted'`),
        'Payroll runs approved and not yet paid',
        '/payroll/runs',
      );
      // ------------------------------------------------ taxes: what the documents say, less what was paid over
      const PAID = (tax: string) =>
        `COALESCE((SELECT SUM(settled) FROM tax_payments WHERE tax = '${tax}' AND status = 'posted'), 0)`;
      // A person may correct a tax account with a journal. It is counted here, so only an unexplained difference shows.
      const BY_HAND = (key: string) =>
        `COALESCE((SELECT SUM(l.credit - l.debit) FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id
                    WHERE e.source_type = 'manual_journal' AND l.account_id = (SELECT account_id FROM account_mappings WHERE key = '${key}')), 0)`;
      const RUNS = (sum: string) =>
        `COALESCE((SELECT SUM(${sum}) FROM payroll_runs WHERE posting_journal_id IS NOT NULL AND status IN ('posted', 'paid')), 0)`;
      for (const [tax, key, label, records, source] of [
        [
          'vat',
          'VAT_OUTPUT',
          'VAT charged on sales, less VAT paid over',
          `COALESCE((SELECT SUM(vat_total) FROM sales_invoices WHERE status = 'issued' AND entry_id IS NOT NULL), 0)
           - COALESCE((SELECT SUM(vat_total) FROM credit_notes WHERE status = 'issued' AND entry_id IS NOT NULL), 0)
           + COALESCE((SELECT SUM(commission_vat) FROM marketplace_orders WHERE role = 'agent' AND returned = 0), 0)`,
          'Invoices, credit notes, VAT payments and journals',
        ],
        [
          'wht',
          'WHT_PAYABLE',
          'Withholding tax kept from payments',
          `COALESCE((SELECT SUM(wht_total) FROM supplier_payments WHERE status = 'posted'), 0)
           + COALESCE((SELECT SUM(wht) FROM commission_payments WHERE status = 'posted'), 0)
           + COALESCE((SELECT SUM(wht) FROM owner_entries WHERE status = 'posted'), 0)`,
          'Payments to suppliers, agents and owners, tax payments and journals',
        ],
        [
          'paye',
          'PAYE_PAYABLE',
          'PAYE to pay',
          RUNS('total_paye'),
          'Payroll runs, tax payments and journals',
        ],
        [
          'pension',
          'PENSION_PAYABLE',
          'Pension to pay',
          `${RUNS('total_pension_employee + total_pension_employer')}
           + COALESCE((SELECT SUM(e.carry_delta) FROM financing_events e JOIN financing_contracts f ON f.id = e.contract_id
                        WHERE f.type = 'non_interest_pension' AND f.side = 'received'), 0)`,
          'Payroll runs, pension contracts, pension payments and journals',
        ],
        [
          'nhf',
          'NHF_PAYABLE',
          'National Housing Fund to pay',
          RUNS('total_nhf'),
          'Payroll runs, tax payments and journals',
        ],
      ] as const)
        add(
          `tax_${tax}`,
          label,
          -(await this.books(tx, [key])),
          await one(`SELECT (${records}) - ${PAID(tax)} + ${BY_HAND(key)} AS v`),
          source,
          '/accounting/tax',
        );
      add(
        'tax_vat_input',
        'VAT paid to suppliers, not yet used',
        await this.books(tx, ['VAT_INPUT']),
        await one(
          `SELECT COALESCE((SELECT SUM(vat_total) FROM bills WHERE status = 'posted' AND entry_id IS NOT NULL), 0)
                - COALESCE((SELECT SUM(vat_total) FROM supplier_credit_notes WHERE status = 'issued' AND entry_id IS NOT NULL), 0)
                - COALESCE((SELECT SUM((credits->>'VAT_INPUT')::bigint) FROM tax_payments WHERE status = 'posted'), 0)
                - COALESCE((SELECT SUM(amount) FROM tax_refunds WHERE source = 'VAT_INPUT' AND status = 'posted'), 0)
                - ${BY_HAND('VAT_INPUT')} AS v`,
        ),
        'Bills, supplier credit notes, tax payments, refunds and journals',
        '/accounting/tax',
      );
      add(
        'settlement',
        'Card and online money not yet paid out',
        await this.books(tx, ['POS_SETTLEMENT', 'GATEWAY_SETTLEMENT']),
        await one(
          `SELECT SUM(amount) AS v FROM receipts WHERE settlement_channel IN ('pos','gateway') AND settlement_id IS NULL AND status = 'posted'`,
        ),
        'Receipts waiting for a payout',
        '/banking/settlements',
      );
      add(
        'unidentified',
        'Money received, sender not yet known',
        -(await this.books(tx, ['UNIDENTIFIED_RECEIPTS'])),
        await one(
          `SELECT COALESCE((SELECT SUM(amount) FROM virtual_account_payments WHERE entry_id IS NOT NULL AND reversal_entry_id IS NULL AND receipt_id IS NULL), 0)
                + COALESCE((SELECT SUM(surplus_held) FROM till_sessions), 0)
                + COALESCE((SELECT SUM(surplus_held) FROM petty_cash_counts), 0)
                + COALESCE((SELECT SUM(amount_kobo) FROM unidentified_receipts WHERE status = 'open'), 0) AS v`,
        ),
        'Open unidentified receipts in suspense, unmatched virtual-account payments, and extra cash in tills/petty cash',
        '/accounting/unidentified-receipts',
      );
      const ADJ = (plus: string, minus: string) =>
        `SELECT SUM(CASE WHEN kind = ANY('{${plus}}') THEN amount WHEN kind = ANY('{${minus}}') THEN -amount ELSE 0 END) AS v
           FROM document_adjustments WHERE status = 'posted'`;
      add(
        'bad_debt_allowance',
        'Set aside for customers who may not pay',
        -(await this.books(tx, ['CREDIT_LOSS_ALLOWANCE'])),
        (await one(ADJ('bad_debt_allowance', 'bad_debt_release'))) -
          (await one(
            `SELECT SUM(from_allowance) AS v FROM document_adjustments WHERE status = 'posted'`,
          )),
        'Bad debt records',
        '/accounting/bad-debts',
      );
      for (const [key, label, side, posting] of [
        [
          'retention_receivable',
          'Retention customers are holding',
          'invoice_id',
          'RETENTION_RECEIVABLE',
        ],
        ['retention_payable', 'Retention held from suppliers', 'bill_id', 'RETENTION_PAYABLE'],
      ] as const) {
        const net = await this.books(tx, [posting]);
        add(
          key,
          label,
          side === 'bill_id' ? -net : net,
          await one(`${ADJ('retention_held', 'retention_released')} AND ${side} IS NOT NULL`),
          'Retention records',
          '/accounting/retention',
        );
      }
      add(
        'disputes',
        'Card payments in dispute',
        await this.books(tx, ['DISPUTE_RECEIVABLE']),
        await one(ADJ('chargeback_opened', 'chargeback_won,chargeback_lost,chargeback_returned')),
        'Card disputes',
        '/banking/settlements',
      );
      add(
        'stock_written_down',
        'Stock written down to what it will bring in',
        -(await this.books(tx, ['INVENTORY_ALLOWANCE'])),
        await one(
          `SELECT COALESCE((SELECT SUM(change_kobo) FROM stock_write_downs WHERE reversed_at IS NULL), 0) + ${BY_HAND('INVENTORY_ALLOWANCE')} AS v`,
        ),
        'Stock reviews and journals',
        '/inventory/value',
      );
      add(
        'staff_benefits',
        'Leave and gratuity owed to staff',
        -(await this.books(tx, ['EMPLOYEE_BENEFIT_PAYABLE'])),
        await one(
          `SELECT COALESCE((SELECT SUM(change_kobo) FROM employee_benefit_runs WHERE reversed_at IS NULL), 0)
                - COALESCE((SELECT SUM(amount) FROM employee_benefit_payments WHERE reversed_at IS NULL), 0)
                + ${BY_HAND('EMPLOYEE_BENEFIT_PAYABLE')} AS v`,
        ),
        'Leave and gratuity records and journals',
        '/payroll/benefits',
      );
      for (const [dir, key, label] of [
        ['paid', 'SECURITY_DEPOSIT_PAID', 'Security deposits paid, to come back'],
        ['received', 'SECURITY_DEPOSIT_RECEIVED', 'Security deposits held, to give back'],
      ] as const) {
        const sign = dir === 'paid' ? 1n : -1n;
        const byHand = await one(`SELECT ${BY_HAND(key)} AS v`);
        add(
          `deposits_${dir}`,
          label,
          sign * (await this.books(tx, [key])),
          (await one(
            `SELECT SUM(amount - settled) AS v FROM security_deposits WHERE status = 'posted' AND direction = '${dir}'`,
          )) -
            sign * byHand,
          'Deposit records and journals',
          '/accounting/deposits',
        );
      }
      add(
        'marketplace',
        'Marketplace money not yet paid out',
        await this.books(tx, ['MARKETPLACE_SETTLEMENT']),
        await one(`SELECT SUM(amount) AS v FROM marketplace_movements WHERE payout_id IS NULL`),
        'Marketplace orders',
        '/accounting/marketplaces',
      );
      add(
        'marketplace_owners',
        'Owed to owners of goods sold for them',
        -(await this.books(tx, ['AGENT_SALES_OWED'])),
        await one(
          `SELECT COALESCE((SELECT SUM(owner_amount) FROM marketplace_movements), 0)
                - COALESCE((SELECT SUM(amount) FROM marketplace_owner_payments WHERE status = 'posted'), 0) AS v`,
        ),
        'Marketplace orders',
        '/accounting/marketplaces',
      );
      add(
        'commission',
        'Commission to pay',
        -(await this.books(tx, ['COMMISSION_PAYABLE'])),
        await one(
          `SELECT COALESCE((SELECT SUM(l.amount) FROM commission_lines l JOIN commission_runs r ON r.id = l.run_id AND r.status = 'posted'), 0)
                - COALESCE((SELECT SUM(amount) FROM commission_payments WHERE status = 'posted'), 0) AS v`,
        ),
        'Commission records',
        '/accounting/commission',
      );
      const coop = async (pots: string) =>
        one(`SELECT SUM(${pots}) AS v FROM (${COOP_BALANCES}) x`);
      const refundable = (await tx.query(`SELECT shares_refundable AS r FROM coop_settings`))
        .rows[0]?.r as boolean | undefined;
      for (const [key, label, posting, pots] of [
        [
          'coop_refundable',
          'Members’ refundable money',
          'COOP_REFUNDABLE',
          refundable ? 'shares + contributions' : 'contributions',
        ],
        ['coop_savings', 'Members’ savings', 'COOP_SAVINGS', 'savings'],
        ['coop_ajo', 'Ajo/Esusu money held', 'COOP_AJO', 'ajo'],
        ['coop_welfare', 'Members’ welfare money', 'COOP_WELFARE', 'welfare'],
        ['coop_surplus', 'Surplus to pay members', 'COOP_SURPLUS_DUE', 'surplus'],
        ['coop_shares', 'Members’ shares', 'COOP_SHARES', refundable ? '0' : 'shares'],
      ] as const)
        add(
          key,
          label,
          -(await this.books(tx, [posting])),
          await coop(pots),
          'Cooperative members',
          '/accounting/cooperative',
        );
      // ------------------------------------------------ funds, Zakah, Waqf and Qard Hasan
      const FUND_LEDGER = (own: string, keys: string) =>
        `SELECT COALESCE(SUM(jl.credit - jl.debit), 0) AS v FROM journal_lines jl
           JOIN islamic_funds f ON f.id = jl.fund_id AND f.posting = 'dedicated' AND (f.fund_type = 'waqf' AND f.treatment = 'own') = ${own}
           JOIN accounts a ON a.id = jl.account_id
          WHERE a.id IN (SELECT account_id FROM account_mappings WHERE key IN (${keys})) `;
      const RESULT = `OR a.type IN ('income', 'expense')`;
      add(
        'funds',
        'Charity funds, and money held for others',
        await one(
          `${FUND_LEDGER('false', `'FUND_RESTRICTED_NET','FUND_UNRESTRICTED','FUND_ZAKAH','FUND_SADAQAH','FUND_QARD','AGENCY_ZAKAH','AGENCY_SADAQAH','AGENCY_WAQF','AGENCY_QARD','AGENCY_OTHER'`)} ${RESULT}`,
        ),
        await one(
          `SELECT SUM(current_balance_kobo) AS v FROM islamic_funds WHERE posting = 'dedicated' AND NOT (fund_type = 'waqf' AND treatment = 'own')`,
        ),
        'Fund balances',
        '/halal-finance/fund-accounts',
      );
      add(
        'waqf_capital',
        'Waqf capital',
        -(await this.books(tx, ['WAQF_CORPUS'])),
        await one(
          `SELECT SUM(current_balance_kobo) AS v FROM islamic_funds WHERE posting = 'dedicated' AND fund_type = 'waqf' AND treatment = 'own'`,
        ),
        'Waqf funds',
        '/halal-finance/fund-accounts',
      );
      add(
        'waqf_income',
        'Waqf income not yet spent',
        await one(`${FUND_LEDGER('true', `'WAQF_INCOME_FUND'`)} ${RESULT}`),
        await one(
          `SELECT SUM(CASE WHEN t.txn_type = 'income' THEN t.amount_kobo ELSE -t.amount_kobo END) AS v
             FROM waqf_transactions t JOIN waqf_assets w ON w.id = t.waqf_asset_id JOIN islamic_funds f ON f.id = w.fund_id AND f.treatment = 'own'
            WHERE t.entry_id IS NOT NULL AND t.txn_type IN ('income', 'expense', 'distribution')`,
        ),
        'Waqf register',
        '/halal-finance/waqf',
      );
      add(
        'waqf_assets',
        'Waqf property and investments',
        await this.books(tx, ['WAQF_PROPERTY', 'WAQF_INVESTMENTS']),
        await one(`SELECT SUM(book_value_kobo) AS v FROM waqf_assets`),
        'Waqf register',
        '/halal-finance/waqf',
      );
      add(
        'donated_goods',
        'Donated goods not yet given out',
        await this.books(tx, ['IN_KIND_ASSETS']),
        await one(
          `SELECT COALESCE((SELECT SUM(d.amount_kobo) FROM islamic_donations d JOIN islamic_funds f ON f.id = d.fund_id AND f.posting = 'dedicated' WHERE d.method = 'in_kind'), 0)
                - COALESCE((SELECT SUM(d.amount_kobo) FROM islamic_disbursements d JOIN islamic_funds f ON f.id = d.fund_id AND f.posting = 'dedicated' WHERE d.method = 'in_kind' AND d.status = 'paid'), 0)
                - COALESCE((SELECT SUM(value_kobo) FROM foundation_item_issues), 0) AS v`,
        ),
        'Donations and items given out',
        '/halal-finance/fund-accounts',
      );
      add(
        'zakah',
        'Zakah to pay',
        -(await this.books(tx, ['ZAKAH_PAYABLE'])),
        await one(
          `SELECT SUM(zakah_due_kobo - paid_kobo) AS v FROM zakah_assessments WHERE accrual_entry_id IS NOT NULL`,
        ),
        'Zakah assessments',
        '/halal-finance/zakah',
      );
      add(
        'purification',
        'Income held to be purified',
        -(await this.books(
          tx,
          ['NON_COMPLIANT_INCOME'],
          `id FROM accounts WHERE (CASE WHEN EXISTS (SELECT 1 FROM tenant_settings WHERE chart_version = 'framework_v1') THEN code ELSE framework_code END) = '2408'`,
        )),
        await one(
          `SELECT SUM(CASE WHEN direction IN ('inflow', 'designation') THEN amount_kobo ELSE -amount_kobo END) AS v FROM purification_entries WHERE journal_entry_id IS NOT NULL AND status = 'posted'`,
        ),
        'Purification entries',
        '/halal-finance/overview',
      );
      add(
        'qard_lent',
        'Qard Hasan lent',
        await this.books(
          tx,
          ['QARD_RECEIVABLE'],
          `id FROM accounts WHERE subtype = 'qard_staff_receivable'`,
        ),
        await one(
          `SELECT SUM(principal_kobo - repaid_kobo - waived_kobo) AS v FROM qard_hasan_loans WHERE entry_id IS NOT NULL`,
        ),
        'Qard Hasan loans',
        '/halal-finance/qard-hasan',
      );
      add(
        'qard_allowance',
        'Qard Hasan not expected back',
        -(await this.books(tx, ['QARD_ALLOWANCE'])),
        await one(`SELECT SUM(allowance_kobo) AS v FROM qard_hasan_loans`),
        'Qard Hasan loans',
        '/halal-finance/qard-hasan',
      );
      add(
        'qard_received',
        'Qard Hasan to repay',
        -(await this.books(tx, ['QARD_PAYABLE'])),
        await one(`SELECT SUM(principal_kobo - repaid_kobo - waived_kobo) AS v FROM qard_received`),
        'Qard Hasan received',
        '/halal-finance/qard-hasan',
      );
      // ------------------------------------------------ financiers and Islamic contracts
      const F = financingAccounts();
      const events = async (delta: string, pairs: readonly string[]) =>
        BigInt(
          (
            await tx.query(
              `SELECT COALESCE(SUM(e.${delta}), 0) AS v FROM financing_events e JOIN financing_contracts f ON f.id = e.contract_id
                WHERE f.type || ':' || f.side = ANY($1::text[])`,
              [pairs],
            )
          ).rows[0].v,
        );
      const CONTRACTS = '/halal-finance/financing';
      const leaseLiabilities = await one(
        `SELECT COALESCE(SUM(carrying_liability_kobo), 0) AS v FROM lease_contracts WHERE status NOT IN ('terminated', 'reversed')`,
      );
      add(
        'financing_received',
        'Capital and debts to financiers',
        -(await this.books(tx, F.received.keys)),
        (await events('carry_delta', F.received.pairs)) + leaseLiabilities,
        'Islamic contracts',
        CONTRACTS,
      );
      add(
        'financing_provided',
        'Money placed or owed to us under Islamic contracts',
        await this.books(tx, F.provided.keys),
        (await events('carry_delta', F.provided.pairs)) + (await this.pools(tx, F.provided.keys)),
        'Islamic contracts and investment pools',
        CONTRACTS,
      );
      add(
        'financing_assets',
        'Goods and assets held for Islamic contracts',
        await this.books(tx, F.assets.keys),
        (await events('asset_delta', F.assets.pairs)) + (await this.pools(tx, F.assets.keys)),
        'Islamic contracts and investment pools',
        CONTRACTS,
      );
      add(
        'financier_profit',
        'Profit owed to financiers',
        -(await this.books(tx, ['FINANCIER_PROFIT'])),
        await one(
          `SELECT SUM(e.profit_delta) AS v FROM financing_events e JOIN financing_contracts f ON f.id = e.contract_id WHERE f.side = 'received'`,
        ),
        'Islamic contracts',
        CONTRACTS,
      );
      return { checks, differences: checks.filter((c) => !c.agrees).length };
    });
  }
}
