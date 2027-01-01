import { ADJUSTMENT_KINDS } from '@barakah/contracts';
import type { Tx } from '../db/db.service.js';

/** Where the number of the document behind an entry is kept. */
const NUMBERED: Record<string, string> = {
  sales_invoice: 'sales_invoices',
  receipt: 'receipts',
  credit_note: 'credit_notes',
  bill: 'bills',
  supplier_payment: 'supplier_payments',
  supplier_credit_note: 'supplier_credit_notes',
  expense: 'expense_claims',
  expense_reimbursement: 'expense_claims',
  requisition: 'requisitions',
  manual_journal: 'manual_journals',
  payroll_run: 'payroll_runs',
  payroll_payment: 'payroll_runs',
  landed_cost: 'landed_costs',
  owner_entry: 'owner_entries',
  tax_payment: 'tax_payments',
  tax_refund: 'tax_refunds',
  commission_run: 'commission_runs',
  commission_payment: 'commission_payments',
  coop_payment: 'coop_payments',
  coop_distribution: 'coop_distributions',
  till_float: 'till_sessions',
  till_difference: 'till_sessions',
  till_surplus: 'till_sessions',
  ...Object.fromEntries(ADJUSTMENT_KINDS.map((k) => [k, 'document_adjustments'])),
};

/** The number of the document an entry came from: INV-0004. Null for a source that has none. */
export async function sourceNumber(tx: Tx, type: string, id: string): Promise<string | null> {
  const table = NUMBERED[type];
  if (!table) return null;
  const r = await tx.query(`SELECT number FROM ${table} WHERE id=$1`, [id]);
  return (r.rows[0]?.number as string | null | undefined) ?? null;
}

/** Who approved the document behind an entry, and when; empty when it needed no approval. */
export async function approversOf(tx: Tx, sourceId: string) {
  const r = await tx.query(
    `SELECT u.name, h.created_at AS at FROM workflow_instances w JOIN workflow_history h ON h.instance_id = w.id JOIN users u ON u.id = h.actor_id
      WHERE w.doc_id = $1 AND h.action = 'approve' AND h.created_at > COALESCE(
            (SELECT MAX(x.created_at) FROM workflow_history x WHERE x.instance_id = w.id AND x.action = 'submit'), '-infinity')
      ORDER BY h.created_at`,
    [sourceId],
  );
  return r.rows.map((x) => ({ name: x.name as string, at: x.at as string }));
}

/** Joins that name what a ledger line belongs to. Needs `jl` (the line) and `je` (its entry). */
export const DIMENSION_JOINS = `
  LEFT JOIN contacts dc ON dc.id = jl.contact_id AND dc.tenant_id = jl.tenant_id
  LEFT JOIN entry_projects dep ON dep.source_type = je.source_type AND dep.source_id = je.source_id
  LEFT JOIN projects dp ON dp.id = COALESCE(jl.project_id, dep.project_id)
  LEFT JOIN entry_departments ded ON ded.source_type = je.source_type AND ded.source_id = je.source_id
  LEFT JOIN departments dd ON dd.id = COALESCE(jl.department_id, ded.department_id)
  LEFT JOIN islamic_funds df ON df.id = jl.fund_id
  LEFT JOIN branches db ON db.id = COALESCE(jl.branch_id, je.branch_id)`;
export const DIMENSION_COLUMNS = `dc.name AS contact, dp.name AS project, dd.name AS department, df.name AS fund, db.name AS branch`;

export interface Dimensions {
  contact: string | null;
  project: string | null;
  department: string | null;
  fund: string | null;
  branch: string | null;
}
export const dimensionView = (x: Record<string, unknown>): Dimensions => ({
  contact: (x.contact as string | null) ?? null,
  project: (x.project as string | null) ?? null,
  department: (x.department as string | null) ?? null,
  fund: (x.fund as string | null) ?? null,
  branch: (x.branch as string | null) ?? null,
});
