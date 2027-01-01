import { Inject, Injectable } from '@nestjs/common';
import { EntitlementsService } from '../access/entitlements.service.js';
import { AuditService } from '../audit/audit.service.js';
import { Clock } from '../common/clock.js';
import { DomainError } from '../common/domain-error.js';
import { type Env, ENV } from '../config/env.js';
import { DbService, type Tx } from '../db/db.service.js';
import { EventsService } from '../workflow/events.service.js';
import { FREE_PLAN_KEY } from './plans.js';

export interface FreeTierDocBreakdown {
  invoices: number;
  receipts: number;
  creditNotes: number;
  bills: number;
  expenses: number;
  journals: number;
  waybills: number;
}

export interface FreeTierQuotaMeter {
  used: number;
  limit: number;
  remaining: number;
  percentUsed: number;
  limitReached: boolean;
}

export interface FreeTierQuotaStatus {
  limit: number;
  used: number;
  remaining: number;
  percentUsed: number;
  limitReached: boolean;
  cycleEnded: boolean;
  cycleStartedAt: string;
  cycleEndsAt: string;
  exportDownloadedAt: string | null;
  canResetNow: boolean;
  lastResetAt: string | null;
  resetCount: number;
  breakdown: FreeTierDocBreakdown;
  supplierBills: FreeTierQuotaMeter;
  customers: FreeTierQuotaMeter;
  suppliers: FreeTierQuotaMeter;
}

export type QuotaReminderTier = '80' | '95' | '100' | null;

const EXPORT_VALID_MS = 7 * 86_400_000; // 7 days after downloading backup

/** Calendar-month window [1st of this month 00:00 UTC, 1st of next month 00:00 UTC). */
export function currentMonthWindow(now: Date): { start: Date; end: Date } {
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0, 0));
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, 0, 0, 0, 0));
  return { start, end };
}

function formatResetDate(d: Date): string {
  return d.toLocaleDateString('en-NG', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

/** Pure calculation helper — unit-tested directly without a live DB. */
export function computeFreeTierMetrics(input: {
  used: number;
  limit: number;
  now: Date;
  cycleStartedAt: Date;
  cycleEndsAt: Date;
  exportDownloadedAt: Date | null;
}): {
  remaining: number;
  percentUsed: number;
  limitReached: boolean;
  cycleEnded: boolean;
  canResetNow: boolean;
  dueReminder: QuotaReminderTier;
} {
  const limit = Math.max(1, input.limit);
  const used = Math.max(0, input.used);
  const remaining = Math.max(0, limit - used);
  const percentUsed = Math.min(100, Math.round((used / limit) * 100));
  const limitReached = used >= limit;
  const cycleEnded = input.now.getTime() >= input.cycleEndsAt.getTime();

  const canResetNow = Boolean(
    input.exportDownloadedAt &&
      input.exportDownloadedAt.getTime() >= input.cycleStartedAt.getTime() &&
      input.now.getTime() - input.exportDownloadedAt.getTime() <= EXPORT_VALID_MS,
  );

  let dueReminder: QuotaReminderTier = null;
  if (limitReached || cycleEnded) dueReminder = '100';
  else if (percentUsed >= 95) dueReminder = '95';
  else if (percentUsed >= 80) dueReminder = '80';

  return { remaining, percentUsed, limitReached, cycleEnded, canResetNow, dueReminder };
}

@Injectable()
export class FreeTierQuotaService {
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(EntitlementsService) private readonly entitlements: EntitlementsService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(EventsService) private readonly events: EventsService,
    @Inject(Clock) private readonly clock: Clock,
    @Inject(ENV) private readonly env: Env,
  ) {}

  get limit(): number {
    return this.env.FREE_TIER_DOC_LIMIT ?? 125;
  }

  get billLimit(): number {
    return this.env.FREE_TIER_BILL_LIMIT ?? 15;
  }

  get customerLimit(): number {
    return this.env.FREE_TIER_CUSTOMER_LIMIT ?? 100;
  }

  get supplierLimit(): number {
    return this.env.FREE_TIER_SUPPLIER_LIMIT ?? 25;
  }

  private meter(used: number, limit: number): FreeTierQuotaMeter {
    const safeLimit = Math.max(1, limit);
    const safeUsed = Math.max(0, used);
    return {
      used: safeUsed,
      limit: safeLimit,
      remaining: Math.max(0, safeLimit - safeUsed),
      percentUsed: Math.min(100, Math.round((safeUsed / safeLimit) * 100)),
      limitReached: safeUsed >= safeLimit,
    };
  }

  private async countActiveContactsInTx(tx: Tx): Promise<{ customers: number; suppliers: number }> {
    const r = (
      await tx.query<{ customers: number; suppliers: number }>(
        `SELECT
           count(*) FILTER (WHERE is_customer AND is_active)::int AS customers,
           count(*) FILTER (WHERE is_supplier AND is_active)::int AS suppliers
         FROM contacts`,
      )
    ).rows[0]!;
    return {
      customers: Number(r.customers ?? 0),
      suppliers: Number(r.suppliers ?? 0),
    };
  }

  private async ensureCycleRow(tx: Tx, tenantId: string) {
    const now = this.clock.now();
    const { start, end } = currentMonthWindow(now);
    const existing = (
      await tx.query<{
        cycle_started_at: Date;
        cycle_ends_at: Date;
        reminder_80_sent_at: Date | null;
        reminder_95_sent_at: Date | null;
        reminder_100_sent_at: Date | null;
        last_export_downloaded_at: Date | null;
        last_reset_at: Date | null;
        reset_count: number;
      }>(`SELECT * FROM free_tier_quota_cycles WHERE tenant_id = $1`, [tenantId])
    ).rows[0];
    if (existing) {
      const storedStart = new Date(existing.cycle_started_at);
      const storedEnd = new Date(existing.cycle_ends_at);
      // Automatically roll over into the current calendar month (and migrate legacy 365-day cycles).
      if (
        storedEnd.getTime() <= now.getTime() ||
        storedStart.getTime() < start.getTime() ||
        storedEnd.getTime() > end.getTime()
      ) {
        return (
          await tx.query<{
            cycle_started_at: Date;
            cycle_ends_at: Date;
            reminder_80_sent_at: Date | null;
            reminder_95_sent_at: Date | null;
            reminder_100_sent_at: Date | null;
            last_export_downloaded_at: Date | null;
            last_reset_at: Date | null;
            reset_count: number;
          }>(
            `UPDATE free_tier_quota_cycles
                SET cycle_started_at = $2,
                    cycle_ends_at = $3,
                    reminder_80_sent_at = NULL,
                    reminder_95_sent_at = NULL,
                    reminder_100_sent_at = NULL,
                    updated_at = now()
              WHERE tenant_id = $1
              RETURNING *`,
            [tenantId, start, end],
          )
        ).rows[0]!;
      }
      return existing;
    }

    return (
      await tx.query<{
        cycle_started_at: Date;
        cycle_ends_at: Date;
        reminder_80_sent_at: Date | null;
        reminder_95_sent_at: Date | null;
        reminder_100_sent_at: Date | null;
        last_export_downloaded_at: Date | null;
        last_reset_at: Date | null;
        reset_count: number;
      }>(
        `INSERT INTO free_tier_quota_cycles (tenant_id, cycle_started_at, cycle_ends_at)
         VALUES ($1, $2, $3)
         ON CONFLICT (tenant_id) DO UPDATE SET updated_at = now()
         RETURNING *`,
        [tenantId, start, end],
      )
    ).rows[0]!;
  }

  private async countDocumentsInTx(tx: Tx, since: Date): Promise<FreeTierDocBreakdown> {
    const r = (
      await tx.query<{
        invoices: number;
        receipts: number;
        credit_notes: number;
        bills: number;
        expenses: number;
        journals: number;
        waybills: number;
      }>(
        `SELECT
           (SELECT count(*)::int FROM sales_invoices  WHERE created_at >= $1) AS invoices,
           (SELECT count(*)::int FROM receipts        WHERE created_at >= $1) AS receipts,
           (SELECT count(*)::int FROM credit_notes    WHERE created_at >= $1) AS credit_notes,
           (SELECT count(*)::int FROM bills           WHERE created_at >= $1) AS bills,
           (SELECT count(*)::int FROM expense_claims  WHERE created_at >= $1) AS expenses,
           (SELECT count(*)::int FROM manual_journals WHERE created_at >= $1) AS journals,
           (SELECT count(*)::int FROM waybills        WHERE created_at >= $1) AS waybills`,
        [since],
      )
    ).rows[0]!;
    return {
      invoices: Number(r.invoices ?? 0),
      receipts: Number(r.receipts ?? 0),
      creditNotes: Number(r.credit_notes ?? 0),
      bills: Number(r.bills ?? 0),
      expenses: Number(r.expenses ?? 0),
      journals: Number(r.journals ?? 0),
      waybills: Number(r.waybills ?? 0),
    };
  }

  async getQuotaStatusInTx(tx: Tx, tenantId: string): Promise<FreeTierQuotaStatus | null> {
    const ent = await this.entitlements.snapshotInTx(tx);
    if (ent.planKey !== FREE_PLAN_KEY) return null;

    const cycle = await this.ensureCycleRow(tx, tenantId);
    const [breakdown, contacts] = await Promise.all([
      this.countDocumentsInTx(tx, new Date(cycle.cycle_started_at)),
      this.countActiveContactsInTx(tx),
    ]);
    // Shared 125 monthly sales-document limit (invoices/quick sales, receipts, credit notes)
    const used = breakdown.invoices + breakdown.receipts + breakdown.creditNotes;
    const supplierBills = this.meter(breakdown.bills, this.billLimit);
    const customers = this.meter(contacts.customers, this.customerLimit);
    const suppliers = this.meter(contacts.suppliers, this.supplierLimit);

    const metrics = computeFreeTierMetrics({
      used,
      limit: this.limit,
      now: this.clock.now(),
      cycleStartedAt: new Date(cycle.cycle_started_at),
      cycleEndsAt: new Date(cycle.cycle_ends_at),
      exportDownloadedAt: cycle.last_export_downloaded_at
        ? new Date(cycle.last_export_downloaded_at)
        : null,
    });

    return {
      limit: this.limit,
      used,
      remaining: metrics.remaining,
      percentUsed: metrics.percentUsed,
      limitReached: metrics.limitReached,
      cycleEnded: metrics.cycleEnded,
      cycleStartedAt: new Date(cycle.cycle_started_at).toISOString(),
      cycleEndsAt: new Date(cycle.cycle_ends_at).toISOString(),
      exportDownloadedAt: cycle.last_export_downloaded_at
        ? new Date(cycle.last_export_downloaded_at).toISOString()
        : null,
      canResetNow: metrics.canResetNow,
      lastResetAt: cycle.last_reset_at ? new Date(cycle.last_reset_at).toISOString() : null,
      resetCount: Number(cycle.reset_count ?? 0),
      breakdown,
      supplierBills,
      customers,
      suppliers,
    };
  }

  async getQuotaStatus(tenantId: string): Promise<FreeTierQuotaStatus | null> {
    return this.db.forTenant(tenantId, (tx) => this.getQuotaStatusInTx(tx, tenantId));
  }

  async getQuotaWithHistory(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const quota = await this.getQuotaStatusInTx(tx, tenantId);
      const history = (
        await tx.query<{
          id: string;
          documents_wiped: number;
          export_downloaded_at: Date | null;
          created_at: Date;
        }>(
          `SELECT id, documents_wiped, export_downloaded_at, created_at
             FROM free_tier_reset_history
            ORDER BY created_at DESC
            LIMIT 20`,
        )
      ).rows.map((r) => ({
        id: r.id,
        documentsWiped: Number(r.documents_wiped),
        exportDownloadedAt: r.export_downloaded_at ? r.export_downloaded_at.toISOString() : null,
        createdAt: r.created_at.toISOString(),
      }));
      return { quota, history };
    });
  }

  /**
   * Called inside sales document-creation transactions (invoices, quick sales, receipts, credit notes).
   * Blocks new documents once a Free-tier business hits its monthly 125-document cap until next month or upgrade.
   */
  async assertWithinDocumentLimit(tx: Tx, tenantId: string): Promise<void> {
    const ent = await this.entitlements.snapshotInTx(tx);
    if (ent.planKey !== FREE_PLAN_KEY) return;

    const status = await this.getQuotaStatusInTx(tx, tenantId);
    if (!status) return;

    if (status.limitReached) {
      const nextReset = formatResetDate(new Date(status.cycleEndsAt));
      throw new DomainError(
        'FREE_DOC_LIMIT_REACHED',
        402,
        `You have reached your Free Bookkeeping limit of ${status.limit.toLocaleString()} sales documents for this month. Upgrade in Plan & Billing to continue right away, or wait until ${nextReset} when your monthly allowance resets.`,
      );
    }
  }

  /** Enforces the 15 monthly supplier bills limit on Free Bookkeeping. */
  async assertWithinBillLimit(tx: Tx, tenantId: string): Promise<void> {
    const ent = await this.entitlements.snapshotInTx(tx);
    if (ent.planKey !== FREE_PLAN_KEY) return;
    const status = await this.getQuotaStatusInTx(tx, tenantId);
    if (!status) return;
    if (status.supplierBills.limitReached) {
      const nextReset = formatResetDate(new Date(status.cycleEndsAt));
      throw new DomainError(
        'FREE_BILL_LIMIT_REACHED',
        402,
        `You have reached your Free Bookkeeping limit of ${status.supplierBills.limit.toLocaleString()} supplier bills for this month. Upgrade in Plan & Billing to continue right away, or wait until ${nextReset} when your monthly allowance resets.`,
      );
    }
  }

  /** Enforces 100 active customers and 25 active suppliers on Free Bookkeeping. */
  async assertWithinContactLimit(
    tx: Tx,
    tenantId: string,
    roles: { isCustomer: boolean; isSupplier: boolean },
  ): Promise<void> {
    const ent = await this.entitlements.snapshotInTx(tx);
    if (ent.planKey !== FREE_PLAN_KEY) return;
    const contacts = await this.countActiveContactsInTx(tx);
    if (roles.isCustomer && contacts.customers >= this.customerLimit) {
      throw new DomainError(
        'FREE_CUSTOMER_LIMIT_REACHED',
        402,
        `You have reached your Free Bookkeeping limit of ${this.customerLimit} active customers. Upgrade in Plan & Billing to accommodate more customers.`,
      );
    }
    if (roles.isSupplier && contacts.suppliers >= this.supplierLimit) {
      throw new DomainError(
        'FREE_SUPPLIER_LIMIT_REACHED',
        402,
        `You have reached your Free Bookkeeping limit of ${this.supplierLimit} active suppliers. Upgrade in Plan & Billing to expand your supplier network.`,
      );
    }
  }

  /** Computes usage warnings when a paid tenant previews downgrading to Free Bookkeeping. */
  async getDowngradeToFreeWarnings(tx: Tx, tenantId: string): Promise<string[]> {
    const cycle = await this.ensureCycleRow(tx, tenantId);
    const [breakdown, contacts] = await Promise.all([
      this.countDocumentsInTx(tx, new Date(cycle.cycle_started_at)),
      this.countActiveContactsInTx(tx),
    ]);
    const salesUsed = breakdown.invoices + breakdown.receipts + breakdown.creditNotes;
    const warnings: string[] = [];
    if (salesUsed > this.limit) {
      warnings.push(
        `Sales documents: ${salesUsed.toLocaleString()} used this month (Free limit is ${this.limit.toLocaleString()}/month). New sales entries will pause until next month or upgrade.`,
      );
    }
    if (breakdown.bills > this.billLimit) {
      warnings.push(
        `Supplier bills: ${breakdown.bills.toLocaleString()} used this month (Free limit is ${this.billLimit}/month). New bills will pause until next month or upgrade.`,
      );
    }
    if (contacts.customers > this.customerLimit) {
      warnings.push(
        `Active customers: ${contacts.customers} (Free limit is ${this.customerLimit}). Existing customers stay viewable, but adding new ones will pause until under ${this.customerLimit} or upgraded.`,
      );
    }
    if (contacts.suppliers > this.supplierLimit) {
      warnings.push(
        `Active suppliers: ${contacts.suppliers} (Free limit is ${this.supplierLimit}). Existing suppliers stay viewable, but adding new ones will pause until under ${this.supplierLimit} or upgraded.`,
      );
    }
    return warnings;
  }

  /**
   * Executes the safe Download-then-Reset wipe for Free Bookkeeping tenants:
   * 1) Must be on Free Bookkeeping
   * 2) Must have downloaded their backup export within the last 7 days
   * 3) Must pass explicit confirm === 'RESET'
   */
  async resetFreeTierData(
    actor: { tenantId: string; userId: string },
    confirm: string,
  ): Promise<{ documentsWiped: number; quota: FreeTierQuotaStatus | null }> {
    if (confirm.trim().toUpperCase() !== 'RESET') {
      throw new DomainError(
        'CONFIRMATION_REQUIRED',
        422,
        'Type RESET to confirm wiping your Free tier records.',
      );
    }

    return this.db.forTenant(actor.tenantId, async (tx) => {
      const status = await this.getQuotaStatusInTx(tx, actor.tenantId);
      if (!status) {
        throw new DomainError(
          'NOT_FREE_TIER',
          403,
          'Only businesses on the Free Bookkeeping plan can run an annual data reset.',
        );
      }
      const settings = (
        await tx.query<{ legal_hold: boolean; tax_retention_years: number | null }>(
          `SELECT legal_hold, tax_retention_years FROM tenant_settings LIMIT 1`,
        )
      ).rows[0];
      if (settings?.legal_hold) {
        throw new DomainError(
          'LEGAL_HOLD',
          409,
          'The accounting records are on legal hold, so nothing can be deleted',
        );
      }
      const retentionYears = Math.max(1, Number(settings?.tax_retention_years ?? 6));
      const retained = await tx.query<{ n: string }>(
        `SELECT COUNT(*)::text AS n
           FROM journal_entries
          WHERE entry_date > (CURRENT_DATE - make_interval(years => $1))::date`,
        [retentionYears],
      );
      if (Number(retained.rows[0]?.n ?? 0) > 0) {
        throw new DomainError(
          'TAX_RETENTION_ACTIVE',
          409,
          `Posted accounting records must be retained for at least ${retentionYears} years under statutory tax retention policy and cannot be wiped.`,
        );
      }
      if (!status.canResetNow) {
        throw new DomainError(
          'EXPORT_REQUIRED',
          422,
          'Download your full business backup first before resetting your Free Bookkeeping data.',
        );
      }

      const wiped = Number(
        (
          await tx.query<{ wiped: number }>(`SELECT reset_free_tier_tenant_data($1) AS wiped`, [
            actor.tenantId,
          ])
        ).rows[0]?.wiped ?? 0,
      );

      const now = this.clock.now();
      const nextEnd = new Date(now.getTime() + 365 * 86_400_000);

      await tx.query(
        `UPDATE free_tier_quota_cycles
            SET cycle_started_at = $2,
                cycle_ends_at = $3,
                reminder_80_sent_at = NULL,
                reminder_95_sent_at = NULL,
                reminder_100_sent_at = NULL,
                last_export_downloaded_at = NULL,
                last_reset_at = $2,
                reset_count = reset_count + 1,
                updated_at = $2
          WHERE tenant_id = $1`,
        [actor.tenantId, now, nextEnd],
      );

      await tx.query(
        `INSERT INTO free_tier_reset_history (tenant_id, triggered_by, documents_wiped, export_downloaded_at)
         VALUES ($1, $2, $3, $4)`,
        [actor.tenantId, actor.userId, wiped, status.exportDownloadedAt],
      );

      await this.audit.record(tx, {
        tenantId: actor.tenantId,
        actorId: actor.userId,
        module: 'billing',
        action: 'free_tier_reset',
        entityType: 'free_tier_quota_cycle',
        entityId: actor.tenantId,
        summary: `Reset Free Bookkeeping annual cycle after backup export (${wiped} documents cleared)`,
      });

      const nextStatus = await this.getQuotaStatusInTx(tx, actor.tenantId);
      return { documentsWiped: wiped, quota: nextStatus };
    });
  }

  /**
   * Called periodically by BillingJobs for each Free-tier tenant.
   * Sends one-time reminder notifications at 80%, 95%, and 100% (or cycle end).
   */
  async checkAndRemindTenant(tenantId: string): Promise<boolean> {
    return this.db.forTenantJob(tenantId, async (tx) => {
      const cycle = await this.ensureCycleRow(tx, tenantId);
      const breakdown = await this.countDocumentsInTx(tx, new Date(cycle.cycle_started_at));
      const used = breakdown.invoices + breakdown.receipts + breakdown.creditNotes;

      const metrics = computeFreeTierMetrics({
        used,
        limit: this.limit,
        now: this.clock.now(),
        cycleStartedAt: new Date(cycle.cycle_started_at),
        cycleEndsAt: new Date(cycle.cycle_ends_at),
        exportDownloadedAt: cycle.last_export_downloaded_at
          ? new Date(cycle.last_export_downloaded_at)
          : null,
      });

      if (!metrics.dueReminder) return false;

      const col =
        metrics.dueReminder === '100'
          ? 'reminder_100_sent_at'
          : metrics.dueReminder === '95'
            ? 'reminder_95_sent_at'
            : 'reminder_80_sent_at';

      const alreadySent =
        metrics.dueReminder === '100'
          ? cycle.reminder_100_sent_at
          : metrics.dueReminder === '95'
            ? cycle.reminder_95_sent_at
            : cycle.reminder_80_sent_at;

      if (alreadySent) return false;

      const nextReset = formatResetDate(new Date(cycle.cycle_ends_at));
      const title =
        metrics.dueReminder === '100'
          ? 'Free Bookkeeping monthly limit reached — upgrade or wait until next month'
          : metrics.dueReminder === '95'
            ? `95% of your Free Bookkeeping monthly limit used (${used}/${this.limit} documents)`
            : `80% of your Free Bookkeeping monthly limit used (${used}/${this.limit} documents)`;

      const body =
        metrics.dueReminder === '100'
          ? `You have reached ${used} of ${this.limit} sales documents on Free Bookkeeping for this month. Upgrade in Plan & Billing to continue right away, or wait until ${nextReset} when your monthly allowance resets.`
          : `You have created ${used} of ${this.limit} monthly sales documents on Free Bookkeeping. Upgrade anytime for unlimited records, or your allowance will automatically reset on ${nextReset}.`;

      await tx.query(
        `UPDATE free_tier_quota_cycles SET ${col} = $2, updated_at = $2 WHERE tenant_id = $1`,
        [tenantId, this.clock.now()],
      );

      await this.events.emit(tx, {
        type: `billing.free_quota_${metrics.dueReminder}`,
        aggregateType: 'free_tier_quota_cycle',
        aggregateId: tenantId,
        payload: {
          used,
          limit: this.limit,
          percentUsed: metrics.percentUsed,
          title,
          body,
          link: '/billing',
        },
      });

      return true;
    });
  }

  /** Record upgrade prompt impression, click, or paid conversion for PLG analytics. */
  async trackUpgradePrompt(
    actor: { tenantId: string; userId: string },
    input: { area: string; eventType: 'impression' | 'click' | 'conversion'; planKey?: string },
  ): Promise<{ ok: true }> {
    await this.db.forTenant(actor.tenantId, (tx) =>
      tx.query(
        `INSERT INTO upgrade_prompt_events (tenant_id, user_id, area, event_type, plan_key)
         VALUES ($1, $2, $3, $4, $5)`,
        [actor.tenantId, actor.userId, input.area, input.eventType, input.planKey ?? null],
      ),
    );
    return { ok: true };
  }
}
