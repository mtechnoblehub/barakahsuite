import { Inject, Injectable } from '@nestjs/common';
import { ACCOUNT_CLASSES } from '@barakah/contracts';
import { AuditService } from '../audit/audit.service.js';
import { DbService, type Tx } from '../db/db.service.js';
import { fail } from './shared.js';

export type ReviewKind = 'capital' | 'financing' | 'income';
export interface EntryToReview {
  entryId: string;
  entryNo: number;
  date: string;
  memo: string | null;
  source: string;
  kind: ReviewKind;
  /** the account the money was put to */
  account: string;
  amount: string;
  /** invoices waiting for exactly this amount: the likeliest sign that a customer paid it */
  invoices: string[];
}

const FINANCING = Object.entries(ACCOUNT_CLASSES)
  .filter(([, k]) => k.type === 'liability' && k.cashFlow === 'financing')
  .map(([key]) => key);

/**
 * Books can balance and still be wrong: a sale written down as capital adds up perfectly. This finds money that was
 * received and sorted by hand into capital, financing or income, for a person to look at once.
 */
@Injectable()
export class EntryReviewService {
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  async waitingIn(
    tx: Tx,
    range: { from?: string; to?: string; entryId?: string } = {},
  ): Promise<EntryToReview[]> {
    const r = await tx.query(
      `SELECT je.id, je.entry_no, je.entry_date::text AS date, je.memo, je.source_type, a.code, a.name, a.type,
              SUM(jl.credit)::text AS amount,
              ARRAY(SELECT i.number FROM sales_invoices i
                     WHERE i.status = 'issued' AND i.issue_date <= je.entry_date
                       AND i.total - COALESCE((SELECT SUM(x.amount) FROM allocations x WHERE x.invoice_id = i.id), 0) = SUM(jl.credit)
                     ORDER BY i.number LIMIT 3) AS invoices
         FROM journal_entries je
         JOIN journal_lines jl ON jl.entry_id = je.id AND jl.credit > 0
         JOIN accounts a ON a.id = jl.account_id
        WHERE je.source_type IN ('manual_journal', 'bank_statement_line') AND je.journal_type IS DISTINCT FROM 'J02'
          AND je.reversal_of_id IS NULL AND NOT EXISTS (SELECT 1 FROM journal_entries r WHERE r.reversal_of_id = je.id)
          AND (a.type IN ('equity', 'income') OR a.subtype = ANY($1::text[]))
          AND EXISTS (SELECT 1 FROM journal_lines m JOIN accounts ma ON ma.id = m.account_id
                       WHERE m.entry_id = je.id AND m.debit > 0 AND ma.subtype IN ('cash', 'bank'))
          AND NOT EXISTS (SELECT 1 FROM entry_reviews v WHERE v.entry_id = je.id)
          AND ($2::date IS NULL OR je.entry_date >= $2::date) AND ($3::date IS NULL OR je.entry_date <= $3::date)
          AND ($4::uuid IS NULL OR je.id = $4::uuid)
        GROUP BY je.id, a.id ORDER BY je.entry_date DESC, je.entry_no DESC, a.code`,
      [FINANCING, range.from ?? null, range.to ?? null, range.entryId ?? null],
    );
    return r.rows.map((x) => ({
      entryId: x.id,
      entryNo: Number(x.entry_no),
      date: x.date,
      memo: x.memo,
      source: x.source_type,
      kind: x.type === 'equity' ? 'capital' : x.type === 'income' ? 'income' : 'financing',
      account: `${x.code} ${x.name}`,
      amount: x.amount,
      invoices: x.invoices,
    }));
  }

  waiting(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => ({ entries: await this.waitingIn(tx) }));
  }

  async confirm(a: { tenantId: string; userId: string }, entryId: string, note?: string) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const [e] = await this.waitingIn(tx, { entryId });
      if (!e) throw fail('NOTHING_TO_REVIEW', 404, 'This entry is not waiting to be checked');
      await tx.query(
        `INSERT INTO entry_reviews (tenant_id, entry_id, note, reviewed_by) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
        [a.tenantId, entryId, note || null, a.userId],
      );
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'entry_checked',
        category: 'financial',
        entityType: 'journal_entry',
        entityId: entryId,
        summary: `Entry ${e.entryNo} checked: ${e.account} is right${note ? `. ${note}` : ''}`,
      });
      return { ok: true };
    });
  }
}
