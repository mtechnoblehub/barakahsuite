import type { Tx } from '../db/db.service.js';
import { fundPosition } from './fund-accounts.js';
import { fundAvailability, type FundAvailability } from './foundation-logic.js';

/** The money a fund has to spend and what is reserved for programmes, read inside the caller's transaction. */
export async function loadFundAvailability(tx: Tx, fundId: string): Promise<FundAvailability> {
  const { cash } = await fundPosition(tx, fundId);
  const lines = await tx.query<{ project_id: string; allocated: string; spent: string }>(
    `SELECT a.project_id, SUM(a.amount_kobo)::text AS allocated,
            COALESCE((SELECT SUM(d.amount_kobo) FROM islamic_disbursements d
                       WHERE d.fund_id = $1 AND d.project_id = a.project_id AND d.status = 'paid'), 0)::text AS spent
       FROM islamic_fund_allocations a
      WHERE a.fund_id = $1
      GROUP BY a.project_id`,
    [fundId],
  );
  return fundAvailability(
    cash > 0n ? cash : 0n,
    lines.rows.map((r) => ({
      projectId: r.project_id,
      allocatedKobo: BigInt(r.allocated),
      spentKobo: BigInt(r.spent),
    })),
  );
}
