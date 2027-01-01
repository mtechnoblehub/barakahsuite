import { randomUUID } from 'node:crypto';
import type { AccountMappingKey } from '@barakah/contracts';
import { DomainError } from '../common/domain-error.js';
import { currentContext } from '../common/request-context.js';
import type { Tx } from '../db/db.service.js';
import { isControl } from '../platform/provisioning/chart-setup.js';
import { CLASSIC_TO_FRAMEWORK } from '../platform/provisioning/classic-chart.js';
import { DEFAULT_CHART, DEFAULT_MAPPINGS } from '../platform/provisioning/default-chart.js';

export const fail = (code: string, status: number, msg: string) =>
  new DomainError(code, status, msg);

export const lagosDate = (d: Date): string =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos' }).format(d);

export async function nextNumber(
  tx: Tx,
  tenantId: string,
  docType: string,
  defaultPrefix: string,
): Promise<string> {
  await tx.query(
    `INSERT INTO document_sequences (tenant_id, doc_type, scope, prefix) VALUES ($1,$2,'',$3) ON CONFLICT DO NOTHING`,
    [tenantId, docType, defaultPrefix],
  );
  const r = await tx.query(
    `UPDATE document_sequences SET next_value = next_value + 1 WHERE tenant_id=$1 AND doc_type=$2 AND scope='' RETURNING prefix, next_value - 1 AS n`,
    [tenantId, docType],
  );
  return `${r.rows[0].prefix}${String(r.rows[0].n).padStart(5, '0')}`;
}

/** The department a document is for: the one given, none when cleared, or what it was when left out. */
export async function resolveDepartment(
  tx: Tx,
  id: string | null | undefined,
  was: string | null,
): Promise<string | null> {
  if (id === undefined || id === was) return was;
  if (id && !(await tx.query(`SELECT 1 FROM departments WHERE id=$1 AND is_active`, [id])).rowCount)
    throw fail('DEPARTMENT_NOT_FOUND', 422, 'Department not found');
  return id;
}

export async function resolveBranch(tx: Tx, branchId?: string): Promise<string | null> {
  const ctx = currentContext();
  if (
    branchId &&
    !(await tx.query(`SELECT 1 FROM branches WHERE id=$1 AND is_active`, [branchId])).rowCount
  )
    throw fail('BRANCH_NOT_FOUND', 422, 'Branch not found');
  const id =
    branchId ??
    (ctx && ctx.branchScope !== 'all' && ctx.branchScope.length > 0
      ? ctx.branchScope[0]
      : ((await tx.query(`SELECT id FROM branches WHERE is_default`)).rows[0]?.id ?? null));
  if (id && ctx && ctx.branchScope !== 'all' && !ctx.branchScope.includes(id))
    throw fail('BRANCH_FORBIDDEN', 403, 'You do not work in that branch');
  return id;
}

export async function lockContact(
  tx: Tx,
  contactId: string,
  need: 'supplier' | 'customer' | 'any' = 'any',
) {
  const c = (await tx.query(`SELECT * FROM contacts WHERE id=$1 FOR UPDATE`, [contactId])).rows[0];
  if (!c) throw fail('CONTACT_NOT_FOUND', 404, 'Contact not found');
  if (need === 'supplier' && !c.is_supplier)
    throw fail('NOT_A_SUPPLIER', 422, 'This contact is not a supplier');
  if (need === 'customer' && !c.is_customer)
    throw fail('NOT_A_CUSTOMER', 422, 'This contact is not a customer');
  return c;
}

export async function bankCodeFor(
  tx: Tx,
  method: string,
  bankAccountId?: string,
): Promise<string | undefined> {
  if (!bankAccountId) return undefined;
  if (method === 'cash')
    throw fail('CASH_HAS_NO_BANK', 422, 'Cash does not go through a bank account');
  const b = (
    await tx.query(
      `SELECT a.code, b.is_active FROM bank_accounts b JOIN accounts a ON a.id = b.ledger_account_id AND a.tenant_id = b.tenant_id WHERE b.id=$1`,
      [bankAccountId],
    )
  ).rows[0];
  if (!b) throw fail('BANK_ACCOUNT_NOT_FOUND', 404, 'Bank account not found');
  if (!b.is_active)
    throw fail('BANK_ACCOUNT_INACTIVE', 422, 'That bank account is no longer in use');
  return b.code as string;
}

export async function ensureEmployeePayable(tx: Tx, tenantId: string): Promise<void> {
  if ((await tx.query(`SELECT 1 FROM account_mappings WHERE key='EMP_PAYABLE'`)).rowCount) return;
  await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`emp-payable:${tenantId}`]);
  if ((await tx.query(`SELECT 1 FROM account_mappings WHERE key='EMP_PAYABLE'`)).rowCount) return;
  let id = (
    await tx.query(
      `SELECT id FROM accounts WHERE subtype='reimbursements' OR code='2150' ORDER BY (subtype='reimbursements') DESC LIMIT 1`,
    )
  ).rows[0]?.id as string | undefined;
  if (!id) {
    const parent =
      (await tx.query(`SELECT id FROM accounts WHERE code='2000'`)).rows[0]?.id ?? null;
    id = randomUUID();
    await tx.query(
      `INSERT INTO accounts (id, tenant_id, code, name, type, subtype, parent_id, is_system, is_control) VALUES ($1,$2,'2150','Employee reimbursements payable','liability','reimbursements',$3,true,true)`,
      [id, tenantId, parent],
    );
  }
  await tx.query(
    `INSERT INTO account_mappings (tenant_id, key, account_id) VALUES ($1,'EMP_PAYABLE',$2)`,
    [tenantId, id],
  );
}

/**
 * Ensures a WHT Receivable asset account and WHT_RECEIVABLE mapping exist for the tenant on first use,
 * so withholding tax deducted by customers on sales invoices posts automatically with zero CoA setup.
 */
export async function ensureWhtReceivable(tx: Tx, tenantId: string): Promise<void> {
  if ((await tx.query(`SELECT 1 FROM account_mappings WHERE key='WHT_RECEIVABLE'`)).rowCount)
    return;
  await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`wht-receivable:${tenantId}`]);
  if ((await tx.query(`SELECT 1 FROM account_mappings WHERE key='WHT_RECEIVABLE'`)).rowCount)
    return;
  let id = (
    await tx.query(
      `SELECT id FROM accounts WHERE subtype='wht_receivable' OR (type='asset' AND (name ILIKE '%wht%receivable%' OR name ILIKE '%withholding%receivable%')) ORDER BY code LIMIT 1`,
    )
  ).rows[0]?.id as string | undefined;
  if (!id) {
    let code = '1160';
    for (let n = 1160; n < 1199; n++) {
      const taken = await tx.query(`SELECT 1 FROM accounts WHERE code=$1`, [String(n)]);
      if (!taken.rowCount) {
        code = String(n);
        break;
      }
    }
    const parent =
      (await tx.query(`SELECT id FROM accounts WHERE code='1000'`)).rows[0]?.id ?? null;
    id = randomUUID();
    await tx.query(
      `INSERT INTO accounts (id, tenant_id, code, name, type, subtype, parent_id, is_system)
       VALUES ($1,$2,$3,'Withholding tax receivable','asset','wht_receivable',$4,true)`,
      [id, tenantId, code, parent],
    );
  }
  await tx.query(
    `INSERT INTO account_mappings (tenant_id, key, account_id) VALUES ($1,'WHT_RECEIVABLE',$2) ON CONFLICT DO NOTHING`,
    [tenantId, id],
  );
}

/**
 * Ensures a Withholding VAT asset/credit account and VAT_WITHHELD mapping exist on first use,
 * tracking VAT withheld at source by customers (e.g. MDAs / oil & gas) and remitted directly to FIRS.
 */
export async function ensureVatWithheld(tx: Tx, tenantId: string): Promise<void> {
  if ((await tx.query(`SELECT 1 FROM account_mappings WHERE key='VAT_WITHHELD'`)).rowCount) return;
  await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`vat-withheld:${tenantId}`]);
  if ((await tx.query(`SELECT 1 FROM account_mappings WHERE key='VAT_WITHHELD'`)).rowCount) return;
  let id = (
    await tx.query(`SELECT id FROM accounts WHERE subtype='vat_withheld' ORDER BY code LIMIT 1`)
  ).rows[0]?.id as string | undefined;
  if (!id) {
    let code = '1165';
    for (let n = 1165; n < 1199; n++) {
      const taken = await tx.query(`SELECT 1 FROM accounts WHERE code=$1`, [String(n)]);
      if (!taken.rowCount) {
        code = String(n);
        break;
      }
    }
    const parent =
      (await tx.query(`SELECT id FROM accounts WHERE code='1000'`)).rows[0]?.id ?? null;
    id = randomUUID();
    await tx.query(
      `INSERT INTO accounts (id, tenant_id, code, name, type, subtype, parent_id, is_system)
       VALUES ($1,$2,$3,'Withholding VAT (withheld at source)','asset','vat_withheld',$4,true)`,
      [id, tenantId, code, parent],
    );
  }
  await tx.query(
    `INSERT INTO account_mappings (tenant_id, key, account_id) VALUES ($1,'VAT_WITHHELD',$2) ON CONFLICT DO NOTHING`,
    [tenantId, id],
  );
}

/**
 * The ledger account Qard Hasan loans to staff are held in, created on first use: payroll deductions that repay
 * them are credited here. Returns its code.
 */
export async function ensureQardStaffReceivable(tx: Tx, tenantId: string): Promise<string> {
  const found = (
    await tx.query(
      `SELECT code FROM accounts WHERE subtype='qard_staff_receivable' ORDER BY code LIMIT 1`,
    )
  ).rows[0]?.code as string | undefined;
  if (found) return found;
  await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`qard-staff:${tenantId}`]);
  const again = (
    await tx.query(
      `SELECT code FROM accounts WHERE subtype='qard_staff_receivable' ORDER BY code LIMIT 1`,
    )
  ).rows[0]?.code as string | undefined;
  if (again) return again;
  // 1250 by default; the next free code after it when a tenant already used 1250 for something else
  const used = new Set(
    (await tx.query(`SELECT code FROM accounts WHERE code BETWEEN '1250' AND '1299'`)).rows.map(
      (r) => r.code as string,
    ),
  );
  let code = 1250;
  while (used.has(String(code)) && code < 1299) code++;
  if (used.has(String(code)))
    throw fail(
      'NO_ACCOUNT_CODE',
      422,
      'No free account code for staff Qard Hasan loans (1250-1299)',
    );
  const parent = (await tx.query(`SELECT id FROM accounts WHERE code='1000'`)).rows[0]?.id ?? null;
  await tx.query(
    `INSERT INTO accounts (id, tenant_id, code, name, type, subtype, parent_id, is_system)
     VALUES ($1,$2,$3,'Qard Hasan loans to staff','asset','qard_staff_receivable',$4,true)`,
    [randomUUID(), tenantId, String(code), parent],
  );
  return String(code);
}

export async function costAccount(
  tx: Tx,
  accountId: string,
): Promise<{ id: string; code: string }> {
  const a = (
    await tx.query(`SELECT id, code, type, is_active FROM accounts WHERE id=$1`, [accountId])
  ).rows[0];
  if (!a) throw fail('ACCOUNT_NOT_FOUND', 422, 'Account not found');
  if (!a.is_active) throw fail('ACCOUNT_INACTIVE', 422, `Account ${a.code} is inactive`);
  if (a.type !== 'expense' && a.type !== 'asset')
    throw fail('INVALID_COST_ACCOUNT', 422, `Account ${a.code} is not an expense or asset account`);
  return { id: a.id, code: a.code };
}

export const likePattern = (text: string | undefined): string | null => {
  const t = text?.trim();
  return t ? `%${t.replace(/[\\%_]/g, '\\$&')}%` : null;
};

/**
 * The code and parent for a new bank account's own ledger account. The framework chart numbers them under the bank
 * account (1103.01, 1103.02); the classic chart uses its bank range (1111 to 1199).
 */
export async function nextBankCode(tx: Tx): Promise<{ code: string; parent: string | null }> {
  const framework =
    (await tx.query(`SELECT 1 FROM tenant_settings WHERE chart_version = 'framework_v1'`))
      .rowCount !== 0;
  const used = new Set(
    (await tx.query(`SELECT code FROM accounts WHERE code LIKE '11%'`)).rows.map(
      (r) => r.code as string,
    ),
  );
  const codes = framework
    ? Array.from({ length: 999 }, (_, n) => `1103.${String(n + 1).padStart(2, '0')}`)
    : Array.from({ length: 89 }, (_, n) => String(1111 + n));
  const code = codes.find((x) => !used.has(x));
  if (!code)
    throw fail('NO_FREE_ACCOUNT_CODE', 409, 'The account codes kept for banks are all in use');
  const parent =
    (await tx.query(`SELECT id FROM accounts WHERE code=$1`, [framework ? '1100' : '1000'])).rows[0]
      ?.id ?? null;
  return { code, parent };
}

/** Posting accounts that came after the classic chart, and the number a classic business's own is given from. */
export const LATER_MAPPINGS = {
  POS_SETTLEMENT: 1210,
  GATEWAY_SETTLEMENT: 1211,
  SUPPLIER_ADVANCES: 1212,
  SUPPLIER_REFUNDS: 1213,
  VIRTUAL_ACCOUNT: 1214,
  CUSTOMER_ADVANCES: 2160,
  CUSTOMER_REFUNDS: 2161,
  GOODS_RECEIVED: 2162,
  UNIDENTIFIED_RECEIPTS: 2163,
  WHT_PAYABLE: 2310,
  INCOME_TAX_PAYABLE: 2311,
  RETAINED_EARNINGS: 3250,
  PURCHASE_VARIANCE: 6550,
  PROCESSING_FEES: 6610,
  WAQF_CORPUS: 3310,
  WAQF_INCOME_FUND: 3340,
  FUND_UNRESTRICTED: 3341,
  FUND_ZAKAH: 3342,
  FUND_SADAQAH: 3320,
  FUND_QARD: 3330,
  AGENCY_ZAKAH: 2510,
  AGENCY_SADAQAH: 2511,
  AGENCY_WAQF: 2512,
  AGENCY_QARD: 2513,
  AGENCY_OTHER: 2514,
  ZAKAH_CASH: 1220,
  SADAQAH_CASH: 1221,
  QARD_CASH: 1222,
  WAQF_CASH: 1223,
  RESTRICTED_CASH: 1224,
  IN_KIND_ASSETS: 1225,
  WAQF_PROPERTY: 1750,
  WAQF_INVESTMENTS: 1751,
  WAQF_INCOME: 4150,
  WAQF_MAINTENANCE: 6720,
  WAQF_CONTRIBUTION: 6721,
  BENEFICIARY_DISTRIBUTION: 6722,
  SOCIAL_FINANCE_ADMIN: 6723,
  QARD_RECEIVABLE: 1226,
  QARD_ALLOWANCE: 1227,
  QARD_IMPAIRMENT: 6724,
  QARD_PAYABLE: 2710,
  OWNER_DRAWINGS: 3150,
  MUSHARAKAH_CAPITAL: 3260,
  MUDARABAH_CAPITAL: 3261,
  PARTNER_DISTRIBUTION: 3262,
  MURABAHA_PAYABLE: 2711,
  IJARAH_LIABILITY: 2712,
  ISTISNA_OBLIGATION: 2713,
  SALAM_OBLIGATION: 2714,
  MUDARABAH_OBLIGATION: 2715,
  MUSHARAKAH_OBLIGATION: 2716,
  FINANCIER_PROFIT: 2717,
  SUKUK_OBLIGATION: 2718,
  CLIENT_FUNDS: 2719,
  SUKUK_INVESTMENT: 1760,
  FUND_INVESTMENT: 1761,
  MUDARABAH_INVESTMENT: 1762,
  MUSHARAKAH_INVESTMENT: 1763,
  MURABAHA_RECEIVABLE: 1764,
  MURABAHA_GOODS: 1765,
  SALAM_ASSETS: 1766,
  ISTISNA_ASSETS: 1767,
  IJARAH_ASSETS: 1768,
  RIGHT_OF_USE: 1769,
  PREPAID_TAKAFUL: 1770,
  TAKAFUL_CLAIMS: 1771,
  MURABAHA_PROFIT: 4160,
  MUDARABAH_PROFIT: 4161,
  MUSHARAKAH_PROFIT: 4162,
  IJARAH_INCOME: 4163,
  WAKALA_FEES: 4164,
  ISTISNA_REVENUE: 4165,
  SALAM_SALES: 4166,
  INVESTMENT_INCOME: 4167,
  SUKUK_INCOME: 4168,
  IJARAH_COSTS: 6730,
  INVESTMENT_LOSS: 6731,
  MURABAHA_EXPENSE: 6732,
  FINANCIER_PROFIT_EXPENSE: 6733,
  FINANCING_COST: 6734,
  TAKAFUL_EXPENSE: 6735,
  CREDIT_LOSS_ALLOWANCE: 1772,
  RETENTION_RECEIVABLE: 1773,
  DISPUTE_RECEIVABLE: 1774,
  RETENTION_PAYABLE: 2720,
  RECEIVABLE_IMPAIRMENT: 6736,
  BAD_DEBT_EXPENSE: 6737,
  CHARGEBACK_LOSS: 6738,
  CASH_VARIANCE: 6739,
  COMMISSION_PAYABLE: 2721,
  SALES_COMMISSION: 6740,
  AGENT_COMMISSION: 6741,
  MARKETPLACE_SETTLEMENT: 1775,
  MARKETPLACE_FEES: 6742,
  MARKETPLACE_DELIVERY: 6743,
  AGENT_SALES_OWED: 2722,
  COMMISSION_INCOME: 4169,
  FX_GAIN: 4170,
  FX_LOSS: 6744,
  FX_OPEN_BALANCES: 1776,
  DIVIDEND_PAYABLE: 2740,
  SECURITY_DEPOSIT_RECEIVED: 2741,
  SECURITY_DEPOSIT_PAID: 1777,
  INVENTORY_ALLOWANCE: 1778,
  INVENTORY_WRITE_DOWN: 6725,
  EMPLOYEE_BENEFIT_PAYABLE: 2742,
  EMPLOYEE_BENEFIT_EXPENSE: 6726,
  COOP_REFUNDABLE: 2730,
  COOP_SAVINGS: 2731,
  COOP_AJO: 2732,
  COOP_WELFARE: 2733,
  COOP_SURPLUS_DUE: 2734,
  COOP_SHARES: 3270,
  COOP_SURPLUS: 3271,
  COOP_FEES: 4171,
  RENT_RECEIVABLE: 1779,
  INVESTMENT_INCOME_DUE: 1780,
  GUARANTEE_RECEIVABLE: 1781,
  PLEDGE_PAID: 1782,
  HAWALA_RECEIVABLE: 1783,
  GUARANTEE_OBLIGATION: 2743,
  GUARANTOR_OWED: 2744,
  PLEDGE_RECEIVED: 2745,
  HAWALA_PAYABLE: 2746,
  GUARANTEE_COST: 6745,
} satisfies Partial<Record<AccountMappingKey, number>>;
export type LaterMapping = keyof typeof LATER_MAPPINGS;

/** Fund accounts the classic chart already had, which only lacked a posting name. */
const CLASSIC_FUNDS: Partial<Record<LaterMapping, string>> = {
  WAQF_CORPUS: '3310',
  FUND_SADAQAH: '3320',
  FUND_QARD: '3330',
};

const TYPE_HEADER = {
  asset: '1000',
  liability: '2000',
  equity: '3000',
  income: '4000',
  expense: '6000',
} as const;

interface Numbered {
  id: string;
  code: string;
  name: string;
  type: string;
}

/**
 * An account of the framework in a business still on its old chart: the one already standing for it, or a new one, made
 * the first time something needs it. The old chart uses some of the same numbers for other things, so the number alone
 * never decides; `framework_code` does, and moving to the new chart puts the account where it belongs.
 */
async function onOldChart(tx: Tx, code: string): Promise<Numbered> {
  const def = DEFAULT_CHART.find((a) => a.code === code && !a.header);
  if (!def) throw fail('ACCOUNT_MISSING', 422, `There is no account ${code} in the chart`);
  const read = async (where: string, params: unknown[]) =>
    (
      await tx.query(
        `SELECT a.id, a.code, a.name, a.type FROM accounts a
          WHERE ${where} AND NOT COALESCE((a.flags->>'header')::boolean, false) LIMIT 1`,
        params,
      )
    ).rows[0] as Numbered | undefined;
  const known = await read(`a.framework_code = $1 AND a.is_active`, [code]);
  if (known) return known;
  const tenantId = (await tx.query(`SELECT tenant_id FROM tenant_settings`)).rows[0]
    .tenant_id as string;
  await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`later-mappings:${tenantId}`]);
  const keep = async (a: Numbered) => {
    await tx.query(
      `UPDATE accounts SET framework_code = $2, is_active = true, is_system = true, updated_at = now() WHERE id = $1`,
      [a.id, code],
    );
    // other parts of the app ask for the same account by its posting name
    const names = (Object.keys(DEFAULT_MAPPINGS) as AccountMappingKey[]).filter(
      (k) => DEFAULT_MAPPINGS[k] === code,
    );
    await tx.query(
      `INSERT INTO account_mappings (tenant_id, key, account_id) SELECT $1, k, $3 FROM unnest($2::text[]) AS k ON CONFLICT DO NOTHING`,
      [tenantId, names, a.id],
    );
    await tx.query(
      `UPDATE accounts SET is_control = true WHERE id = $1 AND EXISTS
         (SELECT 1 FROM account_mappings WHERE account_id = $1 AND key = ANY($2::text[]))`,
      [a.id, names.filter(isControl)],
    );
    return a;
  };
  const found =
    (await read(`a.framework_code = $1`, [code])) ??
    // added by hand, as the message used to ask
    (await read(`a.code = $1 AND a.type = $2 AND lower(btrim(a.name)) = lower($3)`, [
      code,
      def.type,
      def.name,
    ])) ??
    // the old chart's own account for the same thing
    (await read(`a.code = ANY($1::text[]) AND a.type = $2 AND a.framework_code IS NULL`, [
      Object.keys(CLASSIC_TO_FRAMEWORK).filter((k) => CLASSIC_TO_FRAMEWORK[k] === code),
      def.type,
    ]));
  if (found) return keep(found);
  const named = (Object.keys(LATER_MAPPINGS) as LaterMapping[]).find(
    (k) => DEFAULT_MAPPINGS[k] === code,
  );
  if (named) {
    await ensureMapped(tx, tenantId, [named]);
    const a = await read(
      `a.id = (SELECT account_id FROM account_mappings WHERE key = $1) AND a.framework_code IS NULL`,
      [named],
    );
    if (a) return keep(a);
  }
  const used = new Set(
    (
      await tx.query(`SELECT code FROM accounts WHERE code = $1 OR code LIKE $1 || '.%'`, [code])
    ).rows.map((r) => r.code as string),
  );
  let free = code;
  for (let n = 1; used.has(free); n++) free = `${code}.${String(n).padStart(2, '0')}`;
  const id = randomUUID();
  await tx.query(
    `INSERT INTO accounts (id, tenant_id, code, name, type, subtype, parent_id, is_system, is_contra)
     VALUES ($1,$2,$3,$4,$5,$6,(SELECT id FROM accounts WHERE code=$7 AND type=$5 AND subtype='header'),true,$8)`,
    [
      id,
      tenantId,
      free,
      def.name,
      def.type,
      def.subtype,
      TYPE_HEADER[def.type as 'asset'],
      def.contra ?? false,
    ],
  );
  return keep({ id, code: free, name: def.name, type: def.type });
}

/** Whether the business has the framework's chart, or is still on its old one. */
export const onFramework = async (tx: Tx): Promise<boolean> =>
  Boolean(
    (await tx.query(`SELECT 1 FROM tenant_settings WHERE chart_version = 'framework_v1'`)).rowCount,
  );

/** The account a posting always uses, by its number in the framework chart. */
export async function accountNumbered(tx: Tx, code: string): Promise<Numbered> {
  if (!(await onFramework(tx))) return onOldChart(tx, code);
  const r = (
    await tx.query(
      `SELECT a.id, a.code, a.name, a.type FROM accounts a
        WHERE a.code = $1 AND a.is_active AND NOT COALESCE((a.flags->>'header')::boolean, false)`,
      [code],
    )
  ).rows[0] as Numbered | undefined;
  const def = DEFAULT_CHART.find((a) => a.code === code);
  if (!r)
    throw fail(
      'ACCOUNT_MISSING',
      422,
      `This needs the account ${code}${def ? ` (${def.name})` : ''}, which is not in use in your chart of accounts. Activate it, then try again`,
    );
  return r;
}

/**
 * Makes sure these postings have an account, for a business set up before they existed: the framework's own account
 * where the business has it, otherwise a new one under the classic numbering.
 */
export async function ensureMapped(tx: Tx, tenantId: string, keys: LaterMapping[]): Promise<void> {
  const missing = async () => {
    const have = new Set(
      (
        await tx.query(`SELECT key FROM account_mappings WHERE key = ANY($1::text[])`, [keys])
      ).rows.map((r) => r.key as string),
    );
    return [...new Set(keys)].filter((k) => !have.has(k));
  };
  if (!(await missing()).length) return;
  await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`later-mappings:${tenantId}`]);
  const framework = Boolean(
    (await tx.query(`SELECT 1 FROM tenant_settings WHERE chart_version = 'framework_v1'`)).rowCount,
  );
  for (const key of await missing()) {
    const def = DEFAULT_CHART.find((a) => a.code === DEFAULT_MAPPINGS[key])!;
    let id = framework
      ? ((await tx.query(`SELECT id FROM accounts WHERE code=$1 AND type=$2`, [def.code, def.type]))
          .rows[0]?.id as string | undefined)
      : undefined;
    // every chart has had this one from the start; it only had no posting name
    if (!id && key === 'RETAINED_EARNINGS')
      id = (
        await tx.query(`SELECT id FROM accounts WHERE subtype='retained' ORDER BY code LIMIT 1`)
      ).rows[0]?.id as string | undefined;
    if (!id && !framework && CLASSIC_FUNDS[key])
      id = (
        await tx.query(`SELECT id FROM accounts WHERE code=$1 AND type='equity'`, [
          CLASSIC_FUNDS[key],
        ])
      ).rows[0]?.id as string | undefined;
    if (!id) {
      const start = LATER_MAPPINGS[key];
      const used = new Set(
        (
          await tx.query(`SELECT code FROM accounts WHERE code BETWEEN $1 AND $2`, [
            String(start),
            String(start + 80),
          ])
        ).rows.map((r) => r.code as string),
      );
      let code = start;
      while (used.has(String(code))) code++;
      const parent = TYPE_HEADER[def.type as 'asset'];
      id = randomUUID();
      await tx.query(
        `INSERT INTO accounts (id, tenant_id, code, name, type, subtype, parent_id, is_system, is_contra)
         VALUES ($1,$2,$3,$4,$5,$6,(SELECT id FROM accounts WHERE code=$7 AND type=$5 AND subtype='header'),true,$8)`,
        [id, tenantId, String(code), def.name, def.type, def.subtype, parent, def.contra ?? false],
      );
    }
    await tx.query(
      `UPDATE accounts SET is_active = true, is_system = true, is_control = is_control OR $2 WHERE id = $1`,
      [id, isControl(key)],
    );
    await tx.query(
      `INSERT INTO account_mappings (tenant_id, key, account_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
      [tenantId, key, id],
    );
  }
}

/** Ledger code of the account a posting name stands for. */
export async function mappedCode(tx: Tx, key: AccountMappingKey): Promise<string> {
  const r = (
    await tx.query(
      `SELECT a.code FROM account_mappings m JOIN accounts a ON a.id = m.account_id WHERE m.key=$1`,
      [key],
    )
  ).rows[0];
  if (!r) throw fail('ACCOUNT_NOT_MAPPED', 422, `No account is mapped for ${key}`);
  return r.code as string;
}

/** An amount as people read it, for messages. */
export const naira = (k: bigint) =>
  `₦${(k / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',')}.${(k % 100n).toString().padStart(2, '0')}`;
