import type { PoolClient } from 'pg';

type PTx = Pick<PoolClient, 'query'>;
export interface PartnerBalances {
  pendingKobo: string;
  availableKobo: string;
  reservedKobo: string;
  paidKobo: string;
  totalEarnedKobo: string;
}

type Bucket = 'pending' | 'available' | 'reserved' | 'paid';

export interface LedgerActor {
  type: 'system' | 'partner' | 'staff';
  id: string | null;
}

/** One movement in a partner's ledger. A move between buckets is written as two of them that cancel out. */
export async function writeLedger(
  tx: PTx,
  partnerId: string,
  e: {
    type: 'accrual' | 'reversal' | 'settlement' | 'reservation' | 'payout' | 'release';
    amounts: Array<[Bucket, bigint]>;
    reference: string;
    actor: LedgerActor;
    notes: string | null;
    level?: number | null;
    tenantId?: string | null;
    paymentId?: string | null;
    commissionId?: string | null;
    payoutId?: string | null;
  },
): Promise<void> {
  for (const [bucket, amount] of e.amounts)
    await tx.query(
      `INSERT INTO partner_commission_ledger (
         partner_id, entry_type, bucket, amount_kobo, level, tenant_id, payment_id, commission_id, payout_id,
         reference, actor_type, actor_id, notes
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [
        partnerId,
        e.type,
        bucket,
        amount.toString(),
        e.level ?? null,
        e.tenantId ?? null,
        e.paymentId ?? null,
        e.commissionId ?? null,
        e.payoutId ?? null,
        e.reference,
        e.actor.type,
        e.actor.id,
        e.notes,
      ],
    );
}

const short = (id: string) => id.slice(0, 8).toUpperCase();

/** Sets money aside for a payout, so it cannot be asked for twice. */
export const reservePayout = (
  tx: PTx,
  p: { partnerId: string; payoutId: string; amount: bigint; actor: LedgerActor; notes: string },
) =>
  writeLedger(tx, p.partnerId, {
    type: 'reservation',
    amounts: [
      ['available', -p.amount],
      ['reserved', p.amount],
    ],
    payoutId: p.payoutId,
    reference: `RSV-${short(p.payoutId)}`,
    actor: p.actor,
    notes: p.notes,
  });

/** Takes one commission back, from wherever it has got to. */
export const reverseCommission = (
  tx: PTx,
  c: {
    id: string;
    partnerId: string;
    tenantId: string;
    paymentId: string | null;
    amount: bigint;
    status: string;
    level: number;
  },
  actor: LedgerActor,
  reason: string,
) =>
  writeLedger(tx, c.partnerId, {
    type: 'reversal',
    amounts: [[c.status === 'pending' ? 'pending' : 'available', -c.amount]],
    level: c.level,
    tenantId: c.tenantId,
    paymentId: c.paymentId,
    commissionId: c.id,
    reference: `REV-${short(c.id)}`,
    actor,
    notes: reason,
  });

/**
 * A partner's balances, from the ledger. A partner with no ledger rows at all is read from the commission and
 * payout records instead.
 */
export async function partnerBalances(tx: PTx, partnerId: string): Promise<PartnerBalances> {
  const { rows } = await tx.query<{
    has_ledger: boolean;
    pending_kobo: string;
    available_kobo: string;
    reserved_kobo: string;
    paid_kobo: string;
    total_earned_kobo: string;
  }>(
    `SELECT
       EXISTS(SELECT 1 FROM partner_commission_ledger WHERE partner_id = $1) AS has_ledger,
       COALESCE(SUM(amount_kobo) FILTER (WHERE bucket = 'pending'), 0)::text   AS pending_kobo,
       COALESCE(SUM(amount_kobo) FILTER (WHERE bucket = 'available'), 0)::text AS available_kobo,
       COALESCE(SUM(amount_kobo) FILTER (WHERE bucket = 'reserved'), 0)::text  AS reserved_kobo,
       COALESCE(SUM(amount_kobo) FILTER (WHERE bucket = 'paid'), 0)::text      AS paid_kobo,
       COALESCE(SUM(amount_kobo) FILTER (WHERE entry_type IN ('accrual', 'reversal', 'bonus')), 0)::text AS total_earned_kobo
     FROM partner_commission_ledger
     WHERE partner_id = $1`,
    [partnerId],
  );
  const l = rows[0];
  if (l?.has_ledger) {
    return {
      pendingKobo: (BigInt(l.pending_kobo) > 0n ? BigInt(l.pending_kobo) : 0n).toString(),
      availableKobo: (BigInt(l.available_kobo) > 0n ? BigInt(l.available_kobo) : 0n).toString(),
      reservedKobo: (BigInt(l.reserved_kobo) > 0n ? BigInt(l.reserved_kobo) : 0n).toString(),
      paidKobo: (BigInt(l.paid_kobo) > 0n ? BigInt(l.paid_kobo) : 0n).toString(),
      totalEarnedKobo: (BigInt(l.total_earned_kobo) > 0n
        ? BigInt(l.total_earned_kobo)
        : 0n
      ).toString(),
    };
  }

  // Legacy fallback from agent_commissions + agent_payouts
  const leg = (
    await tx.query<{
      pending_kobo: string;
      approved_kobo: string;
      total_earned_kobo: string;
      reserved_kobo: string;
      paid_kobo: string;
    }>(
      `SELECT
         COALESCE((SELECT SUM(commission_amount_kobo) FROM agent_commissions WHERE agent_id = $1 AND status = 'pending'), 0)::text AS pending_kobo,
         COALESCE((SELECT SUM(commission_amount_kobo) FROM agent_commissions WHERE agent_id = $1 AND status IN ('approved', 'paid')), 0)::text AS approved_kobo,
         COALESCE((SELECT SUM(commission_amount_kobo) FROM agent_commissions WHERE agent_id = $1 AND status <> 'reversed'), 0)::text AS total_earned_kobo,
         COALESCE((SELECT SUM(amount_kobo) FROM agent_payouts WHERE agent_id = $1 AND status IN ('pending', 'approved')), 0)::text AS reserved_kobo,
         COALESCE((SELECT SUM(amount_kobo) FROM agent_payouts WHERE agent_id = $1 AND status = 'paid'), 0)::text AS paid_kobo`,
      [partnerId],
    )
  ).rows[0];
  const approved = BigInt(leg?.approved_kobo ?? '0');
  const reserved = BigInt(leg?.reserved_kobo ?? '0');
  const paid = BigInt(leg?.paid_kobo ?? '0');
  const available = approved > reserved + paid ? approved - reserved - paid : 0n;
  return {
    pendingKobo: leg?.pending_kobo ?? '0',
    availableKobo: available.toString(),
    reservedKobo: reserved.toString(),
    paidKobo: paid.toString(),
    totalEarnedKobo: leg?.total_earned_kobo ?? '0',
  };
}
