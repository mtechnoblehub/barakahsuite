import { PaymentMethodsService } from './payment-methods.service.js';
import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Optional, type OnModuleInit } from '@nestjs/common';
import { FreeTierQuotaService } from '../billing/free-tier-quota.service.js';
import type { z } from 'zod';
import type { expenseSchema, reimburseExpenseSchema } from '@barakah/contracts';
import { AuditService } from '../audit/audit.service.js';
import { Clock } from '../common/clock.js';
import { retryOnKeyRace } from '../common/idempotency.js';
import { PostingEngine } from '../core/ledger/posting.engine.js';
import { DbService, type Tx } from '../db/db.service.js';
import { type WorkflowActor, WorkflowService } from '../workflow/workflow.service.js';
import {
  bankCodeFor,
  costAccount,
  ensureEmployeePayable,
  fail,
  lagosDate,
  nextNumber,
  resolveBranch,
  resolveDepartment,
} from './shared.js';
import { type Method, requisitionLines } from './sales.logic.js';

export interface ExpenseActor {
  tenantId: string;
  userId: string;

  seeAll: boolean;
}

const SELECT = `SELECT e.*, e.expense_date::text AS d, a.code AS cat_code, a.name AS cat_name, u.name AS claimant_name,
    (SELECT d.name FROM departments d WHERE d.id = e.department_id) AS department_name,
    w.state, w.approvals AS wf_approvals, w.required_approvals AS wf_required
  FROM expense_claims e JOIN accounts a ON a.id = e.category_id AND a.tenant_id = e.tenant_id
  JOIN users u ON u.id = e.claimant_id JOIN workflow_instances w ON w.id = e.workflow_id`;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const view = (e: any) => ({
  id: e.id as string,
  number: (e.number as string | null) ?? null,
  state: e.state as string,
  claimant: { id: e.claimant_id as string, name: e.claimant_name as string },
  category: { id: e.category_id as string, code: e.cat_code as string, name: e.cat_name as string },
  amount: String(e.amount),
  date: e.d as string,
  description: e.description as string,
  merchant: (e.merchant as string | null) ?? null,
  paidBy: e.paid_by as 'company' | 'employee',
  method: e.method as string,
  methodName: (e.method_name as string | null) ?? null,
  paymentMethodId: (e.payment_method_id as string | null) ?? null,
  bankAccountId: (e.bank_account_id as string | null) ?? null,
  branchId: (e.branch_id as string | null) ?? null,
  department: e.department_id
    ? { id: e.department_id as string, name: e.department_name as string }
    : null,
  workflowId: e.workflow_id as string,
  entryId: (e.entry_id as string | null) ?? null,
  approvalsGiven: e.wf_approvals ? (e.wf_approvals as unknown[]).length : 0,
  approvalsRequired: Number(e.wf_required ?? 1),

  awaitingReimbursement: e.status === 'posted' && e.paid_by === 'employee' && !e.reimbursed_at,
  reimbursedAt: (e.reimbursed_at as Date | null) ?? null,
  source: ((e.source as 'expense' | 'payment_out' | 'external_commission' | undefined) ??
    'expense') as 'expense' | 'payment_out' | 'external_commission',
});

@Injectable()
export class ExpensesService implements OnModuleInit {
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(PostingEngine) private readonly posting: PostingEngine,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(WorkflowService) private readonly wf: WorkflowService,
    @Inject(Clock) private readonly clock: Clock,
    @Inject(PaymentMethodsService) private readonly methods: PaymentMethodsService,
    @Optional() @Inject(FreeTierQuotaService) private readonly freeQuota?: FreeTierQuotaService,
  ) {}

  onModuleInit() {
    // Approval puts the expense in the books, whoever paid: from cash or bank if the company paid, owed to the employee if they did.
    this.wf.registerApprovedHook('expense', async (tx, d) => {
      await this.postIn(tx, { tenantId: d.tenantId, userId: d.actorId ?? '' }, d.docId);
    });
  }

  private today = () => lagosDate(this.clock.now());

  private async check(tx: Tx, i: z.infer<typeof expenseSchema>) {
    if (i.expenseDate > this.today())
      throw fail('FUTURE_DATE', 422, 'An expense cannot be dated in the future');
    const cat = await costAccount(tx, i.categoryId);
    if (i.method === 'cash' && i.bankAccountId)
      throw fail('CASH_HAS_NO_BANK', 422, 'Cash does not go through a bank account');
    return cat;
  }

  async create(a: ExpenseActor, i: z.infer<typeof expenseSchema>, idempotencyKey?: string) {
    return retryOnKeyRace(idempotencyKey, () => this.createOnce(a, i, idempotencyKey));
  }

  private async createOnce(
    a: ExpenseActor,
    i: z.infer<typeof expenseSchema>,
    idempotencyKey?: string,
  ) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      // sent again after a dropped connection: hand back the expense already drafted
      if (idempotencyKey) {
        const again = (
          await tx.query(`SELECT id FROM expense_claims WHERE idempotency_key = $1`, [
            idempotencyKey,
          ])
        ).rows[0];
        if (again) return this.getIn(tx, a, again.id as string);
      }
      await this.freeQuota?.assertWithinDocumentLimit(tx, a.tenantId);
      const pm = await this.methods.resolve(tx, i.paymentMethodId, i.method);
      i = { ...i, method: pm.kind };
      await this.check(tx, i);
      const branchId = await resolveBranch(tx, i.branchId);
      const departmentId = await resolveDepartment(tx, i.departmentId, null);
      const id = randomUUID();
      const w = await this.wf.create(tx, a, {
        docType: 'expense',
        docId: id,
        title: i.description,
        amount: BigInt(i.amount),
        branchId,
      });
      await tx.query(
        `INSERT INTO expense_claims (id, tenant_id, claimant_id, category_id, amount, expense_date, description, merchant, paid_by, method, bank_account_id, branch_id, project_id, workflow_id, payment_method_id, method_name, idempotency_key, department_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
        [
          id,
          a.tenantId,
          a.userId,
          i.categoryId,
          i.amount,
          i.expenseDate,
          i.description,
          i.merchant || null,
          i.paidBy,
          i.method,
          i.bankAccountId ?? null,
          branchId,
          i.projectId ?? null,
          w.id,
          pm.id,
          pm.name,
          idempotencyKey ?? null,
          departmentId,
        ],
      );
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'expense_drafted',
        category: 'financial',
        entityType: 'expense',
        entityId: id,
        summary: `Expense drafted: ${i.description}`,
        changes: { amount: { from: null, to: i.amount } },
      });
      return this.getIn(tx, a, id);
    });
  }

  async update(a: ExpenseActor, id: string, i: z.infer<typeof expenseSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const cur = (await tx.query(`SELECT * FROM expense_claims WHERE id=$1 FOR UPDATE`, [id]))
        .rows[0];
      if (!cur) throw fail('EXPENSE_NOT_FOUND', 404, 'Expense not found');
      if (cur.claimant_id !== a.userId)
        throw fail('NOT_YOURS', 403, 'Only the person who made this claim can change it');
      await this.wf.assertWithAuthor(tx, cur.workflow_id, 'expense', 'edited');
      const pm = await this.methods.resolve(tx, i.paymentMethodId, i.method);
      i = { ...i, method: pm.kind };
      await this.check(tx, i);
      const branchId = await resolveBranch(tx, i.branchId ?? cur.branch_id ?? undefined);
      const departmentId = await resolveDepartment(tx, i.departmentId, cur.department_id);
      await tx.query(
        `UPDATE expense_claims SET category_id=$2, amount=$3, expense_date=$4, description=$5, merchant=$6, paid_by=$7, method=$8, bank_account_id=$9, branch_id=$10, updated_at=$11, payment_method_id=$12, method_name=$13, department_id=$14 WHERE id=$1`,
        [
          id,
          i.categoryId,
          i.amount,
          i.expenseDate,
          i.description,
          i.merchant || null,
          i.paidBy,
          i.method,
          i.bankAccountId ?? null,
          branchId,
          this.clock.now().toISOString(),
          pm.id,
          pm.name,
          departmentId,
        ],
      );
      await tx.query(`UPDATE workflow_instances SET title=$2, amount=$3 WHERE id=$1`, [
        cur.workflow_id,
        i.description,
        i.amount,
      ]);
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'expense_edited',
        category: 'financial',
        entityType: 'expense',
        entityId: id,
        summary: `Expense edited: ${i.description}`,
        changes: { amount: { from: String(cur.amount), to: i.amount } },
      });
      return this.getIn(tx, a, id);
    });
  }

  async remove(a: ExpenseActor, id: string) {
    await this.db.forTenant(a.tenantId, async (tx) => {
      const cur = (await tx.query(`SELECT * FROM expense_claims WHERE id=$1 FOR UPDATE`, [id]))
        .rows[0];
      if (!cur) throw fail('EXPENSE_NOT_FOUND', 404, 'Expense not found');
      if (cur.claimant_id !== a.userId)
        throw fail('NOT_YOURS', 403, 'Only the person who made this claim can delete it');
      if (cur.status !== 'draft')
        throw fail('NOT_A_DRAFT', 409, 'A posted expense stays on record');
      await this.wf.assertWithAuthor(tx, cur.workflow_id, 'expense', 'deleted', [
        'draft',
        'changes_requested',
        'rejected',
        'cancelled',
      ]);
      const w = (
        await tx.query(`SELECT state FROM workflow_instances WHERE id=$1`, [cur.workflow_id])
      ).rows[0];
      if (w && w.state !== 'cancelled')
        await this.wf.transitionSystem(tx, a.tenantId, cur.workflow_id, 'cancel', 'Draft deleted');
      await tx.query(`DELETE FROM attachments WHERE entity_type='expense' AND entity_id=$1`, [id]);
      await tx.query(`DELETE FROM expense_claims WHERE id=$1`, [id]);
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'expense_draft_deleted',
        category: 'financial',
        entityType: 'expense',
        entityId: id,
        summary: `Expense draft deleted: ${cur.description}`,
      });
    });
  }

  private async postIn(tx: Tx, a: { tenantId: string; userId: string }, id: string) {
    const e = (
      await tx.query(
        `SELECT *, expense_date::text AS d FROM expense_claims WHERE id=$1 FOR UPDATE`,
        [id],
      )
    ).rows[0];
    if (!e) throw fail('EXPENSE_NOT_FOUND', 404, 'Expense not found');
    if (e.status !== 'draft') throw fail('ALREADY_POSTED', 409, 'This expense is already posted');
    const cat = await costAccount(tx, e.category_id); // the account may have been closed since the claim was written
    const number = await nextNumber(tx, a.tenantId, 'expense', 'EXP-');
    const owed = e.paid_by === 'employee';
    if (owed) await ensureEmployeePayable(tx, a.tenantId);
    const lines = requisitionLines(
      BigInt(e.amount),
      cat.code,
      e.method as Method,
      e.branch_id ?? undefined,
      owed ? undefined : await bankCodeFor(tx, e.method, e.bank_account_id ?? undefined),
    );
    if (owed)
      lines[1] = {
        accountKey: 'EMP_PAYABLE',
        credit: BigInt(e.amount),
        branchId: e.branch_id ?? undefined,
      };
    const entry = await this.posting.post(tx, a.tenantId, {
      entryDate: e.d,
      sourceType: 'expense',
      sourceId: id,
      branchId: e.branch_id ?? undefined,
      currency: 'NGN',
      memo: `Expense ${number}: ${e.description}`,
      postedBy: a.userId,
      lines,
    });
    await tx.query(
      `UPDATE expense_claims SET status='posted', number=$2, entry_id=$3, posted_at=$4, posted_by=$5, updated_at=$4 WHERE id=$1`,
      [id, number, entry.id, this.clock.now().toISOString(), a.userId],
    );
    await this.wf.transitionSystem(tx, a.tenantId, e.workflow_id, 'post');
    await this.audit.record(tx, {
      module: 'accounting',
      action: 'expense_posted',
      category: 'financial',
      entityType: 'expense',
      entityId: id,
      summary: `Expense ${number} posted: ${e.description}`,
      changes: {
        amount: { from: null, to: String(e.amount) },
        account: { from: null, to: cat.code },
      },
    });
  }

  async reimburse(a: ExpenseActor, id: string, i: z.infer<typeof reimburseExpenseSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const e = (await tx.query(`SELECT * FROM expense_claims WHERE id=$1 FOR UPDATE`, [id]))
        .rows[0];
      if (!e) throw fail('EXPENSE_NOT_FOUND', 404, 'Expense not found');
      if (e.paid_by !== 'employee')
        throw fail(
          'NOT_REIMBURSABLE',
          409,
          'The company paid this expense, so there is nothing to pay back',
        );
      if (e.status !== 'posted')
        throw fail('APPROVAL_REQUIRED', 409, 'Only an approved claim can be reimbursed');
      if (e.reimbursed_at)
        throw fail('ALREADY_REIMBURSED', 409, 'This claim has already been paid back');
      if (i.paidDate > this.today())
        throw fail('FUTURE_DATE', 422, 'A payment cannot be dated in the future');
      const lines = requisitionLines(
        BigInt(e.amount),
        'unused',
        i.method as Method,
        e.branch_id ?? undefined,
        await bankCodeFor(tx, i.method, i.bankAccountId),
      );
      lines[0] = {
        accountKey: 'EMP_PAYABLE',
        debit: BigInt(e.amount),
        branchId: e.branch_id ?? undefined,
      };
      const entry = await this.posting.post(tx, a.tenantId, {
        entryDate: i.paidDate,
        sourceType: 'expense_reimbursement',
        sourceId: id,
        branchId: e.branch_id ?? undefined,
        currency: 'NGN',
        memo: `Reimbursement of expense ${e.number}`,
        postedBy: a.userId,
        lines,
      });
      await tx.query(
        `UPDATE expense_claims SET reimbursed_at=$2, reimbursed_entry_id=$3, reimbursed_by=$4, updated_at=$2 WHERE id=$1`,
        [id, this.clock.now().toISOString(), entry.id, a.userId],
      );
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'expense_reimbursed',
        category: 'financial',
        entityType: 'expense',
        entityId: id,
        summary: `Expense ${e.number} reimbursed`,
        changes: { amount: { from: null, to: String(e.amount) } },
      });
      return this.getIn(tx, a, id);
    });
  }

  async categories(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const r = await tx.query(
        `SELECT id, code, name FROM accounts WHERE type='expense' AND is_active AND subtype IS DISTINCT FROM 'header' ORDER BY code`,
      );
      return {
        categories: r.rows.map((x) => ({
          id: x.id as string,
          code: x.code as string,
          name: x.name as string,
        })),
      };
    });
  }

  private async getIn(tx: Tx, a: ExpenseActor, id: string) {
    const e = (await tx.query(`${SELECT} WHERE e.id=$1`, [id])).rows[0];
    // Someone else's claim is "not found" to a person who cannot decide on claims.
    if (!e || (!a.seeAll && e.claimant_id !== a.userId))
      throw fail('EXPENSE_NOT_FOUND', 404, 'Expense not found');
    return view(e);
  }
  get(a: ExpenseActor, id: string) {
    return this.db.forTenant(a.tenantId, (tx) => this.getIn(tx, a, id));
  }

  private static readonly APPROVABLE_STATES = [
    'draft',
    'changes_requested',
    'pending_approval',
    'under_review',
  ] as const;

  async postImported(a: { tenantId: string; userId: string }, id: string) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const e = (
        await tx.query(
          `SELECT e.id, e.status, e.workflow_id, w.state
             FROM expense_claims e
             JOIN workflow_instances w ON w.id = e.workflow_id
            WHERE e.id = $1 FOR UPDATE OF e`,
          [id],
        )
      ).rows[0];
      if (!e) throw fail('EXPENSE_NOT_FOUND', 404, 'Expense not found');
      if (e.status === 'posted' || e.state === 'posted') {
        return { id, number: null as string | null };
      }
      if (e.state === 'draft' || e.state === 'changes_requested') {
        await this.wf.transitionSystem(
          tx,
          a.tenantId,
          e.workflow_id,
          'submit',
          'Imported & posted',
        );
      }
      let approved = await this.wf.transitionSystem(
        tx,
        a.tenantId,
        e.workflow_id,
        'approve',
        'Imported & posted',
      );
      if (approved.state !== 'approved') {
        approved = await this.wf.transitionSystem(
          tx,
          a.tenantId,
          e.workflow_id,
          'approve',
          'Imported & posted',
        );
      }
      await this.postIn(tx, a, id);
      const updated = (await tx.query(`SELECT number FROM expense_claims WHERE id = $1`, [id]))
        .rows[0];
      return { id, number: (updated?.number as string | null) ?? null };
    });
  }

  private async approveOne(wfActor: WorkflowActor, id: string) {
    return this.db.forTenant(wfActor.tenantId, async (tx) => {
      const e = (
        await tx.query(
          `SELECT e.id, e.status, e.workflow_id, w.state
             FROM expense_claims e
             JOIN workflow_instances w ON w.id = e.workflow_id
            WHERE e.id = $1 FOR UPDATE OF e`,
          [id],
        )
      ).rows[0];
      if (!e) throw fail('EXPENSE_NOT_FOUND', 404, 'Expense not found');
      if (e.status !== 'draft' || e.state === 'posted' || e.state === 'approved') {
        return { skipped: true };
      }
      if (e.state === 'rejected' || e.state === 'cancelled') {
        return { skipped: true };
      }
      if (e.state === 'draft' || e.state === 'changes_requested') {
        await this.wf.transitionSystem(
          tx,
          wfActor.tenantId,
          e.workflow_id,
          'submit',
          'Submitted for bulk approval',
        );
      }
      await this.wf.transition(tx, wfActor, e.workflow_id, 'approve', {
        comment: 'Bulk approved',
      });
      return { skipped: false };
    });
  }

  async bulkApprove(
    wfActor: WorkflowActor,
    opts: {
      ids?: string[];
      allPending?: boolean;
      state?: string;
      excludeIds?: string[];
      limit?: number;
    },
  ) {
    const batchSize = Math.min(opts.limit ?? 100, 200);
    const exclude = opts.excludeIds ?? [];
    let targetIds: string[] = [];

    if (opts.ids && opts.ids.length > 0) {
      targetIds = Array.from(new Set(opts.ids)).slice(0, 200);
    } else if (opts.allPending) {
      const states =
        opts.state && (ExpensesService.APPROVABLE_STATES as readonly string[]).includes(opts.state)
          ? [opts.state]
          : [...ExpensesService.APPROVABLE_STATES];
      targetIds = await this.db.forTenant(wfActor.tenantId, async (tx) => {
        const r = await tx.query(
          `SELECT e.id
             FROM expense_claims e
             JOIN workflow_instances w ON w.id = e.workflow_id
            WHERE e.status = 'draft'
              AND w.state = ANY($1::text[])
              AND (cardinality($2::uuid[]) = 0 OR NOT (e.id = ANY($2::uuid[])))
            ORDER BY e.created_at ASC, e.id
            LIMIT $3`,
          [states, exclude, batchSize],
        );
        return r.rows.map((x) => x.id as string);
      });
    }

    let approved = 0;
    let skipped = 0;
    const failedIds: string[] = [];
    const errors: Array<{ id: string; error: string }> = [];

    for (const id of targetIds) {
      try {
        const res = await this.approveOne(wfActor, id);
        if (res.skipped) skipped++;
        else approved++;
      } catch (err) {
        failedIds.push(id);
        if (errors.length < 20) {
          errors.push({ id, error: (err as Error).message });
        }
      }
    }

    let remaining = 0;
    if (opts.allPending) {
      const states =
        opts.state && (ExpensesService.APPROVABLE_STATES as readonly string[]).includes(opts.state)
          ? [opts.state]
          : [...ExpensesService.APPROVABLE_STATES];
      const allExcluded = [...exclude, ...failedIds];
      remaining = await this.db.forTenant(wfActor.tenantId, async (tx) => {
        const r = await tx.query(
          `SELECT COUNT(*)::int AS c
             FROM expense_claims e
             JOIN workflow_instances w ON w.id = e.workflow_id
            WHERE e.status = 'draft'
              AND w.state = ANY($1::text[])
              AND (cardinality($2::uuid[]) = 0 OR NOT (e.id = ANY($2::uuid[])))`,
          [states, allExcluded],
        );
        return Number(r.rows[0]?.c ?? 0);
      });
    }

    return {
      approved,
      skipped,
      failed: failedIds.length,
      failedIds,
      errors,
      remaining,
    };
  }

  async list(a: ExpenseActor, q: { state?: string; limit?: number; offset?: number }) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const r = await tx.query(
        `WITH combined AS (
           SELECT e.id, e.number, e.status, e.claimant_id, e.category_id, e.amount,
                  e.expense_date::text AS d, e.description, e.merchant, e.paid_by, e.method,
                  e.method_name, e.payment_method_id, e.bank_account_id, e.branch_id,
                  e.department_id, e.workflow_id, e.entry_id, e.reimbursed_at, e.created_at,
                  a.code AS cat_code, a.name AS cat_name, u.name AS claimant_name,
                  (SELECT d.name FROM departments d WHERE d.id = e.department_id) AS department_name,
                  w.state, w.approvals AS wf_approvals, w.required_approvals AS wf_required,
                  'expense'::text AS source,
                  e.claimant_id AS owner_user_id
             FROM expense_claims e
             JOIN accounts a ON a.id = e.category_id AND a.tenant_id = e.tenant_id
             JOIN users u ON u.id = e.claimant_id
             JOIN workflow_instances w ON w.id = e.workflow_id
           UNION ALL
           SELECT p.id, p.number, p.status, p.contact_id AS claimant_id, p.expense_account_id AS category_id,
                  p.amount, p.payment_date::text AS d,
                  COALESCE(NULLIF(TRIM(p.notes), ''), NULLIF(TRIM(p.reference), ''), c.name || ' — ' || a.name) AS description,
                  c.name AS merchant, 'company'::text AS paid_by, p.method, p.method_name,
                  p.payment_method_id, p.bank_account_id, p.branch_id, NULL::uuid AS department_id,
                  p.workflow_id, p.entry_id, NULL::timestamptz AS reimbursed_at, p.created_at,
                  a.code AS cat_code, a.name AS cat_name, c.name AS claimant_name,
                  NULL::text AS department_name,
                  CASE
                    WHEN p.status = 'reversed' THEN 'cancelled'
                    WHEN p.status = 'posted' THEN 'posted'
                    ELSE COALESCE(w.state, p.status)
                  END AS state,
                  w.approvals AS wf_approvals,
                  w.required_approvals AS wf_required,
                  'payment_out'::text AS source,
                  p.created_by AS owner_user_id
             FROM supplier_payments p
             JOIN accounts a ON a.id = p.expense_account_id AND a.tenant_id = p.tenant_id
             JOIN contacts c ON c.id = p.contact_id AND c.tenant_id = p.tenant_id
             LEFT JOIN workflow_instances w ON w.id = p.workflow_id
            WHERE p.expense_account_id IS NOT NULL
           UNION ALL
           SELECT ec.id, ec.number, 'posted'::text AS status, ec.created_by AS claimant_id,
                  ec.invoice_id AS category_id, ec.amount_kobo AS amount,
                  ec.payment_date::text AS d,
                  'Commission — ' || ec.payee_name || ' (Inv ' || COALESCE(si.number, 'Draft') || ')' AS description,
                  ec.payee_name AS merchant, 'company'::text AS paid_by, ec.method,
                  NULL::text AS method_name, NULL::uuid AS payment_method_id,
                  ec.bank_account_id, NULL::uuid AS branch_id, NULL::uuid AS department_id,
                  ec.id AS workflow_id, ec.entry_id, NULL::timestamptz AS reimbursed_at, ec.created_at,
                  'COM'::text AS cat_code, 'Sales commission'::text AS cat_name, ec.payee_name AS claimant_name,
                  NULL::text AS department_name, 'posted'::text AS state,
                  NULL::jsonb AS wf_approvals, 0::int AS wf_required,
                  'external_commission'::text AS source,
                  ec.created_by AS owner_user_id
             FROM external_commissions ec
             JOIN sales_invoices si ON si.id = ec.invoice_id AND si.tenant_id = ec.tenant_id
         )
         SELECT COUNT(*) OVER()::int AS _total,
                COUNT(*) FILTER (WHERE source = 'expense' AND status = 'draft' AND state IN ('draft','changes_requested','pending_approval','under_review')) OVER()::int AS _approvable,
                *
           FROM combined
          WHERE ($1::boolean OR owner_user_id = $2)
            AND ($3::text IS NULL OR state = $3)
          ORDER BY created_at DESC, id
          LIMIT $4 OFFSET $5`,
        [a.seeAll, a.userId, q.state ?? null, Math.min(q.limit ?? 50, 200), q.offset ?? 0],
      );
      return {
        total: Number(r.rows[0]?._total ?? 0),
        approvableCount: Number(r.rows[0]?._approvable ?? 0),
        expenses: r.rows.map(view),
      };
    });
  }
}
