import { Inject, Injectable, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { Clock } from '../common/clock.js';
import { type Env, ENV } from '../config/env.js';
import { Logger } from '../logger/logger.js';
import { WorkerDbService } from '../notifications/worker-db.service.js';
import { ChartService } from './chart.service.js';
import { JournalTemplatesService } from './journal-templates.service.js';
import { RecurringDocumentsService } from './recurring-documents.service.js';
import { SchedulesService } from './schedules.service.js';
import { lagosDate } from './shared.js';

/** Makes the recurring journals, invoices and bills that have come due, and posts due schedules, for every business. */
@Injectable()
export class JournalTemplateJobs implements OnApplicationBootstrap, OnModuleDestroy {
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(WorkerDbService) private readonly worker: WorkerDbService,
    @Inject(JournalTemplatesService) private readonly templates: JournalTemplatesService,
    @Inject(RecurringDocumentsService) private readonly documents: RecurringDocumentsService,
    @Inject(ChartService) private readonly chart: ChartService,
    @Inject(SchedulesService) private readonly schedules: SchedulesService,
    @Inject(Clock) private readonly clock: Clock,
    @Inject(Logger) private readonly log: Logger,
  ) {}

  onApplicationBootstrap(): void {
    if (this.env.JOBS_ENABLED !== 'true' || !this.worker.enabled) return;
    this.timer = setInterval(
      () => void this.tick().catch((err) => this.log.error({ err }, 'recurring journals failed')),
      30 * 60_000,
    );
  }
  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async tick(): Promise<{ created: number; posted: number }> {
    const out = { created: 0, posted: 0 };
    if (this.running || !this.worker.enabled) return out;
    this.running = true;
    try {
      const rules = (
        await this.worker.run((tx) =>
          tx.query<{ tenant_id: string }>(
            `SELECT DISTINCT tenant_id FROM posting_rule_versions WHERE applied_at IS NULL AND cancelled_at IS NULL AND effective_from <= $1::date`,
            [lagosDate(this.clock.now())],
          ),
        )
      ).rows;
      for (const { tenant_id } of rules) {
        try {
          await this.chart.applyRulesFor(tenant_id);
        } catch (err) {
          this.log.error({ err, tenantId: tenant_id }, 'posting rules failed for a business');
        }
      }
      const due = (
        await this.worker.run((tx) =>
          tx.query<{ tenant_id: string }>(
            `SELECT DISTINCT tenant_id FROM journal_templates WHERE is_active AND next_date <= $1::date`,
            [lagosDate(this.clock.now())],
          ),
        )
      ).rows;
      for (const { tenant_id } of due) {
        try {
          const r = await this.templates.runDue(tenant_id, true);
          out.created += r.created;
          out.posted += r.posted;
          for (const p of r.problems)
            this.log.warn({ tenantId: tenant_id, ...p }, 'recurring journal could not be made');
        } catch (err) {
          this.log.error({ err, tenantId: tenant_id }, 'recurring journals failed for a business');
        }
      }
      const documents = (
        await this.worker.run((tx) =>
          tx.query<{ tenant_id: string }>(
            `SELECT DISTINCT tenant_id FROM recurring_documents WHERE is_active AND next_date <= $1::date`,
            [lagosDate(this.clock.now())],
          ),
        )
      ).rows;
      for (const { tenant_id } of documents) {
        try {
          const r = await this.documents.runDue(tenant_id, undefined, true);
          out.created += r.created;
          out.posted += r.issued;
          for (const p of r.problems)
            this.log.warn({ tenantId: tenant_id, ...p }, 'recurring document could not be made');
        } catch (err) {
          this.log.error({ err, tenantId: tenant_id }, 'recurring documents failed for a business');
        }
      }
      const scheduled = (
        await this.worker.run((tx) =>
          tx.query<{ tenant_id: string }>(
            `SELECT DISTINCT tenant_id FROM accounting_schedules WHERE status = 'active' AND auto_post_by IS NOT NULL AND start_date <= $1::date`,
            [lagosDate(this.clock.now())],
          ),
        )
      ).rows;
      for (const { tenant_id } of scheduled) {
        try {
          out.posted += (await this.schedules.postDueByItself(tenant_id)).posted;
        } catch (err) {
          this.log.error({ err, tenantId: tenant_id }, 'schedules failed for a business');
        }
      }
      return out;
    } finally {
      this.running = false;
    }
  }

  /** On-demand single-tenant runner for recurring journals, recurring invoices/bills, active schedules, and effective posting rules. */
  async runDueForTenant(a: { tenantId: string; userId: string }) {
    let postingRulesApplied = false;
    try {
      await this.chart.applyRulesFor(a.tenantId);
      postingRulesApplied = true;
    } catch (err) {
      this.log.error({ err, tenantId: a.tenantId }, 'on-demand posting rules failed');
    }

    const tpl = await this.templates.runDue(a.tenantId, false);
    const doc = await this.documents.runDue(a.tenantId, undefined, false);
    const sch = await this.schedules.runDue(a);

    return {
      asOf: lagosDate(this.clock.now()),
      postingRulesApplied,
      recurringJournals: { created: tpl.created, posted: tpl.posted, problems: tpl.problems },
      recurringDocuments: { created: doc.created, issued: doc.issued, problems: doc.problems },
      schedules: { posted: sch.count, failed: 0 },
    };
  }
}
