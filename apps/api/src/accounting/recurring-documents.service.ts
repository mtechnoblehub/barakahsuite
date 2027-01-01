import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { recurringDocumentSchema, TemplateFrequency } from '@barakah/contracts';
import type { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { Clock } from '../common/clock.js';
import { DomainError } from '../common/domain-error.js';
import { DbService, type Tx } from '../db/db.service.js';
import { PostingExceptionsService } from './posting-exceptions.service.js';
import { nextRun } from './journal-templates.service.js';
import { PurchasesService } from './purchases.service.js';
import { type Actor, SalesService } from './sales.service.js';
import { fail, lagosDate } from './shared.js';

type Input = z.infer<typeof recurringDocumentSchema>;
export type RecurringKind = Input['kind'];
/** Documents made in one go when a schedule starts in the past or has been asleep. */
const CATCH_UP = 24;

/** Invoices and bills that come round again: a draft on each date, or issued at once where someone allowed it. */
@Injectable()
export class RecurringDocumentsService {
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(SalesService) private readonly sales: SalesService,
    @Inject(PurchasesService) private readonly purchases: PurchasesService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(Clock) private readonly clock: Clock,
    @Inject(PostingExceptionsService) private readonly exceptions: PostingExceptionsService,
  ) {
    this.exceptions.handle('recurring_document', (a, id) =>
      this.db.forTenant(a.tenantId, async (tx) => {
        const d = (await tx.query(`SELECT kind FROM recurring_documents WHERE id=$1`, [id]))
          .rows[0];
        if (d) await this.runOne(tx, a.tenantId, d.kind as RecurringKind, id);
      }),
    );
  }
  private today = () => lagosDate(this.clock.now());

  private async view(tx: Tx, kind: RecurringKind, id?: string) {
    const r = await tx.query(
      `SELECT t.*, t.first_date::text AS first, t.next_date::text AS next, t.end_date::text AS last, c.name AS contact_name, u.name AS created_name,
              p.name AS auto_name,
              (SELECT json_agg(x) FROM (
                 SELECT r.run_date::text AS date, r.problem, r.document_id AS "documentId", COALESCE(i.number, b.number) AS number,
                        COALESCE(i.status, b.status) AS status
                   FROM recurring_document_runs r LEFT JOIN sales_invoices i ON i.id = r.document_id LEFT JOIN bills b ON b.id = r.document_id
                  WHERE r.recurring_id = t.id ORDER BY r.run_date DESC LIMIT 6) x) AS runs
         FROM recurring_documents t JOIN contacts c ON c.id = t.contact_id AND c.tenant_id = t.tenant_id
         LEFT JOIN users u ON u.id = t.created_by LEFT JOIN users p ON p.id = t.auto_issue_by
        WHERE t.kind = $1 AND ($2::uuid IS NULL OR t.id = $2) ORDER BY t.is_active DESC, t.next_date NULLS LAST, t.name`,
      [kind, id ?? null],
    );
    const today = this.today();
    return r.rows.map((x) => ({
      id: x.id as string,
      kind: x.kind as RecurringKind,
      name: x.name as string,
      contact: { id: x.contact_id as string, name: x.contact_name as string },
      document: x.document as Input['document'],
      dueDays: x.due_days as number | null,
      frequency: x.frequency as TemplateFrequency,
      firstDate: x.first as string,
      nextDate: x.next as string | null,
      endDate: x.last as string | null,
      isActive: x.is_active as boolean,
      due: Boolean(x.is_active && x.next && x.next <= today),
      issuesItself: x.auto_issue_by !== null,
      allowedBy: x.auto_name as string | null,
      createdBy: x.created_name as string | null,
      runs: (x.runs ?? []) as Array<{
        date: string;
        problem: string | null;
        documentId: string;
        number: string | null;
        status: string | null;
      }>,
    }));
  }

  list(tenantId: string, kind: RecurringKind) {
    return this.db.forTenant(tenantId, async (tx) => ({ recurring: await this.view(tx, kind) }));
  }

  private async load(tx: Tx, kind: RecurringKind, id: string) {
    const t = (
      await tx.query(
        `SELECT *, first_date::text AS first, next_date::text AS next, end_date::text AS last FROM recurring_documents WHERE id=$1 AND kind=$2 FOR UPDATE`,
        [id, kind],
      )
    ).rows[0];
    if (!t) throw fail('RECURRING_NOT_FOUND', 404, 'That schedule was not found');
    return t;
  }

  /** Makes the invoice or bill for one date, as a draft. */
  private async make(
    tx: Tx,
    a: Actor,
    t: { kind: RecurringKind; document: unknown; due_days: number | null },
    date: string,
  ) {
    const due =
      t.due_days === null
        ? {}
        : {
            dueDate: new Date(Date.parse(date) + t.due_days * 86_400_000)
              .toISOString()
              .slice(0, 10),
          };
    return t.kind === 'invoice'
      ? this.sales.createDraftIn(tx, a, {
          ...(t.document as Extract<Input, { kind: 'invoice' }>['document']),
          issueDate: date,
          ...due,
        })
      : this.purchases.createBillIn(tx, a, {
          ...(t.document as Extract<Input, { kind: 'bill' }>['document']),
          billDate: date,
          ...due,
        });
  }

  async save(a: Actor, i: Input, id?: string) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const old = id ? await this.load(tx, i.kind, id) : null;
      // made once and thrown away, so a schedule that can never work is not kept
      await tx.query('SAVEPOINT try_document');
      await this.make(
        tx,
        a,
        { kind: i.kind, document: i.document, due_days: i.dueDays ?? null },
        i.firstDate,
      );
      await tx.query('ROLLBACK TO SAVEPOINT try_document');
      let next: string | null = i.firstDate;
      if (id) {
        const last = (
          await tx.query(
            `SELECT MAX(run_date)::text AS d FROM recurring_document_runs WHERE recurring_id=$1`,
            [id],
          )
        ).rows[0].d as string | null;
        // dates already done are not done again
        if (last && last >= i.firstDate) next = nextRun(i.firstDate, i.frequency, last);
      }
      if (i.endDate && next > i.endDate) next = null;
      const key = id ?? randomUUID();
      const values = [
        key,
        i.name,
        i.document.contactId,
        JSON.stringify(i.document),
        i.dueDays ?? null,
        i.frequency,
        i.firstDate,
        next,
        i.endDate ?? null,
        a.userId,
      ];
      if (old)
        // what was allowed to be issued by itself was the document as it read then
        await tx.query(
          `UPDATE recurring_documents SET name=$2, contact_id=$3, document=$4::jsonb, due_days=$5, frequency=$6, first_date=$7, next_date=$8, end_date=$9,
                  created_by=$10, auto_issue_by=NULL, updated_at=now() WHERE id=$1`,
          values,
        );
      else
        await tx.query(
          `INSERT INTO recurring_documents (id, name, contact_id, document, due_days, frequency, first_date, next_date, end_date, created_by, tenant_id, kind)
           VALUES ($1,$2,$3,$4::jsonb,$5,$6,$7,$8,$9,$10,$11,$12)`,
          [...values, a.tenantId, i.kind],
        );
      await this.log(
        tx,
        key,
        old ? 'edited' : 'created',
        `${i.name} ${old ? 'changed' : 'created'}`,
      );
      return (await this.view(tx, i.kind, key))[0]!;
    });
  }

  async setActive(a: Actor, kind: RecurringKind, id: string, active: boolean) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const t = await this.load(tx, kind, id);
      await tx.query(`UPDATE recurring_documents SET is_active=$2, updated_at=now() WHERE id=$1`, [
        id,
        active,
      ]);
      await this.log(
        tx,
        id,
        active ? 'resumed' : 'stopped',
        `${t.name} ${active ? 'resumed' : 'stopped'}`,
      );
      return (await this.view(tx, kind, id))[0]!;
    });
  }

  /** Lets each one be issued without a person looking first. The route asks for the right to approve such a document. */
  async allowIssuing(a: Actor, kind: RecurringKind, id: string, allow: boolean) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const t = await this.load(tx, kind, id);
      await tx.query(
        `UPDATE recurring_documents SET auto_issue_by=$2, updated_at=now() WHERE id=$1`,
        [id, allow ? a.userId : null],
      );
      await this.log(
        tx,
        id,
        allow ? 'allowed' : 'review_required',
        `${t.name} ${allow ? 'may be issued by itself' : 'needs a review each time'}`,
      );
      return (await this.view(tx, kind, id))[0]!;
    });
  }

  /** Makes everything due by today, for one kind or, from the job, for both. */
  async runDue(tenantId: string, kind?: RecurringKind, job = false) {
    const run = <T>(fn: (tx: Tx) => Promise<T>) =>
      job ? this.db.forTenantJob(tenantId, fn) : this.db.forTenant(tenantId, fn);
    const due = await run(
      async (tx) =>
        (
          await tx.query(
            `SELECT id, kind FROM recurring_documents WHERE is_active AND next_date <= $1::date AND ($2::text IS NULL OR kind = $2) ORDER BY next_date, id`,
            [this.today(), kind ?? null],
          )
        ).rows as Array<{ id: string; kind: RecurringKind }>,
    );
    let created = 0;
    let issued = 0;
    const problems: Array<{ id: string; message: string }> = [];
    for (const d of due) {
      try {
        const r = await run(async (tx) => {
          const made = await this.runOne(tx, tenantId, d.kind, d.id);
          await this.exceptions.clear(tx, 'recurring_document', d.id);
          return made;
        });
        created += r.created;
        issued += r.issued;
      } catch (e) {
        // one that cannot be made (a customer since closed) must not stop the others
        if (!(e instanceof DomainError)) throw e;
        problems.push({ id: d.id, message: e.message });
        const reason = e.message;
        await run(async (tx) => {
          const t = await this.load(tx, d.kind, d.id);
          await this.exceptions.report(tx, tenantId, {
            source: 'recurring_document',
            sourceId: d.id,
            title: t.name as string,
            reason,
          });
        });
      }
    }
    return { created, issued, problems };
  }

  private async runOne(tx: Tx, tenantId: string, kind: RecurringKind, id: string) {
    const t = await this.load(tx, kind, id);
    let next = t.next as string | null;
    let created = 0;
    let issued = 0;
    const by: Actor = { tenantId, userId: t.created_by };
    const allowed =
      t.auto_issue_by !== null &&
      (
        await tx.query(`SELECT 1 FROM tenant_users WHERE user_id=$1 AND status='active'`, [
          t.auto_issue_by,
        ])
      ).rowCount !== 0;
    while (t.is_active && next && next <= this.today() && created < CATCH_UP) {
      const doc = await this.make(tx, by, t, next);
      let problem: string | null = null;
      if (allowed) {
        await tx.query('SAVEPOINT auto_issue');
        try {
          const as = { tenantId, userId: t.auto_issue_by as string };
          if (kind === 'invoice') await this.sales.issueIn(tx, as, doc.id);
          else await this.purchases.postBillIn(tx, as, doc.id);
          await tx.query('RELEASE SAVEPOINT auto_issue');
          issued++;
        } catch (e) {
          // it stays a draft for someone to look at: over the credit limit, or it needs approval
          if (!(e instanceof DomainError)) throw e;
          await tx.query('ROLLBACK TO SAVEPOINT auto_issue');
          problem = e.message;
        }
      }
      await tx.query(
        `INSERT INTO recurring_document_runs (id, tenant_id, recurring_id, run_date, document_id, problem) VALUES ($1,$2,$3,$4,$5,$6)`,
        [randomUUID(), tenantId, id, next, doc.id, problem],
      );
      created++;
      next = nextRun(t.first, t.frequency, next);
      if (t.last && next > t.last) next = null;
    }
    await tx.query(`UPDATE recurring_documents SET next_date=$2, updated_at=now() WHERE id=$1`, [
      id,
      next,
    ]);
    return { created, issued };
  }

  private log(tx: Tx, id: string, what: string, summary: string) {
    return this.audit.record(tx, {
      module: 'accounting',
      action: `recurring_document_${what}`,
      category: 'financial',
      entityType: 'recurring_document',
      entityId: id,
      summary: `Recurring ${summary}`,
    });
  }
}
