import { Inject, Injectable } from '@nestjs/common';
import { DbService, type Tx } from '../db/db.service.js';
import { CUSTOMER_KEYS, SUPPLIER_KEYS } from './credits.js';
import { PurchasesService } from './purchases.service.js';
import { SalesService } from './sales.service.js';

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

/** Later than anything recorded, so both sides of a check count everything there is. */
const EVER = '9999-12-31';

/**
 * Does each register agree with the books? Customers, suppliers, stock, assets, payroll and money in transit are each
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

  async run(tenantId: string): Promise<{ checks: ControlCheck[]; differences: number }> {
    const receivables = await this.sales.ageing(tenantId, EVER);
    const payables = await this.purchases.ageing(tenantId, EVER);
    return this.db.forTenant(tenantId, async (tx) => {
      const one = async (sql: string) => BigInt((await tx.query(sql)).rows[0].v ?? 0);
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
      add(
        'receivables',
        'What customers owe, less credit held',
        await this.books(tx, CUSTOMER_KEYS),
        BigInt(receivables.totals.net),
        'Receivables ageing',
        '/accounting/reports?r=receivables-ageing',
      );
      add(
        'payables',
        'What is owed to suppliers, less credit held',
        -(await this.books(tx, SUPPLIER_KEYS)),
        BigInt(payables.totals.net),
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
          `SELECT SUM(purchase_cost) AS v FROM fixed_assets WHERE status IN ('active','under_maintenance')`,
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
          `SELECT SUM(amount) AS v FROM virtual_account_payments WHERE entry_id IS NOT NULL AND reversal_entry_id IS NULL AND receipt_id IS NULL`,
        ),
        'Virtual account payments not matched',
        '/banking',
      );
      return { checks, differences: checks.filter((c) => !c.agrees).length };
    });
  }
}
