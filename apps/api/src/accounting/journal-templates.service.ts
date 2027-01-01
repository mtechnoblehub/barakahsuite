import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  JOURNAL_TYPES,
  type journalTemplateSchema,
  type JournalType,
  type TemplateFrequency,
} from '@barakah/contracts';
import type { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { Clock } from '../common/clock.js';
import { DomainError } from '../common/domain-error.js';
import { currentContext } from '../common/request-context.js';
import { DbService, type Tx } from '../db/db.service.js';
import { addMonths } from '../reports/statement-rows.js';
import { WorkflowService } from '../workflow/workflow.service.js';
import { PostingExceptionsService } from './posting-exceptions.service.js';
import { JournalsService } from './journals.service.js';
import type { Actor } from './sales.service.js';
import { fail, lagosDate } from './shared.js';

type Input = z.infer<typeof journalTemplateSchema>;
const STEP: Record<TemplateFrequency, number> = { monthly: 1, quarterly: 3, yearly: 12 };
/** Months made in one go when a schedule starts in the past or has been asleep. */
const CATCH_UP = 24;

/** The schedule's first date after `after`. Always counted from the start, so the 31st comes back after February. */
export function nextRun(first: string, frequency: TemplateFrequency, after: string): string {
  for (let n = 0; ; n++) {
    const d = addMonths(first, n * STEP[frequency]);
    if (d > after) return d;
  }
}

/** Journals kept to be used again: by hand, or one for each date of a schedule. */
@Injectable()
export class JournalTemplatesService {
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(JournalsService) private readonly journals: JournalsService,
    @Inject(WorkflowService) private readonly wf: WorkflowService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(Clock) private readonly clock: Clock,
    @Inject(PostingExceptionsService) private readonly exceptions: PostingExceptionsService,
  ) {
    this.exceptions.handle('journal_template', (a, id) =>
      this.db.forTenant(a.tenantId, (tx) => this.runOne(tx, a.tenantId, id)),
    );
  }
  private today = () => lagosDate(this.clock.now());

  private async view(tx: Tx, id?: string) {
    const r = await tx.query(
      `SELECT t.*, t.first_date::text AS first, t.next_date::text AS next, t.end_date::text AS last, c.name AS created_name, p.name AS auto_name,
              (SELECT json_agg(x) FROM (
                 SELECT r.run_date::text AS date, r.problem, m.id AS "journalId", m.number, w.state FROM journal_template_runs r
                   JOIN manual_journals m ON m.id = r.journal_id JOIN workflow_instances w ON w.id = m.workflow_id
                  WHERE r.template_id = t.id ORDER BY r.run_date DESC LIMIT 6) x) AS runs
         FROM journal_templates t LEFT JOIN users c ON c.id = t.created_by LEFT JOIN users p ON p.id = t.auto_post_by
        WHERE $1::uuid IS NULL OR t.id = $1 ORDER BY t.is_active DESC, t.next_date NULLS LAST, t.name`,
      [id ?? null],
    );
    const today = this.today();
    return r.rows.map((x) => ({
      id: x.id as string,
      name: x.name as string,
      memo: x.memo as string,
      type: x.journal_type as JournalType,
      typeName: JOURNAL_TYPES[x.journal_type as JournalType],
      lines: x.lines as Input['lines'],
      total: (x.lines as Input['lines']).reduce((t, l) => t + BigInt(l.debit ?? 0), 0n).toString(),
      frequency: x.frequency as TemplateFrequency | null,
      firstDate: x.first as string | null,
      nextDate: x.next as string | null,
      endDate: x.last as string | null,
      isActive: x.is_active as boolean,
      due: Boolean(x.is_active && x.next && x.next <= today),
      postsItself: x.auto_post_by !== null,
      allowedBy: x.auto_name as string | null,
      createdBy: x.created_name as string | null,
      runs: (x.runs ?? []) as Array<{
        date: string;
        problem: string | null;
        journalId: string;
        number: string;
        state: string;
      }>,
    }));
  }

  list(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => ({ templates: await this.view(tx) }));
  }

  private async load(tx: Tx, id: string) {
    const t = (
      await tx.query(
        `SELECT *, first_date::text AS first, next_date::text AS next, end_date::text AS last FROM journal_templates WHERE id=$1 FOR UPDATE`,
        [id],
      )
    ).rows[0];
    if (!t) throw fail('TEMPLATE_NOT_FOUND', 404, 'Recurring journal not found');
    return t;
  }

  async save(a: Actor, i: Input, id?: string) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const type = i.type ?? 'J01';
      // checked as a journal would be, so a template that can never work is not kept
      const { lines } = await this.journals.cleanLines(tx, {
        date: i.firstDate ?? this.today(),
        memo: i.memo,
        type,
        lines: i.lines,
      });
      const old = id ? await this.load(tx, id) : null;
      let next = i.firstDate ?? null;
      if (id && i.frequency && i.firstDate) {
        const last = (
          await tx.query(
            `SELECT MAX(run_date)::text AS d FROM journal_template_runs WHERE template_id=$1`,
            [id],
          )
        ).rows[0].d as string | null;
        // dates already done are not done again
        if (last && last >= i.firstDate) next = nextRun(i.firstDate, i.frequency, last);
      }
      if (next && i.endDate && next > i.endDate) next = null;
      const key = id ?? randomUUID();
      const values = [
        key,
        i.name,
        i.memo,
        type,
        JSON.stringify(lines),
        i.frequency ?? null,
        i.firstDate ?? null,
        next,
        i.endDate ?? null,
      ];
      if (old)
        // what was allowed to post by itself was the journal as it read then
        await tx.query(
          `UPDATE journal_templates SET name=$2, memo=$3, journal_type=$4, lines=$5::jsonb, frequency=$6, first_date=$7, next_date=$8, end_date=$9,
                  auto_post_by=NULL, auto_post_at=NULL, created_by=$10, updated_at=now() WHERE id=$1`,
          [...values, a.userId],
        );
      else
        await tx.query(
          `INSERT INTO journal_templates (id, name, memo, journal_type, lines, frequency, first_date, next_date, end_date, created_by, tenant_id)
           VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9,$10,$11)`,
          [...values, a.userId, a.tenantId],
        );
      await this.audit.record(tx, {
        module: 'accounting',
        action: old ? 'journal_template_edited' : 'journal_template_created',
        category: 'financial',
        entityType: 'journal_template',
        entityId: key,
        summary: `Recurring journal ${i.name} ${old ? 'changed' : 'created'}`,
      });
      return (await this.view(tx, key))[0]!;
    });
  }

  async setActive(a: Actor, id: string, active: boolean) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const t = await this.load(tx, id);
      await tx.query(`UPDATE journal_templates SET is_active=$2, updated_at=now() WHERE id=$1`, [
        id,
        active,
      ]);
      await this.audit.record(tx, {
        module: 'accounting',
        action: active ? 'journal_template_resumed' : 'journal_template_stopped',
        category: 'financial',
        entityType: 'journal_template',
        entityId: id,
        summary: `Recurring journal ${t.name} ${active ? 'resumed' : 'stopped'}`,
      });
      return (await this.view(tx, id))[0]!;
    });
  }

  /** Lets a schedule post without a review each time. Whoever allows it must be able to approve such a journal. */
  async allowPosting(a: Actor, id: string, allow: boolean) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const t = await this.load(tx, id);
      if (allow) {
        if (!t.frequency)
          throw fail('NOT_SCHEDULED', 409, 'Only a journal on a schedule can post by itself');
        const c = currentContext();
        const rules = await this.wf.settingsFor(tx, 'journal');
        const owner = c?.roleKey === 'owner';
        if (rules.approverRoleId && c?.roleId !== rules.approverRoleId && !owner)
          throw fail(
            'NOT_AN_APPROVER',
            403,
            'Only the role your company chose for approvals can allow this',
          );
        if (rules.separationOfDuties && t.created_by === a.userId && !owner)
          throw fail(
            'SEPARATION_OF_DUTIES',
            403,
            'The person who prepared this cannot allow it. Ask someone else',
          );
      }
      await tx.query(
        `UPDATE journal_templates SET auto_post_by=$2, auto_post_at=$3, updated_at=now() WHERE id=$1`,
        [id, allow ? a.userId : null, allow ? this.clock.now().toISOString() : null],
      );
      await this.audit.record(tx, {
        module: 'accounting',
        action: allow ? 'journal_template_allowed' : 'journal_template_review_required',
        category: 'financial',
        entityType: 'journal_template',
        entityId: id,
        summary: `Recurring journal ${t.name} ${allow ? 'may post by itself' : 'needs a review each time'}`,
      });
      return (await this.view(tx, id))[0]!;
    });
  }

  /** A draft from a template, for a date the person chooses. */
  async use(a: Actor, id: string, date?: string) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const t = await this.load(tx, id);
      return this.journals.createIn(tx, a, {
        date: date ?? this.today(),
        memo: t.memo,
        type: t.journal_type,
        lines: t.lines,
      });
    });
  }

  /** Makes every journal due by today: drafts to review, or posted where that was allowed. */
  async runDue(tenantId: string, job = false) {
    const run = <T>(fn: (tx: Tx) => Promise<T>) =>
      job ? this.db.forTenantJob(tenantId, fn) : this.db.forTenant(tenantId, fn);
    const due = await run(async (tx) =>
      (
        await tx.query(
          `SELECT id FROM journal_templates WHERE is_active AND next_date <= $1::date ORDER BY next_date, id`,
          [this.today()],
        )
      ).rows.map((x) => x.id as string),
    );
    let created = 0;
    let posted = 0;
    const problems: Array<{ id: string; message: string }> = [];
    for (const id of due) {
      try {
        const r = await run(async (tx) => {
          const made = await this.runOne(tx, tenantId, id);
          await this.exceptions.clear(tx, 'journal_template', id);
          return made;
        });
        created += r.created;
        posted += r.posted;
      } catch (e) {
        // one that cannot be made (an account since closed) must not stop the others
        if (!(e instanceof DomainError)) throw e;
        problems.push({ id, message: e.message });
        const reason = e.message;
        await run(async (tx) => {
          const t = await this.load(tx, id);
          await this.exceptions.report(tx, tenantId, {
            source: 'journal_template',
            sourceId: id,
            title: t.name as string,
            reason,
          });
        });
      }
    }
    return { created, posted, problems };
  }

  private async runOne(tx: Tx, tenantId: string, id: string) {
    const t = await this.load(tx, id);
    let next = t.next as string | null;
    let created = 0;
    let posted = 0;
    const by: Actor = { tenantId, userId: t.created_by };
    const allowed =
      t.auto_post_by !== null &&
      (
        await tx.query(`SELECT 1 FROM tenant_users WHERE user_id=$1 AND status='active'`, [
          t.auto_post_by,
        ])
      ).rowCount !== 0;
    while (t.is_active && next && next <= this.today() && created < CATCH_UP) {
      const j = await this.journals.createIn(tx, by, {
        date: next,
        memo: t.memo,
        type: t.journal_type,
        lines: t.lines,
        allowDuplicate: true,
      });
      let problem: string | null = null;
      if (allowed) {
        await tx.query('SAVEPOINT auto_post');
        try {
          const step = (action: string) =>
            this.wf.transitionSystem(
              tx,
              tenantId,
              j.workflowId,
              action,
              `Allowed on the recurring journal ${t.name}`,
              t.auto_post_by,
            );
          await step('submit');
          if ((await step('approve')).state !== 'approved')
            throw fail('NEEDS_ANOTHER_APPROVAL', 409, 'It needs one more approval');
          await this.journals.postIn(tx, { tenantId, userId: t.auto_post_by }, j.id, true);
          await tx.query('RELEASE SAVEPOINT auto_post');
          posted++;
        } catch (e) {
          if (!(e instanceof DomainError)) throw e;
          await tx.query('ROLLBACK TO SAVEPOINT auto_post');
          problem = e.message;
        }
      }
      await tx.query(
        `INSERT INTO journal_template_runs (id, tenant_id, template_id, run_date, journal_id, problem) VALUES ($1,$2,$3,$4,$5,$6)`,
        [randomUUID(), tenantId, id, next, j.id, problem],
      );
      created++;
      next = nextRun(t.first, t.frequency, next);
      if (t.last && next > t.last) next = null;
    }
    await tx.query(`UPDATE journal_templates SET next_date=$2, updated_at=now() WHERE id=$1`, [
      id,
      next,
    ]);
    return { created, posted };
  }
}
