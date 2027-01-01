import type { FundTreatment, IslamicFundType, JournalType } from '@barakah/contracts';
import { bankCodeFor, ensureMapped, fail, type LaterMapping } from '../accounting/shared.js';
import type { PostingRequest } from '../core/ledger/domain/posting.js';
import type { Tx } from '../db/db.service.js';

type Line = PostingRequest['lines'][number];
type Side = Pick<Line, 'accountKey' | 'accountCode'>;

/**
 * Where a fund's money is held in the books. Money an organisation holds for others is a liability; its own funds are
 * part of its equity. One fund has one treatment, so the same money can never be counted as both.
 */
export interface Fund {
  id: string;
  name: string;
  fund_type: IslamicFundType;
  restricted: boolean;
  treatment: FundTreatment;
  /** 'shared': made before funds had accounts of their own, and still posting to the one shared account */
  posting: 'shared' | 'dedicated';
  bank_account_id: string | null;
  bank_code: string | null;
  current_balance_kobo: string;
}

export const FUND_JOURNAL: Record<IslamicFundType, JournalType> = {
  zakah: 'J32',
  waqf: 'J33',
  sadaqah: 'J34',
  grant: 'J35',
  qard_hasan: 'J31',
  general_donation: 'J41',
  commercial: 'J41',
  owner_capital: 'J26',
  financier: 'J28',
  mudarabah: 'J28',
  musharakah: 'J28',
  cooperative: 'J36',
  welfare: 'J41',
  project: 'J41',
};

type FundShape = Pick<Fund, 'fund_type' | 'restricted' | 'treatment' | 'posting'>;

/** The account that says how much a fund holds. */
export function fundKey(f: FundShape): LaterMapping | 'FUND_RESTRICTED_NET' {
  if (f.posting === 'shared') return 'FUND_RESTRICTED_NET';
  if (f.treatment === 'agency') {
    if (f.fund_type === 'zakah') return 'AGENCY_ZAKAH';
    if (f.fund_type === 'sadaqah') return 'AGENCY_SADAQAH';
    if (f.fund_type === 'waqf') return 'AGENCY_WAQF';
    if (f.fund_type === 'qard_hasan') return 'AGENCY_QARD';
    return 'AGENCY_OTHER';
  }
  if (f.fund_type === 'zakah') return 'FUND_ZAKAH';
  if (f.fund_type === 'waqf') return 'WAQF_CORPUS';
  if (f.fund_type === 'qard_hasan') return 'FUND_QARD';
  if (!f.restricted) return 'FUND_UNRESTRICTED';
  return f.fund_type === 'sadaqah' ? 'FUND_SADAQAH' : 'FUND_RESTRICTED_NET';
}

/** Where a fund's result goes when a year is closed. Waqf income stays apart from Waqf capital. */
export const fundResultKey = (f: FundShape): LaterMapping | 'FUND_RESTRICTED_NET' =>
  f.posting === 'dedicated' && f.treatment === 'own' && f.fund_type === 'waqf'
    ? 'WAQF_INCOME_FUND'
    : fundKey(f);

/** The account kept for a fund's money when it has no bank account of its own; none for unrestricted funds. */
export function keptApartKey(f: FundShape): LaterMapping | null {
  if (f.posting === 'shared') return null;
  if (f.fund_type === 'zakah') return 'ZAKAH_CASH';
  if (f.fund_type === 'waqf') return 'WAQF_CASH';
  if (f.fund_type === 'qard_hasan') return 'QARD_CASH';
  if (!f.restricted && f.treatment === 'own') return null;
  return f.fund_type === 'sadaqah' ? 'SADAQAH_CASH' : 'RESTRICTED_CASH';
}

const FUND_COLUMNS = `f.id, f.name, f.fund_type, f.restricted, f.treatment, f.posting, f.bank_account_id, a.code AS bank_code, f.current_balance_kobo::text`;
const FUND_FROM = `islamic_funds f
  LEFT JOIN bank_accounts b ON b.id = f.bank_account_id AND b.tenant_id = f.tenant_id
  LEFT JOIN accounts a ON a.id = b.ledger_account_id AND a.tenant_id = b.tenant_id`;

/** The fund, locked so its balance cannot change underneath the caller, with its accounts ready to post to. */
export async function lockFund(tx: Tx, tenantId: string, id: string): Promise<Fund> {
  const f = (
    await tx.query(`SELECT ${FUND_COLUMNS} FROM ${FUND_FROM} WHERE f.id = $1 FOR UPDATE OF f`, [id])
  ).rows[0] as Fund | undefined;
  if (!f) throw fail('NOT_FOUND', 404, 'Fund not found.');
  await readyFund(tx, tenantId, f);
  return f;
}

export async function readyFund(tx: Tx, tenantId: string, f: FundShape): Promise<void> {
  const keys = [fundKey(f), keptApartKey(f)].filter(
    (k): k is LaterMapping => k !== null && k !== 'FUND_RESTRICTED_NET',
  );
  if (keys.length) await ensureMapped(tx, tenantId, keys);
}

export const methodKey = (method: string): 'CASH' | 'BANK_DEFAULT' =>
  method === 'cash' ? 'CASH' : 'BANK_DEFAULT';

/** The account the fund's money comes into and goes out of. */
export function fundMoney(f: Fund, method = 'bank_transfer'): Side {
  if (f.bank_code) return { accountCode: f.bank_code };
  const apart = keptApartKey(f);
  return { accountKey: apart ?? methodKey(method) } as Side;
}

/** The business's own money: a chosen bank account, the usual bank, or cash. */
export async function ownMoney(tx: Tx, method: string, bankAccountId?: string): Promise<Side> {
  const code = await bankCodeFor(tx, method, bankAccountId);
  return code ? { accountCode: code } : { accountKey: methodKey(method) };
}

/** Changes what a fund holds, and keeps a record of why. The journal entry is the caller's. */
export async function changeFund(
  tx: Tx,
  tenantId: string,
  c: {
    fundId: string;
    kind: string;
    amount: bigint;
    date: string;
    description: string;
    sourceId: string;
    entryId: string | null;
    userId: string;
  },
): Promise<void> {
  if (c.amount === 0n) return;
  const r = await tx.query(
    `UPDATE islamic_funds SET current_balance_kobo = current_balance_kobo + $2::bigint, updated_at = now()
      WHERE id = $1 AND current_balance_kobo + $2::bigint >= 0`,
    [c.fundId, c.amount.toString()],
  );
  if (!r.rowCount)
    throw fail('INSUFFICIENT_FUND_BALANCE', 409, 'This is more than the fund holds.');
  await tx.query(
    `INSERT INTO islamic_fund_entries (tenant_id, fund_id, kind, amount_kobo, entry_date, description, source_id, entry_id, created_by)
     VALUES ($1,$2,$3,$4::bigint,$5::date,$6,$7,$8,$9)`,
    [
      tenantId,
      c.fundId,
      c.kind,
      c.amount.toString(),
      c.date,
      c.description,
      c.sourceId,
      c.entryId,
      c.userId,
    ],
  );
}

export interface FundPosition {
  balance: bigint;
  /** donated goods, at the value given to them */
  inKind: bigint;
  /** Qard Hasan lent from the fund, less what is not expected back */
  lent: bigint;
  /** Waqf assets, at what the books carry them at */
  assets: bigint;
  /** what is left as money */
  cash: bigint;
}

/** What a fund is made of. Only `cash` can be paid out. */
export async function fundPosition(tx: Tx, fundId: string): Promise<FundPosition> {
  const r = (
    await tx.query(
      `SELECT f.current_balance_kobo::text AS balance,
              GREATEST(0, COALESCE((SELECT SUM(amount_kobo) FROM islamic_donations WHERE fund_id = f.id AND method = 'in_kind'), 0)
                - COALESCE((SELECT SUM(amount_kobo) FROM islamic_disbursements WHERE fund_id = f.id AND method = 'in_kind' AND status = 'paid'), 0)
                - COALESCE((SELECT SUM(value_kobo) FROM foundation_item_issues WHERE fund_id = f.id), 0))::text AS in_kind,
              COALESCE((SELECT SUM(principal_kobo - repaid_kobo - waived_kobo - allowance_kobo) FROM qard_hasan_loans
                         WHERE fund_id = f.id AND entry_id IS NOT NULL), 0)::text AS lent,
              COALESCE((SELECT SUM(book_value_kobo) FROM waqf_assets WHERE fund_id = f.id), 0)::text AS assets
         FROM islamic_funds f WHERE f.id = $1`,
      [fundId],
    )
  ).rows[0];
  const [balance, inKind, lent, assets] = [r.balance, r.in_kind, r.lent, r.assets].map((v) =>
    BigInt(v),
  ) as [bigint, bigint, bigint, bigint];
  return { balance, inKind, lent, assets, cash: balance - inKind - lent - assets };
}

/** Waqf income of a fund that is in the books and has not been spent. */
export async function waqfIncomeLeft(tx: Tx, fundId: string): Promise<bigint> {
  const r = await tx.query(
    `SELECT COALESCE(SUM(CASE WHEN t.txn_type = 'income' THEN t.amount_kobo ELSE -t.amount_kobo END), 0)::text AS v
       FROM waqf_transactions t JOIN waqf_assets w ON w.id = t.waqf_asset_id
      WHERE w.fund_id = $1 AND t.entry_id IS NOT NULL AND t.txn_type IN ('income', 'expense', 'distribution')`,
    [fundId],
  );
  return BigInt(r.rows[0].v);
}
