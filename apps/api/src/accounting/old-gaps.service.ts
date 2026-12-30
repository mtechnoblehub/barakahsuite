import { Inject, Injectable } from '@nestjs/common';
import { DbService } from '../db/db.service.js';

export type OldGapKind =
  | 'returned_goods'
  | 'donation'
  | 'disbursement'
  | 'zakah_due'
  | 'zakah_payment'
  | 'purification'
  | 'qard_loan'
  | 'qard_repayment';
export interface OldGap {
  kind: OldGapKind;
  id: string;
  reference: string;
  date: string;
  amount: string;
}
const LIMIT = 500;

/**
 * Records made before 29 December 2026 that the books missed. Two faults made them: goods a customer returned went back
 * into stock without coming off the cost of sales, and Islamic finance records dated in a closed period were saved
 * without an entry. Both are fixed for new records, so nothing new is added here. It only reads: an accountant decides
 * what to do, because a correction may already have been made by hand and the period may be closed.
 */
@Injectable()
export class OldGapsService {
  constructor(@Inject(DbService) private readonly db: DbService) {}

  list(tenantId: string): Promise<{ gaps: OldGap[]; total: number }> {
    return this.db.forTenant(tenantId, async (tx) => {
      const r = await tx.query(
        `WITH gaps AS (
           SELECT 'returned_goods' AS kind, c.id, c.number AS reference, c.issue_date AS d, x.cost AS amount
             FROM credit_notes c
             CROSS JOIN LATERAL (
               -- stock that is counted has its own record of what came back; anything else goes back at what it was sold at
               SELECT COALESCE((SELECT SUM(m.value) FROM stock_movements m
                                 WHERE m.source_type = 'credit_note' AND m.source_id = c.id AND m.kind = 'sale_return'), 0)
                    + COALESCE((SELECT SUM(ROUND(s.unit_cost * (l->>'quantityMilli')::numeric / 1000))
                                  FROM jsonb_array_elements(c.lines) l
                                  CROSS JOIN LATERAL (SELECT MAX(il.unit_cost)::numeric AS unit_cost FROM sales_invoice_lines il
                                                       WHERE il.invoice_id = c.invoice_id AND il.item_id = (l->>'itemId')::uuid) s
                                 WHERE (l->>'returned')::boolean
                                   AND NOT EXISTS (SELECT 1 FROM stock_movements m
                                                    WHERE m.source_type = 'credit_note' AND m.source_id = c.id
                                                      AND m.item_id = (l->>'itemId')::uuid)), 0) AS cost) x
            WHERE c.status = 'issued' AND c.entry_id IS NOT NULL AND x.cost > 0
              AND NOT EXISTS (SELECT 1 FROM journal_lines jl JOIN accounts a ON a.id = jl.account_id
                               WHERE jl.entry_id = c.entry_id AND a.type = 'expense' AND jl.credit > 0)
           UNION ALL
           -- gifts in kind were never meant to be posted, and a fund given its own accounts was brought in whole
           SELECT 'donation', d.id, d.receipt_no, d.donation_date, d.amount_kobo
             FROM islamic_donations d JOIN islamic_funds f ON f.id = d.fund_id
            WHERE d.entry_id IS NULL AND d.method <> 'in_kind' AND d.amount_kobo > 0 AND f.posting = 'shared'
           UNION ALL
           SELECT 'disbursement', d.id, d.disbursement_no, d.disbursement_date, d.amount_kobo
             FROM islamic_disbursements d JOIN islamic_funds f ON f.id = d.fund_id
            WHERE d.entry_id IS NULL AND d.status = 'paid' AND d.method <> 'in_kind' AND f.posting = 'shared'
           UNION ALL
           -- only what is still owed: a payment made without it was charged when it was paid
           SELECT 'zakah_due', z.id, z.assessment_no, z.assessment_date, z.zakah_due_kobo - z.paid_kobo
             FROM zakah_assessments z
            WHERE z.accrual_entry_id IS NULL AND z.status IN ('approved', 'partly_paid') AND z.payer = 'business'
              AND z.zakah_due_kobo > z.paid_kobo
              AND COALESCE((SELECT accrual_enabled FROM zakah_settings LIMIT 1), true)
           UNION ALL
           SELECT 'zakah_payment', p.id, z.assessment_no, p.paid_date, p.amount_kobo
             FROM zakah_payments p JOIN zakah_assessments z ON z.id = p.assessment_id
            WHERE p.entry_id IS NULL AND p.method <> 'in_kind' AND p.reversed_at IS NULL
           UNION ALL
           SELECT 'purification', p.id, p.source_or_recipient, p.entry_date, p.amount_kobo
             FROM purification_entries p WHERE p.journal_entry_id IS NULL
           UNION ALL
           SELECT 'qard_loan', q.id, q.loan_no, q.disbursed_date, q.principal_kobo - q.repaid_kobo - q.waived_kobo
             FROM qard_hasan_loans q
            WHERE q.entry_id IS NULL AND q.principal_kobo > q.repaid_kobo + q.waived_kobo
           UNION ALL
           -- a loan brought in later came in at what was still owed, so its earlier repayments are counted
           SELECT 'qard_repayment', r.id, q.loan_no, r.paid_date, r.amount_kobo
             FROM qard_hasan_repayments r JOIN qard_hasan_loans q ON q.id = r.loan_id
            WHERE r.entry_id IS NULL AND q.entry_id IS NOT NULL
              AND NOT EXISTS (SELECT 1 FROM qard_hasan_events e WHERE e.loan_id = q.id AND e.kind = 'into_books')
         )
         SELECT kind, id, reference, d::text AS date, amount::text, COUNT(*) OVER ()::int AS total
           FROM gaps ORDER BY d DESC, kind, reference LIMIT ${LIMIT}`,
      );
      return {
        gaps: r.rows.map((x) => ({
          kind: x.kind as OldGapKind,
          id: x.id as string,
          reference: x.reference as string,
          date: x.date as string,
          amount: x.amount as string,
        })),
        total: (r.rows[0]?.total as number | undefined) ?? 0,
      };
    });
  }
}
