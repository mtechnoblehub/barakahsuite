import { randomUUID } from 'node:crypto';
import { ensureMapped, ensureQardStaffReceivable } from '../accounting/shared.js';
import type { PostingEngine } from '../core/ledger/posting.engine.js';
import type { Tx } from '../db/db.service.js';
import { changeFund, type Fund, fundKey, lockFund } from './fund-accounts.js';

/** The account a loan is held in: staff loans are repaid through payroll and have one of their own. */
export async function qardLent(tx: Tx, tenantId: string, staff: boolean) {
  if (staff) return { accountCode: await ensureQardStaffReceivable(tx, tenantId) };
  await ensureMapped(tx, tenantId, ['QARD_RECEIVABLE']);
  return { accountKey: 'QARD_RECEIVABLE' as const };
}

/** Who bears a loan that is not repaid: the organisation, or the people whose money was lent. */
export async function qardCost(tx: Tx, tenantId: string, fund: Fund | null) {
  if (fund?.treatment === 'agency') return fundKey(fund);
  await ensureMapped(tx, tenantId, ['QARD_IMPAIRMENT']);
  return 'QARD_IMPAIRMENT' as const;
}

/** Changes how much of a loan is not expected back: an expense now, or the loss of the people whose money it is. */
export async function setQardAllowance(
  tx: Tx,
  posting: PostingEngine,
  tenantId: string,
  userId: string,
  loan: { id: string; loan_no: string; fund_id: string | null; allowance_kobo: string },
  target: bigint,
  why: { date: string; reason: string },
): Promise<string | null> {
  const more = target - BigInt(loan.allowance_kobo);
  if (more === 0n) return null;
  const by = more > 0n ? more : -more;
  const fund = loan.fund_id ? await lockFund(tx, tenantId, loan.fund_id) : null;
  const id = randomUUID();
  const cost = await qardCost(tx, tenantId, fund);
  await ensureMapped(tx, tenantId, ['QARD_ALLOWANCE']);
  const { id: entryId } = await posting.post(tx, tenantId, {
    entryDate: why.date,
    sourceType: 'qard_hasan_allowance',
    sourceId: id,
    journalType: 'J40',
    currency: 'NGN',
    memo: `Qard Hasan ${loan.loan_no} not expected back: ${why.reason}`,
    postedBy: userId,
    lines: [
      { accountKey: more > 0n ? cost : 'QARD_ALLOWANCE', debit: by, fundId: fund?.id },
      { accountKey: more > 0n ? 'QARD_ALLOWANCE' : cost, credit: by, fundId: fund?.id },
    ],
  });
  await tx.query(`UPDATE qard_hasan_loans SET allowance_kobo = $2::bigint WHERE id = $1`, [
    loan.id,
    target.toString(),
  ]);
  await tx.query(
    `INSERT INTO qard_hasan_events (id, tenant_id, loan_id, kind, amount_kobo, event_date, reason, entry_id, created_by)
     VALUES ($1,$2,$3,'allowance',$4::bigint,$5::date,$6,$7,$8)`,
    [id, tenantId, loan.id, more.toString(), why.date, why.reason, entryId, userId],
  );
  if (fund)
    await changeFund(tx, tenantId, {
      fundId: fund.id,
      kind: 'qard_allowance',
      amount: -more,
      date: why.date,
      description: `${loan.loan_no}: ${why.reason}`,
      sourceId: id,
      entryId,
      userId,
    });
  return entryId;
}
