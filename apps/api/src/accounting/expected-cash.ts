import type { Tx } from '../db/db.service.js';

/** The latest day of each step, counted from the day the forecast starts. */
const STEPS = [30, 60, 90] as const;

/**
 * Cash after what customers and suppliers owe falls due, step by step. What is overdue counts in the first step. An
 * invoice due later than the last step is left out: it brings no cash in that time.
 */
export async function expectedCash(tx: Tx, from: string, cash: bigint) {
  const rows = (
    await tx.query(
      `SELECT CASE WHEN d.due <= $1::date + 30 THEN 30 WHEN d.due <= $1::date + 60 THEN 60 ELSE 90 END AS step,
              SUM(d.amount) FILTER (WHERE d.side = 'in') AS money_in, SUM(d.amount) FILTER (WHERE d.side = 'out') AS money_out
         FROM (
           SELECT 'in' AS side, i.due_date AS due, i.total - COALESCE((SELECT SUM(a.amount) FROM allocations a WHERE a.invoice_id = i.id AND a.created_at::date <= $1::date), 0) AS amount
             FROM sales_invoices i
            WHERE i.issued_at::date <= $1::date AND (i.status = 'issued' OR (i.status = 'cancelled' AND i.cancelled_at::date > $1::date))
           UNION ALL
           SELECT 'out', b.due_date, b.total - COALESCE((SELECT SUM(a.amount) FROM payables_allocations a WHERE a.bill_id = b.id AND a.created_at::date <= $1::date), 0)
             FROM bills b
            WHERE b.posted_at::date <= $1::date AND (b.status = 'posted' OR (b.status = 'cancelled' AND b.cancelled_at::date > $1::date))
         ) d
        WHERE d.amount > 0 AND d.due <= $1::date + 90
        GROUP BY 1`,
      [from],
    )
  ).rows;
  let left = cash;
  return STEPS.map((days) => {
    const r = rows.find((x) => Number(x.step) === days);
    const moneyIn = BigInt(r?.money_in ?? 0);
    const moneyOut = BigInt(r?.money_out ?? 0);
    left += moneyIn - moneyOut;
    return {
      days,
      inKobo: moneyIn.toString(),
      outKobo: moneyOut.toString(),
      cashKobo: left.toString(),
    };
  });
}
