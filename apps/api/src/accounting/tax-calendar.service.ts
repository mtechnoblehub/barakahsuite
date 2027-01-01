import { Inject, Injectable, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import {
  MONTHLY_TAX_KEYS,
  MONTHLY_TAXES,
  type MonthlyTax,
  TAX_FILING_TYPES,
  type TaxFilingType,
  TAXES,
  type taxCalendarSchema,
  taxDueDate,
} from '@barakah/contracts';
import type { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { Clock } from '../common/clock.js';
import { type Env, ENV } from '../config/env.js';
import { DbService, type Tx } from '../db/db.service.js';
import { Logger } from '../logger/logger.js';
import { formatNaira } from '../notifications/format.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { membersWithPermission } from '../notifications/recipients.js';
import { WorkerDbService } from '../notifications/worker-db.service.js';
import { lagosDate } from './shared.js';

interface Actor {
  tenantId: string;
  userId: string;
}

const monthsFrom = (today: string, by: number) => {
  const [y, m] = today.split('-').map(Number) as [number, number];
  return new Date(Date.UTC(y, m - 1 + by, 1)).toISOString().slice(0, 7);
};
const monthEnd = (month: string) => taxDueDate(month, 31, 0);
const daysTo = (today: string, due: string) =>
  Math.round((Date.parse(due) - Date.parse(today)) / 86_400_000);

/** Which reminder a due date calls for today. The last one goes out for a week, in case the job missed a day. */
export function taxReminder(days: number): 'due_14' | 'due_3' | 'due_today' | 'overdue' | null {
  if (days > 14 || days < -7) return null;
  if (days > 3) return 'due_14';
  if (days > 0) return 'due_3';
  return days === 0 ? 'due_today' : 'overdue';
}

/** When each monthly tax is due, and telling the people who pay it in good time. */
@Injectable()
export class TaxCalendarService implements OnApplicationBootstrap, OnModuleDestroy {
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(DbService) private readonly db: DbService,
    @Inject(WorkerDbService) private readonly worker: WorkerDbService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(NotificationsService) private readonly notify: NotificationsService,
    @Inject(Clock) private readonly clock: Clock,
    @Inject(Logger) private readonly log: Logger,
  ) {}

  onApplicationBootstrap(): void {
    if (this.env.JOBS_ENABLED !== 'true' || !this.worker.enabled) return;
    this.timer = setInterval(
      () => void this.tick().catch((err) => this.log.error({ err }, 'tax reminders failed')),
      60 * 60_000,
    );
  }
  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** Owed for everything up to the end of a month, after whatever has been paid since. */
  private async owed(tx: Tx, tax: MonthlyTax, end: string) {
    const r = await tx.query(
      `SELECT COALESCE(SUM(l.credit - l.debit), 0) AS v FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id
        WHERE l.account_id = (SELECT account_id FROM account_mappings WHERE key=$1)
          AND (e.entry_date <= $2::date OR e.source_type = 'tax_payment')`,
      [TAXES[tax].key, end],
    );
    const v = BigInt(r.rows[0].v);
    return v > 0n ? v : 0n;
  }

  private async settings(tx: Tx) {
    const rows = (await tx.query(`SELECT * FROM tax_calendar`)).rows;
    return MONTHLY_TAX_KEYS.map((tax) => {
      const own = rows.find((r) => r.tax === tax);
      return {
        tax,
        label: TAXES[tax].label,
        dueDay: Number(own?.due_day ?? MONTHLY_TAXES[tax].dueDay),
        monthsAfter: Number(own?.months_after ?? MONTHLY_TAXES[tax].monthsAfter),
        isActive: own?.is_active === true,
      };
    });
  }

  view(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const today = lagosDate(this.clock.now());
      const taxes = [];
      for (const s of await this.settings(tx)) {
        // the first date still to come
        let by = -s.monthsAfter;
        while (taxDueDate(monthsFrom(today, by), s.dueDay, s.monthsAfter) < today) by++;
        const month = monthsFrom(today, by);
        const end = monthEnd(month);
        taxes.push({
          ...s,
          nextMonth: month,
          nextDue: taxDueDate(month, s.dueDay, s.monthsAfter),
          owed: (await this.owed(tx, s.tax, end < today ? end : today)).toString(),
        });
      }
      return { taxes };
    });
  }

  async save(a: Actor, i: z.infer<typeof taxCalendarSchema>) {
    await this.db.forTenant(a.tenantId, async (tx) => {
      await tx.query(
        `INSERT INTO tax_calendar (tenant_id, tax, due_day, months_after, is_active, updated_by) VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (tenant_id, tax) DO UPDATE SET due_day=EXCLUDED.due_day, months_after=EXCLUDED.months_after,
           is_active=EXCLUDED.is_active, updated_by=EXCLUDED.updated_by, updated_at=now()`,
        [a.tenantId, i.tax, i.dueDay, i.monthsAfter, i.isActive, a.userId],
      );
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'tax_calendar_changed',
        category: 'financial',
        entityType: 'tax_calendar',
        entityId: a.tenantId,
        summary: `${TAXES[i.tax].label} reminders ${i.isActive ? `on, due on day ${i.dueDay}` : 'off'}`,
      });
    });
    return this.view(a.tenantId);
  }

  async tick(): Promise<{ sent: number }> {
    const out = { sent: 0 };
    if (this.running || !this.worker.enabled) return out;
    this.running = true;
    try {
      const tenants = await this.worker.run(async (tx) =>
        (
          await tx.query(
            `SELECT DISTINCT tenant_id FROM subscriptions WHERE status IN ('trialing','active','past_due')`,
          )
        ).rows.map((r) => r.tenant_id as string),
      );
      const today = lagosDate(this.clock.now());
      for (const tenantId of tenants) {
        try {
          out.sent += await this.db.forTenantJob(tenantId, (tx) =>
            this.remindIn(tx, tenantId, today),
          );
        } catch (err) {
          this.log.error({ err, tenantId }, 'tax reminders failed for a business');
        }
      }
      return out;
    } finally {
      this.running = false;
    }
  }

  async remindIn(tx: Tx, tenantId: string, today: string): Promise<number> {
    const due: Array<{ subject: string; date: string; name: string; about: string; link: string }> =
      [];
    for (const s of await this.settings(tx)) {
      if (!s.isActive) continue;
      for (let by = -s.monthsAfter - 1; by <= 1 - s.monthsAfter; by++) {
        const month = monthsFrom(today, by);
        const date = taxDueDate(month, s.dueDay, s.monthsAfter);
        if (!taxReminder(daysTo(today, date))) continue;
        const owed = await this.owed(tx, s.tax, monthEnd(month));
        if (owed === 0n) continue;
        due.push({
          subject: `${s.tax}:${month}`,
          date,
          name: `${s.label} for ${month}`,
          about: `Your books show ${formatNaira(owed)} still to pay, before any credit you can use.`,
          link: '/accounting/tax',
        });
      }
    }
    const filings = await tx.query(
      `SELECT id, number, tax_type, period_label, due_date::text AS d FROM tax_filings
        WHERE status IN ('draft','accrued') AND due_date BETWEEN $1::date - 7 AND $1::date + 14`,
      [today],
    );
    for (const f of filings.rows)
      due.push({
        subject: `filing:${f.id}`,
        date: f.d as string,
        name: `${TAX_FILING_TYPES[f.tax_type as TaxFilingType]} return for ${f.period_label}`,
        about: `${f.number} is not marked as filed yet.`,
        link: '/accounting/tax-compliance',
      });
    let sent = 0;
    let people: Awaited<ReturnType<typeof membersWithPermission>> | undefined;
    for (const d of due) {
      const kind = taxReminder(daysTo(today, d.date))!;
      const claimed = await tx.query(
        `INSERT INTO accounting_reminders (tenant_id, kind, subject, due_date) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING 1`,
        [tenantId, kind, d.subject, d.date],
      );
      if (!claimed.rowCount) continue;
      people ??= await membersWithPermission(tx, 'accounting:payment:approve');
      const title =
        kind === 'overdue'
          ? `Overdue: ${d.name}`
          : kind === 'due_today'
            ? `Due today: ${d.name}`
            : `Due on ${d.date}: ${d.name}`;
      for (const m of people)
        await this.notify.create(tx, tenantId, {
          userId: m.userId,
          email: m.email,
          category: 'reminders',
          title,
          body: kind === 'overdue' ? `It was due on ${d.date}. ${d.about}` : d.about,
          link: d.link,
        });
      sent++;
    }
    return sent;
  }
}
