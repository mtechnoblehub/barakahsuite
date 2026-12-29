import { currentContext } from '../common/request-context.js';
import type { Tx } from '../db/db.service.js';
import { fail } from '../accounting/shared.js';

/** What a report can be cut down to. */
export interface Filters {
  branchId?: string;
  projectId?: string;
  fundId?: string;
  departmentId?: string;
  contactId?: string;
  currency?: string;
}

/** Limits `jl` (a ledger line) and `je` (its entry). Takes $1 to $6 from `narrowed`; a query's own follow from $7. */
export const NARROW = `
    ($1::uuid IS NULL OR COALESCE(jl.branch_id, je.branch_id) = $1)
    AND ($2::uuid IS NULL OR jl.project_id = $2 OR (jl.project_id IS NULL AND EXISTS (
          SELECT 1 FROM entry_projects ep WHERE ep.source_type = je.source_type AND ep.source_id = je.source_id AND ep.project_id = $2)))
    AND ($3::uuid IS NULL OR jl.fund_id = $3)
    AND ($4::uuid IS NULL OR jl.department_id = $4 OR (jl.department_id IS NULL AND EXISTS (
          SELECT 1 FROM entry_departments ed WHERE ed.source_type = je.source_type AND ed.source_id = je.source_id AND ed.department_id = $4)))
    -- a sale names its customer on the receivable line only, so the whole entry is theirs
    AND ($5::uuid IS NULL OR jl.contact_id = $5 OR (jl.contact_id IS NULL AND EXISTS (
          SELECT 1 FROM journal_lines cl WHERE cl.entry_id = jl.entry_id AND cl.contact_id = $5)))
    AND ($6::text IS NULL OR COALESCE(jl.currency, 'NGN') = $6)`;

export const narrowed = (f: Filters) => [
  f.branchId ?? null,
  f.projectId ?? null,
  f.fundId ?? null,
  f.departmentId ?? null,
  f.contactId ?? null,
  f.currency ?? null,
];

/** Checks what a report is narrowed to, and names it for the heading and the export. */
export async function filterNames(tx: Tx, f: Filters): Promise<string[]> {
  const out: string[] = [];
  const scope = currentContext()?.branchScope;
  if (f.branchId && scope && scope !== 'all' && !scope.includes(f.branchId))
    throw fail('BRANCH_FORBIDDEN', 403, 'You do not work in that branch');
  for (const [label, table, id] of [
    ['Branch', 'branches', f.branchId],
    ['Project', 'projects', f.projectId],
    ['Fund', 'islamic_funds', f.fundId],
    ['Department', 'departments', f.departmentId],
    ['Customer or supplier', 'contacts', f.contactId],
  ] as const) {
    if (!id) continue;
    const r = (await tx.query(`SELECT name FROM ${table} WHERE id=$1`, [id])).rows[0];
    if (!r) throw fail('FILTER_NOT_FOUND', 404, `${label} not found`);
    out.push(`${label}: ${r.name}`);
  }
  if (f.currency) out.push(`Recorded in: ${f.currency}`);
  return out;
}
