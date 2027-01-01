import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { DomainError } from '../../common/domain-error.js';
import {
  ATTENTION,
  BASE_CTE,
  type CompanyFilters,
  filterSql,
  type Lifecycle,
} from './company-filters.js';
import { PlatformAuditService } from './platform-audit.service.js';
import { type PTx, PlatformDbService } from './platform-db.service.js';
import type { StaffProfile } from './platform-auth.service.js';
import { permissionsOf, need, staffCan } from './staff-permissions.js';
import { csvCell } from '../../common/csv.js';
export { csvCell };

export interface ActivityQuery {
  limit: number;
  offset: number;
  search?: string;
  category?: string;
  status?: string;
  from?: string;
  to?: string;
}

const like = (t: string) => t.replace(/[\\%_]/g, (c) => '\\' + c);
const iso = (d: unknown): string | null => (d ? (d as Date).toISOString() : null);
const clip = (s: unknown, n: number): string | null =>
  typeof s === 'string' ? s.slice(0, n) : null;

const SIGNALS = `
  (lifecycle = 'trialing' AND trial_ends_at <= now() + interval '7 days') AS sig_trial_ending,
  (lifecycle = 'active' AND current_period_end <= now() + interval '7 days') AS sig_plan_ending,
  (invoices = 0 AND created_at < now() - interval '3 days' AND lifecycle IN ('trialing', 'active')) AS sig_stalled,
  (COALESCE(owner_verified, false) = false) AS sig_unverified,
  (lifecycle IN ('trialing', 'active', 'past_due') AND ((last_active IS NULL AND created_at < now() - interval '7 days') OR last_active < now() - interval '30 days')) AS sig_inactive`;

export interface CompanyListRow {
  id: string;
  name: string;

  status: string;

  subscription: string;

  lifecycle: Lifecycle;
  statusReason: string | null;
  state: string | null;
  lga: string | null;
  createdAt: string;
  plan: string | null;
  planKey: string | null;
  trialEndsAt: string | null;
  /** When the paid period runs out (null on a trial or with no plan). */
  planEndsAt: string | null;
  people: number;
  ownerEmail: string | null;
  ownerPhone: string | null;
  lastActiveAt: string | null;
  invoices: number;
  referralCode: string | null;
  salesperson: { id: string; name: string; salesCode: string | null } | null;
  tags: string[];
  assignee: { id: string; name: string } | null;
  signals: {
    trialEnding: boolean;
    planEnding: boolean;
    stalled: boolean;
    unverified: boolean;
    inactive: boolean;
  };
}

export interface CompanyCounts {
  all: number;
  trialEnding: number;
  planEnding: number;
  overdue: number;
  expired: number;
  suspended: number;
  deleted: number;
}

const toRow = (x: Record<string, unknown>): CompanyListRow => ({
  id: x.id as string,
  name: x.name as string,
  status: x.tenant_status as string,
  subscription: x.effective as string,
  lifecycle: x.lifecycle as Lifecycle,
  statusReason: (x.status_reason as string | null) ?? null,
  state: (x.state as string | null) ?? null,
  lga: (x.lga as string | null) ?? null,
  createdAt: iso(x.created_at)!,
  plan: (x.plan_name as string | null) ?? null,
  planKey: (x.plan_key as string | null) ?? null,
  trialEndsAt: iso(x.trial_ends_at),
  planEndsAt: x.sub_status === 'trialing' ? null : iso(x.current_period_end),
  people: x.people as number,
  ownerEmail: (x.owner_email as string | null) ?? null,
  ownerPhone: (x.owner_phone as string | null) ?? null,
  lastActiveAt: iso(x.last_active),
  invoices: x.invoices as number,
  referralCode: (x.referral_code as string | null) ?? null,
  salesperson: x.sales_staff_id
    ? {
        id: x.sales_staff_id as string,
        name: (x.sales_staff_name as string) ?? '',
        salesCode: (x.sales_staff_code as string | null) ?? null,
      }
    : null,
  tags: (x.tags as string[]) ?? [],
  assignee: x.assignee_id
    ? { id: x.assignee_id as string, name: (x.assignee_name as string) ?? '' }
    : null,
  signals: {
    trialEnding: x.sig_trial_ending === true,
    planEnding: x.sig_plan_ending === true,
    stalled: x.sig_stalled === true,
    unverified: x.sig_unverified === true,
    inactive: x.sig_inactive === true,
  },
});

const EXPORT_MAX = 10_000;

@Injectable()
export class PlatformCompaniesService {
  constructor(
    @Inject(PlatformDbService) private readonly db: PlatformDbService,
    @Inject(PlatformAuditService) private readonly audit: PlatformAuditService,
  ) {}

  async list(
    f: CompanyFilters,
    page: { limit: number; offset: number },
    financierStaffId?: string,
  ): Promise<{ companies: CompanyListRow[]; total: number; more: boolean; counts: CompanyCounts }> {
    const { where, order, params } = filterSql(f, 1, financierStaffId);
    return this.db.tx(async (tx) => {
      const n = params.length;
      const rows = await tx.query(
        `${BASE_CTE} SELECT *, ${SIGNALS} FROM base ${where} ORDER BY ${order} LIMIT $${n + 1} OFFSET $${n + 2}`,
        [...params, page.limit + 1, page.offset],
      );
      const total = Number(
        (await tx.query(`${BASE_CTE} SELECT count(*) AS n FROM base ${where}`, params)).rows[0].n,
      );
      return {
        companies: rows.rows.slice(0, page.limit).map(toRow),
        total,
        more: rows.rows.length > page.limit,
        counts: await this.counts(tx, financierStaffId),
      };
    });
  }

  private async counts(tx: PTx, financierStaffId?: string): Promise<CompanyCounts> {
    const scopeWhere = financierStaffId
      ? `WHERE EXISTS (SELECT 1 FROM financier_assignments fa WHERE fa.tenant_id = base.id AND fa.financier_staff_id = $1::uuid AND fa.revoked_at IS NULL AND (fa.expires_at IS NULL OR fa.expires_at > now()))`
      : '';
    const r = (
      await tx.query(
        `${BASE_CTE} SELECT count(*)::int AS "all",
           count(*) FILTER (WHERE lifecycle = 'trialing' AND trial_ends_at <= now() + interval '7 days')::int AS trial_ending,
           count(*) FILTER (WHERE lifecycle = 'active' AND current_period_end <= now() + interval '7 days')::int AS plan_ending,
           count(*) FILTER (WHERE lifecycle = 'past_due')::int AS overdue,
           count(*) FILTER (WHERE lifecycle = 'expired')::int AS expired,
           count(*) FILTER (WHERE lifecycle = 'suspended')::int AS suspended,
           count(*) FILTER (WHERE lifecycle = 'deleted')::int AS deleted
         FROM base ${scopeWhere}`,
        financierStaffId ? [financierStaffId] : [],
      )
    ).rows[0];
    return {
      all: r.all,
      trialEnding: r.trial_ending,
      planEnding: r.plan_ending,
      overdue: r.overdue,
      expired: r.expired,
      suspended: r.suspended,
      deleted: r.deleted,
    };
  }

  async facets() {
    return this.db.tx(async (tx) => {
      const [plans, states, tags, staff] = await Promise.all([
        tx.query(`SELECT key, name FROM plans WHERE is_active ORDER BY sort_order, name`),
        tx.query(
          `SELECT DISTINCT state FROM tenants WHERE state IS NOT NULL AND state <> '' ORDER BY state`,
        ),
        tx.query(`SELECT tag, count(*)::int AS n FROM company_tags GROUP BY tag ORDER BY tag`),
        tx.query(
          `SELECT id, name, role, sales_code FROM platform_users WHERE status = 'active' ORDER BY name`,
        ),
      ]);
      return {
        plans: plans.rows.map((x) => ({ key: x.key as string, name: x.name as string })),
        states: states.rows.map((x) => x.state as string),
        tags: tags.rows.map((x) => ({ tag: x.tag as string, count: x.n as number })),
        staff: staff.rows.map((x) => ({
          id: x.id as string,
          name: x.name as string,
          role: x.role as string,
          salesCode: (x.sales_code as string | null) ?? null,
        })),
      };
    });
  }

  /**
   * Businesses grouped by where they are: by State, or with a State given, by its LGAs. Deleted and closed
   * businesses are left out. A null place is a business that has not given one yet.
   */
  async locations(state?: string) {
    const place = state ? 't.lga' : 't.state';
    return this.db.tx(async (tx) => {
      const r = await tx.query(
        `SELECT ${place} AS place,
                count(*)::int AS businesses,
                count(*) FILTER (WHERE s.status IN ('active', 'past_due') AND s.current_period_end > now()
                                   AND p.tier NOT IN ('free', 'demo'))::int AS paying,
                count(*) FILTER (WHERE s.status = 'trialing' AND s.trial_ends_at > now())::int AS trialing,
                count(*) FILTER (WHERE EXISTS (SELECT 1 FROM tenant_users tu WHERE tu.tenant_id = t.id
                                                  AND tu.last_used_at > now() - interval '30 days'))::int AS active_30d,
                count(*) FILTER (WHERE EXISTS (SELECT 1 FROM funding_applications fa WHERE fa.tenant_id = t.id
                                                  AND fa.status IN ('submitted', 'under_review', 'additional_info_required', 'approved')))::int AS funding
           FROM tenants t
           LEFT JOIN subscriptions s ON s.tenant_id = t.id
           LEFT JOIN plan_versions pv ON pv.id = s.plan_version_id
           LEFT JOIN plans p ON p.id = pv.plan_id
          WHERE t.status NOT IN ('deleted', 'closed') ${state ? 'AND t.state = $1' : ''}
          GROUP BY 1
          ORDER BY (${place} IS NULL), businesses DESC, 1`,
        state ? [state] : [],
      );
      return {
        state: state ?? null,
        places: r.rows.map((x) => ({
          place: (x.place as string | null) ?? null,
          businesses: x.businesses as number,
          paying: x.paying as number,
          trialing: x.trialing as number,
          active30d: x.active_30d as number,
          funding: x.funding as number,
        })),
      };
    });
  }

  async exportCsv(staff: StaffProfile, f: CompanyFilters, ip?: string): Promise<string> {
    const { where, order, params } = filterSql(f);
    return this.db.tx(async (tx) => {
      const r = await tx.query(
        `${BASE_CTE} SELECT * FROM base ${where} ORDER BY ${order} LIMIT ${EXPORT_MAX}`,
        params,
      );
      await this.audit.record(tx, staff, {
        action: 'companies_exported',
        entityType: 'company',
        summary: `Exported ${r.rowCount} business${r.rowCount === 1 ? '' : 'es'} as a spreadsheet`,
        ip,
      });
      const head = [
        'Business',
        'State',
        'LGA',
        'Owner e-mail',
        'Owner phone',
        'Plan',
        'Status',
        'Trial ends',
        'People',
        'Invoices issued',
        'Last active',
        'Joined',
        'Referral code',
        'Tags',
        'Looked after by',
      ];
      const day = (d: unknown) => (d ? (d as Date).toISOString().slice(0, 10) : '');
      const lines = r.rows.map((x) =>
        [
          x.name,
          x.state,
          x.lga,
          x.owner_email,
          x.owner_phone,
          x.plan_name,
          x.lifecycle,
          day(x.trial_ends_at),
          x.people,
          x.invoices,
          day(x.last_active),
          day(x.created_at),
          x.referral_code,
          (x.tags as string[]).join('; '),
          x.assignee_name,
        ]
          .map(csvCell)
          .join(','),
      );
      return `\ufeff${[head.map(csvCell).join(','), ...lines].join('\r\n')}\r\n`;
    });
  }

  async alerts() {
    return this.db.tx(async (tx) => {
      const pick = async (cond: string, order: string) =>
        (
          await tx.query(
            `${BASE_CTE} SELECT id, name, owner_email, trial_ends_at, current_period_end FROM base WHERE ${cond} ORDER BY ${order} LIMIT 8`,
          )
        ).rows.map((x) => ({
          id: x.id as string,
          name: x.name as string,
          ownerEmail: (x.owner_email as string | null) ?? null,
          endsAt: iso(x.trial_ends_at ?? x.current_period_end),
        }));
      const [trialEnding, overdue] = await Promise.all([
        pick(
          `lifecycle = 'trialing' AND trial_ends_at <= now() + interval '3 days'`,
          'trial_ends_at',
        ),
        pick(`lifecycle = 'past_due'`, 'current_period_end'),
      ]);
      const payments = (
        await tx.query(
          `SELECT event_type, status, note, received_at FROM payment_provider_events
            WHERE status IN ('failed', 'rejected') AND received_at > now() - interval '14 days'
            ORDER BY received_at DESC LIMIT 8`,
        )
      ).rows.map((x) => ({
        type: x.event_type as string,
        status: x.status as string,
        note: clip(x.note, 140),
        at: iso(x.received_at)!,
      }));
      const mismatches = (
        await tx.query(
          `SELECT a.tenant_id, t.name, a.summary, a.created_at FROM audit_log a JOIN tenants t ON t.id = a.tenant_id
            WHERE a.action = 'payment_mismatch' AND a.created_at > now() - interval '14 days' ORDER BY a.created_at DESC LIMIT 8`,
        )
      ).rows.map((x) => ({
        id: x.tenant_id as string,
        name: x.name as string,
        summary: clip(x.summary, 140),
        at: iso(x.created_at)!,
      }));
      const emails = (
        await tx.query(
          `SELECT e.tenant_id, t.name, count(*)::int AS n FROM email_log e JOIN tenants t ON t.id = e.tenant_id
            WHERE e.status IN ('failed', 'dead') AND e.created_at > now() - interval '7 days'
            GROUP BY e.tenant_id, t.name ORDER BY n DESC LIMIT 8`,
        )
      ).rows.map((x) => ({
        id: x.tenant_id as string,
        name: x.name as string,
        count: x.n as number,
      }));
      return { trialEnding, overdue, payments, mismatches, emails };
    });
  }

  async detail(staff: StaffProfile, id: string, ip?: string) {
    const can = (p: Parameters<typeof staffCan>[1]) => staffCan(staff.role, p, staff.permissions);
    return this.db.tx(async (tx) => {
      const head = (
        await tx.query(`${BASE_CTE} SELECT *, ${SIGNALS} FROM base WHERE id = $1`, [id])
      ).rows[0];
      if (!head) throw new DomainError('NOT_FOUND', 404, 'That business was not found');
      const t = (
        await tx.query(
          `SELECT t.address, t.phone, t.email, t.category, t.country, t.plan_key, t.status_changed_at, t.restore_until,
                  su.name AS status_changed_by
             FROM tenants t LEFT JOIN platform_users su ON su.id = t.status_changed_by WHERE t.id = $1`,
          [id],
        )
      ).rows[0];

      // staff reading customers' data is itself recorded (once per person, business and ten minutes)
      const recent = await tx.query(
        `SELECT 1 FROM platform_audit WHERE staff_id = $1 AND action = 'company_viewed' AND entity_id = $2 AND at > now() - interval '10 minutes' LIMIT 1`,
        [staff.id, id],
      );
      if (!recent.rowCount)
        await this.audit.record(tx, staff, {
          action: 'company_viewed',
          entityType: 'company',
          entityId: id,
          summary: `Opened ${head.name}`,
          ip,
        });

      const company = {
        ...toRow(head),
        address: (t?.address as string | null) ?? null,
        phone: (t?.phone as string | null) ?? null,
        email: (t?.email as string | null) ?? null,
        category: (t?.category as string | null) ?? null,
        country: (t?.country as string | null) ?? null,
        statusChangedAt: iso(t?.status_changed_at),
        restoreUntil: iso(t?.restore_until),
        statusChangedBy: (t?.status_changed_by as string | null) ?? null,
        ownerVerified: head.owner_verified === true,
      };

      const subscription = await this.subscription(tx, id);
      const [people, billing, activity, tools, approvals] = await Promise.all([
        can('companies:people') ? this.people(tx, id) : null,
        can('companies:billing') ? this.billing(tx, id) : null,
        can('companies:activity') ? this.activity(tx, id) : null,
        this.tools(tx, id),
        this.approvals(tx, id),
      ]);
      return {
        company,
        permissions: permissionsOf(staff.role, staff.permissions),
        subscription,
        usage: subscription
          ? { seats: head.people as number, seatLimit: subscription.seatLimit }
          : null,
        people,
        billing,
        activity,
        tools,
        approvals,
      };
    });
  }

  private async subscription(tx: PTx, id: string) {
    const s = (
      await tx.query(
        `SELECT s.status, s.billing_period, s.trial_ends_at, s.current_period_start, s.current_period_end, s.grace_days,
                s.cancel_at_period_end, s.created_at, p.key AS plan_key, p.name AS plan_name, p.user_limit, p.modules,
                pv.monthly_price, pv.yearly_price, np.name AS pending_plan, s.pending_billing_period
           FROM subscriptions s JOIN plan_versions pv ON pv.id = s.plan_version_id JOIN plans p ON p.id = pv.plan_id
           LEFT JOIN plan_versions npv ON npv.id = s.pending_plan_version_id LEFT JOIN plans np ON np.id = npv.plan_id
          WHERE s.tenant_id = $1`,
        [id],
      )
    ).rows[0];
    if (!s) return null;
    return {
      storedStatus: s.status as string,
      billingPeriod: s.billing_period as string,
      trialEndsAt: iso(s.trial_ends_at),
      periodStart: iso(s.current_period_start),
      periodEnd: iso(s.current_period_end),
      graceDays: s.grace_days as number,
      cancelAtPeriodEnd: s.cancel_at_period_end as boolean,
      planKey: s.plan_key as string,
      planName: s.plan_name as string,
      seatLimit: (s.user_limit as number | null) ?? null,
      modules: s.modules as string[],
      monthlyPrice: String(s.monthly_price),
      yearlyPrice: String(s.yearly_price),
      pendingPlan: (s.pending_plan as string | null) ?? null,
      pendingPeriod: (s.pending_billing_period as string | null) ?? null,
    };
  }

  private async people(tx: PTx, id: string) {
    const r = await tx.query(
      `SELECT u.id, u.name, u.email, u.phone, ro.name AS role, ro.key AS role_key, tu.status, tu.last_used_at, tu.created_at,
              (u.totp_enabled_at IS NOT NULL) AS two_step, (u.email_verified_at IS NOT NULL) AS verified,
              (u.locked_until IS NOT NULL AND u.locked_until > now()) AS locked, (u.password_hash IS NULL) AS google_only,
              ((u.email_verified_at IS NULL OR u.must_change_password)
                AND NOT EXISTS (SELECT 1 FROM user_identities ui WHERE ui.user_id = u.id)) AS awaiting_sign_in
         FROM tenant_users tu JOIN users u ON u.id = tu.user_id JOIN roles ro ON ro.id = tu.role_id
        WHERE tu.tenant_id = $1 ORDER BY (ro.key = 'owner') DESC, tu.created_at`,
      [id],
    );
    const inv = await tx.query(
      `SELECT i.id, i.email, ro.name AS role, i.created_at, i.expires_at
         FROM invitations i JOIN roles ro ON ro.id = i.role_id
        WHERE i.tenant_id = $1 AND i.accepted_at IS NULL AND i.revoked_at IS NULL ORDER BY i.created_at DESC`,
      [id],
    );
    return {
      members: r.rows.map((x) => ({
        userId: x.id as string,
        name: x.name as string,
        email: x.email as string,
        phone: (x.phone as string | null) ?? null,
        role: x.role as string,
        isOwner: x.role_key === 'owner',
        status: x.status as string,
        lastActiveAt: iso(x.last_used_at),
        joinedAt: iso(x.created_at)!,
        twoStep: x.two_step as boolean,
        emailConfirmed: x.verified as boolean,
        locked: x.locked as boolean,
        googleOnly: x.google_only as boolean,
        /** has not taken over the account yet, so staff may send new login details */
        awaitingSignIn: x.awaiting_sign_in === true,
      })),
      invitations: inv.rows.map((x) => ({
        id: x.id as string,
        email: x.email as string,
        role: x.role as string,
        sentAt: iso(x.created_at)!,
        expiresAt: iso(x.expires_at)!,
        expired: (x.expires_at as Date).getTime() < Date.now(),
      })),
    };
  }

  private async billing(tx: PTx, id: string) {
    const inv = await tx.query(
      `SELECT bi.id, bi.number, bi.kind, bi.billing_period, bi.total, bi.status, bi.created_at, bi.paid_at, p.name AS plan,
              bp.provider, bp.method, bp.provider_ref
         FROM billing_invoices bi JOIN plan_versions pv ON pv.id = bi.plan_version_id JOIN plans p ON p.id = pv.plan_id
         LEFT JOIN billing_payments bp ON bp.invoice_id = bi.id
        WHERE bi.tenant_id = $1 ORDER BY bi.created_at DESC LIMIT 20`,
      [id],
    );
    const t = (
      await tx.query(
        `SELECT (COALESCE(sum(total) FILTER (WHERE status = 'paid'), 0)
                 - COALESCE((SELECT SUM(amount) FROM billing_refunds WHERE tenant_id = $1), 0))::text AS paid, count(*) FILTER (WHERE status = 'open')::int AS open
           FROM billing_invoices WHERE tenant_id = $1`,
        [id],
      )
    ).rows[0];
    return {
      totalPaid: t.paid as string,
      openInvoices: t.open as number,
      invoices: inv.rows.map((x) => ({
        id: x.id as string,
        number: x.number as string,
        kind: x.kind as string,
        plan: x.plan as string,
        period: x.billing_period as string,
        total: String(x.total),
        status: x.status as string,
        createdAt: iso(x.created_at)!,
        paidAt: iso(x.paid_at),
        provider: (x.provider as string | null) ?? null,
        method: (x.method as string | null) ?? null,
        reference: (x.provider_ref as string | null) ?? null,
      })),
    };
  }

  private async activity(tx: PTx, id: string) {
    const [events, emails] = await Promise.all([
      this.eventRows(tx, id, { limit: 40, offset: 0 }),
      this.emailRows(tx, id, { limit: 25, offset: 0 }),
    ]);
    return { events: events.rows, emails: emails.rows };
  }

  private async eventRows(tx: PTx, id: string, q: ActivityQuery) {
    const params: unknown[] = [id];
    let where = 'a.tenant_id = $1';
    if (q.category) where += ` AND a.category = $${params.push(q.category)}`;
    if (q.search) {
      const p = params.push(`%${like(q.search)}%`);
      where += ` AND (a.summary ILIKE $${p} OR a.action ILIKE $${p} OR u.name ILIKE $${p})`;
    }
    if (q.from) where += ` AND a.created_at >= $${params.push(q.from)}::date`;
    if (q.to) where += ` AND a.created_at < ($${params.push(q.to)}::date + 1)`;
    const n = params.length;
    const r = await tx.query(
      `SELECT a.created_at, a.actor_type, a.actor_role, a.module, a.action, a.category, a.summary, u.name AS actor_name,
              count(*) OVER ()::int AS total
         FROM audit_log a LEFT JOIN users u ON u.id = a.actor_id AND a.actor_type = 'tenant_user'
        WHERE ${where} ORDER BY a.created_at DESC LIMIT $${n + 1} OFFSET $${n + 2}`,
      [...params, q.limit, q.offset],
    );
    return {
      total: r.rows[0] ? (r.rows[0].total as number) : 0,
      rows: r.rows.map((x) => ({
        at: iso(x.created_at)!,
        who:
          (x.actor_name as string | null) ??
          (x.actor_type === 'system' ? 'System' : (x.actor_type as string)),
        role: (x.actor_role as string | null) ?? null,
        module: x.module as string,
        action: x.action as string,
        category: x.category as string,
        summary: clip(x.summary, 200),
      })),
    };
  }

  private async emailRows(tx: PTx, id: string, q: ActivityQuery) {
    const params: unknown[] = [id];
    let where = `(e.tenant_id = $1 OR lower(e.to_email) IN (
                SELECT lower(u.email) FROM tenant_users tu JOIN users u ON u.id = tu.user_id WHERE tu.tenant_id = $1))`;
    if (q.status) where += ` AND e.status = $${params.push(q.status)}`;
    if (q.search) {
      const p = params.push(`%${like(q.search)}%`);
      where += ` AND (e.subject ILIKE $${p} OR e.to_email ILIKE $${p} OR e.kind ILIKE $${p})`;
    }
    if (q.from) where += ` AND e.created_at >= $${params.push(q.from)}::date`;
    if (q.to) where += ` AND e.created_at < ($${params.push(q.to)}::date + 1)`;
    const n = params.length;
    const r = await tx.query(
      `SELECT e.kind, e.to_email, e.subject, e.status, e.attempts, e.created_at, e.sent_at, e.last_error, count(*) OVER ()::int AS total
         FROM email_log e WHERE ${where} ORDER BY e.created_at DESC LIMIT $${n + 1} OFFSET $${n + 2}`,
      [...params, q.limit, q.offset],
    );
    return {
      total: r.rows[0] ? (r.rows[0].total as number) : 0,
      rows: r.rows.map((x) => ({
        kind: x.kind as string,
        to: x.to_email as string,
        subject: clip(x.subject, 120),
        status: x.status as string,
        attempts: x.attempts as number,
        at: iso(x.created_at)!,
        sentAt: iso(x.sent_at),
        error: clip(x.last_error, 160),
      })),
    };
  }

  async activityPage(
    staff: StaffProfile,
    id: string,
    section: 'events' | 'emails',
    q: ActivityQuery,
  ) {
    need(staff, 'companies:activity');
    return this.db.tx(async (tx) => {
      const exists = (await tx.query(`SELECT 1 FROM tenants WHERE id = $1`, [id])).rows[0];
      if (!exists) throw new DomainError('NOT_FOUND', 404, 'That business was not found');
      const r =
        section === 'events' ? await this.eventRows(tx, id, q) : await this.emailRows(tx, id, q);
      return { rows: r.rows, total: r.total, more: q.offset + r.rows.length < r.total };
    });
  }

  private async tools(tx: PTx, id: string) {
    const [notes, tags, follow, assigned] = await Promise.all([
      tx.query(
        `SELECT id, staff_name, body, created_at FROM company_notes WHERE company_id = $1 ORDER BY created_at DESC LIMIT 50`,
        [id],
      ),
      tx.query(`SELECT tag FROM company_tags WHERE company_id = $1 ORDER BY tag`, [id]),
      tx.query(
        `SELECT f.id, to_char(f.due_on, 'YYYY-MM-DD') AS due_on, f.note, f.done_at, f.assigned_to, au.name AS assigned_name, cu.name AS created_name
           FROM company_followups f LEFT JOIN platform_users au ON au.id = f.assigned_to LEFT JOIN platform_users cu ON cu.id = f.created_by
          WHERE f.company_id = $1 AND (f.done_at IS NULL OR f.done_at > now() - interval '30 days')
          ORDER BY (f.done_at IS NOT NULL), f.due_on LIMIT 30`,
        [id],
      ),
      tx.query(
        `SELECT ca.staff_id, pu.name FROM company_assignments ca JOIN platform_users pu ON pu.id = ca.staff_id WHERE ca.company_id = $1`,
        [id],
      ),
    ]);
    return {
      notes: notes.rows.map((x) => ({
        id: x.id as string,
        by: x.staff_name as string,
        body: x.body as string,
        at: iso(x.created_at)!,
      })),
      tags: tags.rows.map((x) => x.tag as string),
      followups: follow.rows.map((x) => ({
        id: x.id as string,
        dueOn: x.due_on as string,
        note: x.note as string,
        done: x.done_at !== null,
        assignedTo: x.assigned_to
          ? { id: x.assigned_to as string, name: (x.assigned_name as string) ?? '' }
          : null,
        createdBy: (x.created_name as string | null) ?? null,
      })),
      assignee: assigned.rows[0]
        ? { id: assigned.rows[0].staff_id as string, name: assigned.rows[0].name as string }
        : null,
    };
  }

  private async approvals(tx: PTx, id: string) {
    const r = await tx.query(
      `SELECT id, action, reason, requested_by_name, requested_at, expires_at, user_id
         FROM platform_approvals WHERE company_id = $1 AND status = 'pending' AND expires_at > now() ORDER BY requested_at DESC`,
      [id],
    );
    return r.rows.map((x) => ({
      id: x.id as string,
      action: x.action as string,
      reason: x.reason as string,
      requestedBy: x.requested_by_name as string,
      requestedAt: iso(x.requested_at)!,
      expiresAt: iso(x.expires_at)!,
      userId: (x.user_id as string | null) ?? null,
    }));
  }

  private async loadFinancialRecords(tx: PTx, id: string) {
    const tRes = await tx.query<{
      id: string;
      name: string;
      funding_financial_consent: boolean;
      funding_consent_version: string | null;
      funding_consent_granted_at: string | null;
      funding_consent_revoked_at: string | null;
    }>(
      `SELECT id, name, funding_financial_consent, funding_consent_version,
              funding_consent_granted_at::text, funding_consent_revoked_at::text
         FROM tenants
        WHERE id = $1`,
      [id],
    );
    const t = tRes.rows[0];
    if (!t) throw new DomainError('NOT_FOUND', 404, 'That business was not found');

    if (!t.funding_financial_consent) {
      return {
        consentGranted: false as const,
        companyName: t.name,
        version: t.funding_consent_version,
        grantedAt: t.funding_consent_granted_at,
        revokedAt: t.funding_consent_revoked_at,
      };
    }

    const [
      tb,
      banks,
      kpiRes,
      invoices,
      bills,
      receipts,
      journals,
      assetsRes,
      fixedAssetsList,
      inventorySummaryRes,
      inventoryItemsRes,
      payrollRes,
    ] = await Promise.all([
      tx.query<{
        code: string;
        name: string;
        type: string;
        debit_kobo: string;
        credit_kobo: string;
      }>(
        `SELECT a.code, a.name, a.type,
                COALESCE(SUM(jl.debit), 0)::text AS debit_kobo,
                COALESCE(SUM(jl.credit), 0)::text AS credit_kobo
           FROM accounts a
           LEFT JOIN journal_lines jl ON jl.account_id = a.id AND jl.tenant_id = a.tenant_id
          WHERE a.tenant_id = $1
          GROUP BY a.id, a.code, a.name, a.type
          HAVING COALESCE(SUM(jl.debit), 0) <> 0 OR COALESCE(SUM(jl.credit), 0) <> 0
          ORDER BY a.code ASC
          LIMIT 100`,
        [id],
      ),
      tx.query<{
        id: string;
        name: string;
        bank_name: string | null;
        currency: string;
        is_active: boolean;
        balance_kobo: string;
      }>(
        `SELECT b.id, b.name, b.bank_name, b.currency, b.is_active,
                COALESCE((
                  SELECT SUM(jl.debit - jl.credit)
                    FROM journal_lines jl
                   WHERE jl.tenant_id = b.tenant_id AND jl.account_id = b.ledger_account_id
                ), 0)::text AS balance_kobo
           FROM bank_accounts b
          WHERE b.tenant_id = $1
          ORDER BY b.is_default DESC, b.name ASC`,
        [id],
      ),
      tx.query<{
        invoiced_kobo: string;
        invoice_count: number;
        billed_kobo: string;
        bill_count: number;
        receipts_kobo: string;
        expenses_kobo: string;
        customers_count: number;
        suppliers_count: number;
      }>(
        `SELECT
           COALESCE((SELECT SUM(total) FROM sales_invoices WHERE tenant_id = $1 AND status NOT IN ('draft','cancelled','void')), 0)::text AS invoiced_kobo,
           (SELECT COUNT(*)::int FROM sales_invoices WHERE tenant_id = $1 AND status NOT IN ('draft','cancelled','void')) AS invoice_count,
           COALESCE((SELECT SUM(total) FROM bills WHERE tenant_id = $1 AND status NOT IN ('draft','cancelled','void')), 0)::text AS billed_kobo,
           (SELECT COUNT(*)::int FROM bills WHERE tenant_id = $1 AND status NOT IN ('draft','cancelled','void')) AS bill_count,
           COALESCE((SELECT SUM(amount) FROM receipts WHERE tenant_id = $1), 0)::text AS receipts_kobo,
           COALESCE((SELECT SUM(amount) FROM expense_claims WHERE tenant_id = $1 AND status = 'posted'), 0)::text AS expenses_kobo,
           (SELECT COUNT(*)::int FROM contacts WHERE tenant_id = $1 AND is_customer) AS customers_count,
           (SELECT COUNT(*)::int FROM contacts WHERE tenant_id = $1 AND is_supplier) AS suppliers_count`,
        [id],
      ),
      tx.query<{
        id: string;
        number: string | null;
        issue_date: string;
        status: string;
        total: string;
        customer_name: string | null;
      }>(
        `SELECT i.id, i.number, i.issue_date::text, i.status, i.total::text, c.name AS customer_name
           FROM sales_invoices i
           LEFT JOIN contacts c ON c.id = i.contact_id
          WHERE i.tenant_id = $1
          ORDER BY i.issue_date DESC, i.created_at DESC
          LIMIT 25`,
        [id],
      ),
      tx.query<{
        id: string;
        number: string | null;
        bill_date: string;
        status: string;
        total: string;
        supplier_name: string | null;
      }>(
        `SELECT b.id, b.number, b.bill_date::text, b.status, b.total::text, c.name AS supplier_name
           FROM bills b
           LEFT JOIN contacts c ON c.id = b.contact_id
          WHERE b.tenant_id = $1
          ORDER BY b.bill_date DESC, b.created_at DESC
          LIMIT 25`,
        [id],
      ),
      tx.query<{
        id: string;
        number: string | null;
        received_date: string;
        method: string;
        amount: string;
        customer_name: string | null;
      }>(
        `SELECT r.id, r.number, r.received_date::text, r.method, r.amount::text, c.name AS customer_name
           FROM receipts r
           LEFT JOIN contacts c ON c.id = r.contact_id
          WHERE r.tenant_id = $1
          ORDER BY r.received_date DESC, r.created_at DESC
          LIMIT 25`,
        [id],
      ),
      tx.query<{
        id: string;
        entry_no: string | null;
        entry_date: string;
        description: string | null;
        source_type: string | null;
        total_debit: string;
      }>(
        `SELECT je.id, je.entry_no::text, je.entry_date::text, je.memo AS description, je.source_type,
                COALESCE((SELECT SUM(debit) FROM journal_lines jl
                           WHERE jl.tenant_id = je.tenant_id AND jl.entry_id = je.id), 0)::text AS total_debit
           FROM journal_entries je
          WHERE je.tenant_id = $1
          ORDER BY je.entry_date DESC, je.entry_no DESC
          LIMIT 25`,
        [id],
      ),
      tx
        .query<{ asset_count: number; total_cost_kobo: string; total_nbv_kobo: string }>(
          `SELECT COUNT(*)::int AS asset_count,
                  COALESCE(SUM(purchase_cost), 0)::text AS total_cost_kobo,
                  COALESCE(SUM(purchase_cost + revaluation_kobo - impairment_kobo - accumulated_depreciation), 0)::text AS total_nbv_kobo
             FROM fixed_assets
            WHERE tenant_id = $1 AND status = 'active'`,
          [id],
        )
        .catch(() => ({
          rows: [{ asset_count: 0, total_cost_kobo: '0', total_nbv_kobo: '0' }],
        })),
      tx
        .query<{
          id: string;
          code: string;
          name: string;
          category_name: string | null;
          purchase_date: string;
          purchase_cost_kobo: string;
          accumulated_depreciation_kobo: string;
          nbv_kobo: string;
          status: string;
        }>(
          `SELECT fa.id, fa.code, fa.name, ac.name AS category_name,
                  fa.purchase_date::text,
                  fa.purchase_cost::text AS purchase_cost_kobo,
                  fa.accumulated_depreciation::text AS accumulated_depreciation_kobo,
                  (fa.purchase_cost + fa.revaluation_kobo - fa.impairment_kobo - fa.accumulated_depreciation)::text AS nbv_kobo,
                  fa.status
             FROM fixed_assets fa
             LEFT JOIN asset_categories ac
               ON ac.id = fa.category_id AND ac.tenant_id = fa.tenant_id
            WHERE fa.tenant_id = $1
            ORDER BY fa.purchase_cost DESC, fa.purchase_date DESC
            LIMIT 50`,
          [id],
        )
        .catch(() => ({ rows: [] })),
      tx
        .query<{
          stocked_item_count: number;
          warehouse_count: number;
          total_quantity_milli: string;
          total_value_kobo: string;
          catalog_item_count: number;
        }>(
          `SELECT
             (SELECT COUNT(DISTINCT item_id)::int FROM stock_balances WHERE tenant_id = $1 AND quantity_milli <> 0) AS stocked_item_count,
             (SELECT COUNT(DISTINCT warehouse_id)::int FROM stock_balances WHERE tenant_id = $1 AND quantity_milli <> 0) AS warehouse_count,
             COALESCE((SELECT SUM(quantity_milli) FROM stock_balances WHERE tenant_id = $1), 0)::text AS total_quantity_milli,
             COALESCE((SELECT SUM(value) FROM stock_balances WHERE tenant_id = $1), 0)::text AS total_value_kobo,
             (SELECT COUNT(*)::int FROM items WHERE tenant_id = $1 AND is_active) AS catalog_item_count`,
          [id],
        )
        .catch(() => ({
          rows: [
            {
              stocked_item_count: 0,
              warehouse_count: 0,
              total_quantity_milli: '0',
              total_value_kobo: '0',
              catalog_item_count: 0,
            },
          ],
        })),
      tx
        .query<{
          item_id: string;
          item_name: string;
          sku: string | null;
          unit: string | null;
          warehouse_id: string;
          warehouse_name: string;
          quantity_milli: string;
          avg_cost_kobo: string;
          value_kobo: string;
        }>(
          `SELECT sb.item_id, i.name AS item_name, i.sku, i.unit,
                  sb.warehouse_id, w.name AS warehouse_name,
                  sb.quantity_milli::text,
                  sb.avg_cost::text AS avg_cost_kobo,
                  sb.value::text AS value_kobo
             FROM stock_balances sb
             JOIN items i ON i.id = sb.item_id AND i.tenant_id = sb.tenant_id
             JOIN warehouses w ON w.id = sb.warehouse_id AND w.tenant_id = sb.tenant_id
            WHERE sb.tenant_id = $1 AND (sb.quantity_milli <> 0 OR sb.value <> 0)
            ORDER BY sb.value DESC, i.name ASC
            LIMIT 100`,
          [id],
        )
        .catch(() => ({ rows: [] })),
      tx.query<{
        id: string;
        period_year: number;
        period_month: number;
        status: string;
        total_gross_kobo: string;
        total_net_kobo: string;
      }>(
        `SELECT id, period_year, period_month, status,
                  COALESCE(total_gross, 0)::text AS total_gross_kobo,
                  COALESCE(total_net, 0)::text AS total_net_kobo
             FROM payroll_runs
            WHERE tenant_id = $1
            ORDER BY period_year DESC, period_month DESC
            LIMIT 12`,
        [id],
      ),
    ]);

    // Compute P&L and Balance Sheet totals from trial balance
    let totalAssets = 0n;
    let totalLiabilities = 0n;
    let totalEquity = 0n;
    let totalRevenue = 0n;
    let totalExpenses = 0n;
    for (const row of tb.rows) {
      const dr = BigInt(row.debit_kobo);
      const cr = BigInt(row.credit_kobo);
      if (row.type === 'asset') totalAssets += dr - cr;
      else if (row.type === 'liability') totalLiabilities += cr - dr;
      else if (row.type === 'equity') totalEquity += cr - dr;
      else if (row.type === 'revenue' || row.type === 'income') totalRevenue += cr - dr;
      else if (row.type === 'expense') totalExpenses += dr - cr;
    }

    return {
      consentGranted: true as const,
      companyName: t.name,
      version: t.funding_consent_version,
      grantedAt: t.funding_consent_granted_at,
      summary: {
        totalAssetsKobo: totalAssets.toString(),
        totalLiabilitiesKobo: totalLiabilities.toString(),
        totalEquityKobo: totalEquity.toString(),
        totalRevenueKobo: totalRevenue.toString(),
        totalExpensesKobo: totalExpenses.toString(),
        netIncomeKobo: (totalRevenue - totalExpenses).toString(),
        ...(kpiRes.rows[0] ?? {}),
        assets: assetsRes.rows[0],
        inventory: inventorySummaryRes.rows[0],
      },
      trialBalance: tb.rows,
      bankAccounts: banks.rows,
      fixedAssets: fixedAssetsList.rows,
      inventoryItems: inventoryItemsRes.rows,
      invoices: invoices.rows,
      bills: bills.rows,
      receipts: receipts.rows,
      journals: journals.rows,
      payrollRuns: payrollRes.rows,
    };
  }

  async financialRecords(staff: StaffProfile, id: string, ip?: string) {
    need(staff, 'companies:read');
    return this.db.tx(async (tx) => {
      const data = await this.loadFinancialRecords(tx, id);
      if (!data.consentGranted) return data;

      await this.audit.record(tx, staff, {
        action: 'company.financial_records_viewed',
        entityType: 'tenant',
        entityId: id,
        summary: `Viewed consented financial records for ${data.companyName}`,
        ip,
      });

      return data;
    });
  }

  async exportFinancialRecordsCsv(staff: StaffProfile, id: string, ip?: string) {
    need(staff, 'companies:read');
    return this.db.tx(async (tx) => {
      const data = await this.loadFinancialRecords(tx, id);
      if (!data.consentGranted) {
        throw new DomainError(
          'CONSENT_REQUIRED',
          403,
          'This business has not granted financial data-sharing consent.',
        );
      }

      const cell = (v: unknown) => {
        const s = String(v ?? '');
        const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
        return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
      };
      const row = (cols: unknown[]) => cols.map(cell).join(',');
      const naira = (kobo: string | undefined) => {
        const v = BigInt(kobo ?? '0');
        const neg = v < 0n ? '-' : '';
        const abs = v < 0n ? -v : v;
        return `${neg}${(abs / 100n).toString()}.${(abs % 100n).toString().padStart(2, '0')}`;
      };
      const qty = (milli: string | undefined) => {
        const v = BigInt(milli ?? '0');
        const neg = v < 0n ? '-' : '';
        const abs = v < 0n ? -v : v;
        const frac = (abs % 1000n).toString().padStart(3, '0').replace(/0+$/, '');
        return `${neg}${(abs / 1000n).toString()}${frac ? `.${frac}` : ''}`;
      };

      const lines: string[] = [];
      lines.push(row(['BARAKAH SUITE — FINANCING APPLICANT FINANCIAL REPORT']));
      lines.push(row(['Company', data.companyName]));
      lines.push(row(['Generated At (UTC)', new Date().toISOString()]));
      lines.push(row(['Consent Granted At', data.grantedAt ?? '']));
      lines.push(row(['Consent Version', data.version ?? '']));
      lines.push('');

      lines.push(row(['=== EXECUTIVE SUMMARY (NGN) ===']));
      lines.push(row(['Metric', 'Value']));
      lines.push(row(['Total Revenue (NGN)', naira(data.summary.totalRevenueKobo)]));
      lines.push(row(['Total Expenses (NGN)', naira(data.summary.totalExpensesKobo)]));
      lines.push(row(['Net Income (NGN)', naira(data.summary.netIncomeKobo)]));
      lines.push(row(['Total Assets (NGN)', naira(data.summary.totalAssetsKobo)]));
      lines.push(row(['Total Liabilities (NGN)', naira(data.summary.totalLiabilitiesKobo)]));
      lines.push(row(['Total Equity (NGN)', naira(data.summary.totalEquityKobo)]));
      lines.push(
        row(['Inventory Valuation (NGN)', naira(data.summary.inventory?.total_value_kobo)]),
      );
      lines.push(row(['Stocked SKUs', data.summary.inventory?.stocked_item_count ?? 0]));
      lines.push(row(['Active Fixed Assets Count', data.summary.assets?.asset_count ?? 0]));
      lines.push(row(['Fixed Assets NBV (NGN)', naira(data.summary.assets?.total_nbv_kobo)]));
      lines.push(row(['Posted Sales Invoices Count', data.summary.invoice_count ?? 0]));
      lines.push(row(['Total Invoiced (NGN)', naira(data.summary.invoiced_kobo)]));
      lines.push(row(['Total Receipts Collected (NGN)', naira(data.summary.receipts_kobo)]));
      lines.push(row(['Posted Supplier Bills Count', data.summary.bill_count ?? 0]));
      lines.push(row(['Total Billed (NGN)', naira(data.summary.billed_kobo)]));
      lines.push('');

      lines.push(row(['=== CASH & BANK ACCOUNTS ===']));
      lines.push(row(['Account Name', 'Bank', 'Currency', 'Status', 'Ledger Balance (NGN)']));
      for (const b of data.bankAccounts) {
        lines.push(
          row([
            b.name,
            b.bank_name ?? '',
            b.currency,
            b.is_active ? 'Active' : 'Inactive',
            naira(b.balance_kobo),
          ]),
        );
      }
      lines.push('');

      lines.push(row(['=== INVENTORY & STOCK VALUATION ===']));
      lines.push(
        row([
          'Item Name',
          'SKU',
          'Warehouse',
          'Quantity on Hand',
          'Unit',
          'Avg Unit Cost (NGN)',
          'Total Valuation (NGN)',
        ]),
      );
      for (const inv of data.inventoryItems) {
        lines.push(
          row([
            inv.item_name,
            inv.sku ?? '',
            inv.warehouse_name,
            qty(inv.quantity_milli),
            inv.unit ?? '',
            naira(inv.avg_cost_kobo),
            naira(inv.value_kobo),
          ]),
        );
      }
      lines.push('');

      lines.push(row(['=== FIXED ASSETS REGISTER ===']));
      lines.push(
        row([
          'Asset Code',
          'Asset Name',
          'Category',
          'Purchase Date',
          'Purchase Cost (NGN)',
          'Accumulated Depreciation (NGN)',
          'Net Book Value (NGN)',
          'Status',
        ]),
      );
      for (const fa of data.fixedAssets) {
        lines.push(
          row([
            fa.code,
            fa.name,
            fa.category_name ?? '',
            fa.purchase_date,
            naira(fa.purchase_cost_kobo),
            naira(fa.accumulated_depreciation_kobo),
            naira(fa.nbv_kobo),
            fa.status,
          ]),
        );
      }
      lines.push('');

      lines.push(row(['=== TRIAL BALANCE ===']));
      lines.push(row(['Code', 'Account', 'Type', 'Debit (NGN)', 'Credit (NGN)']));
      for (const a of data.trialBalance) {
        lines.push(row([a.code, a.name, a.type, naira(a.debit_kobo), naira(a.credit_kobo)]));
      }
      lines.push('');

      lines.push(row(['=== RECENT SALES INVOICES ===']));
      lines.push(row(['Number', 'Issue Date', 'Customer', 'Status', 'Total (NGN)']));
      for (const inv of data.invoices) {
        lines.push(
          row([
            inv.number ?? 'Draft',
            inv.issue_date,
            inv.customer_name ?? '',
            inv.status,
            naira(inv.total),
          ]),
        );
      }
      lines.push('');

      lines.push(row(['=== RECENT SUPPLIER BILLS ===']));
      lines.push(row(['Number', 'Bill Date', 'Supplier', 'Status', 'Total (NGN)']));
      for (const b of data.bills) {
        lines.push(
          row([b.number ?? 'Draft', b.bill_date, b.supplier_name ?? '', b.status, naira(b.total)]),
        );
      }
      lines.push('');

      lines.push(row(['=== RECENT RECEIPTS ===']));
      lines.push(row(['Number', 'Date', 'Customer', 'Method', 'Amount (NGN)']));
      for (const r of data.receipts) {
        lines.push(
          row([r.number ?? '', r.received_date, r.customer_name ?? '', r.method, naira(r.amount)]),
        );
      }
      lines.push('');

      lines.push(row(['=== RECENT POSTED JOURNALS ===']));
      lines.push(row(['Entry No', 'Date', 'Source', 'Description', 'Amount (NGN)']));
      for (const j of data.journals) {
        lines.push(
          row([
            j.entry_no ?? '',
            j.entry_date,
            j.source_type ?? '',
            j.description ?? '',
            naira(j.total_debit),
          ]),
        );
      }
      lines.push('');

      lines.push(row(['=== RECENT PAYROLL RUNS ===']));
      lines.push(row(['Period', 'Status', 'Total Gross (NGN)', 'Total Net (NGN)']));
      for (const pr of data.payrollRuns) {
        lines.push(
          row([
            `${pr.period_year}-${String(pr.period_month).padStart(2, '0')}`,
            pr.status,
            naira(pr.total_gross_kobo),
            naira(pr.total_net_kobo),
          ]),
        );
      }

      await this.audit.record(tx, staff, {
        action: 'company.financial_records_exported',
        entityType: 'tenant',
        entityId: id,
        summary: `Exported financial records report (CSV) for ${data.companyName}`,
        ip,
      });

      const slug = data.companyName
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 40);
      return {
        filename: `financial-report-${slug || id.slice(0, 8)}.csv`,
        csv: lines.join('\r\n'),
      };
    });
  }

  // ------------------------------------------------------------------ Feature toggles & Barakah Cooperative

  async getFeatures(tenantId: string) {
    return this.db.tx(async (tx) => {
      const r = (
        await tx.query(
          `SELECT till_count_enabled, cooperative_enabled FROM tenant_settings WHERE tenant_id = $1`,
          [tenantId],
        )
      ).rows[0];
      return {
        tillCountEnabled: r?.till_count_enabled ?? true,
        cooperativeEnabled: r?.cooperative_enabled ?? false,
      };
    });
  }

  async updateFeatures(
    staff: StaffProfile,
    tenantId: string,
    input: { tillCountEnabled?: boolean; cooperativeEnabled?: boolean },
    ip?: string,
  ) {
    return this.db.tx(async (tx) => {
      const sets: string[] = [];
      const args: unknown[] = [tenantId];
      if (input.tillCountEnabled !== undefined) {
        args.push(input.tillCountEnabled);
        sets.push(`till_count_enabled = $${args.length}`);
      }
      if (input.cooperativeEnabled !== undefined) {
        args.push(input.cooperativeEnabled);
        sets.push(`cooperative_enabled = $${args.length}`);
      }
      if (sets.length > 0) {
        await tx.query(
          `UPDATE tenant_settings SET ${sets.join(', ')}, updated_at = now() WHERE tenant_id = $1`,
          args,
        );
        await this.audit.record(tx, staff, {
          action: 'company.features_updated',
          entityType: 'tenant',
          entityId: tenantId,
          summary: `Updated feature toggles (${sets.join(', ')})`,
          ip,
        });
      }
      const r = (
        await tx.query(
          `SELECT till_count_enabled, cooperative_enabled FROM tenant_settings WHERE tenant_id = $1`,
          [tenantId],
        )
      ).rows[0];
      return {
        tillCountEnabled: r?.till_count_enabled ?? true,
        cooperativeEnabled: r?.cooperative_enabled ?? false,
      };
    });
  }

  async listCooperativeMembers() {
    return this.db.tx(async (tx) => {
      const rows = (
        await tx.query(
          `SELECT m.id, m.tenant_id, t.name AS company_name, m.member_no, m.status, m.notes, m.joined_at,
                  COALESCE((SELECT SUM(amount_kobo) FROM barakah_coop_savings s WHERE s.tenant_id = m.tenant_id AND s.kind = 'savings'), 0)::text AS savings_kobo,
                  COALESCE((SELECT SUM(amount_kobo) FROM barakah_coop_savings s WHERE s.tenant_id = m.tenant_id AND s.kind = 'ajo_collection'), 0)::text AS ajo_kobo
             FROM barakah_coop_memberships m
             JOIN tenants t ON t.id = m.tenant_id
            ORDER BY m.joined_at DESC
            LIMIT 200`,
        )
      ).rows;
      return {
        members: rows.map((r) => ({
          id: r.id as string,
          tenantId: r.tenant_id as string,
          companyName: r.company_name as string,
          memberNo: (r.member_no as string | null) ?? null,
          status: r.status as 'pending' | 'active' | 'suspended',
          notes: (r.notes as string | null) ?? null,
          joinedAt: new Date(r.joined_at).toISOString(),
          savingsKobo: String(r.savings_kobo),
          ajoKobo: String(r.ajo_kobo),
        })),
      };
    });
  }

  async updateCooperativeMember(
    staff: StaffProfile,
    tenantId: string,
    input: { status: 'pending' | 'active' | 'suspended'; memberNo?: string },
    ip?: string,
  ) {
    return this.db.tx(async (tx) => {
      const memberNo = input.memberNo?.trim() || `COOP-${tenantId.slice(0, 6).toUpperCase()}`;
      const r = await tx.query(
        `UPDATE barakah_coop_memberships
            SET status = $2, member_no = COALESCE(member_no, $3), approved_by = $4, updated_at = now()
          WHERE tenant_id = $1
          RETURNING id, status, member_no`,
        [tenantId, input.status, memberNo, staff.id],
      );
      if (r.rowCount === 0)
        throw new DomainError('NOT_FOUND', 404, 'Cooperative membership not found');
      await this.audit.record(tx, staff, {
        action: 'cooperative.member_updated',
        entityType: 'tenant',
        entityId: tenantId,
        summary: `Updated Barakah Cooperative membership to ${input.status} (${r.rows[0].member_no})`,
        ip,
      });
      return {
        id: r.rows[0].id as string,
        status: r.rows[0].status as string,
        memberNo: r.rows[0].member_no as string,
      };
    });
  }

  // ------------------------------------------------------------------ Central Barakah Cooperative Ajo / Esusu

  async listCentralAjoGroups() {
    return this.db.tx(async (tx) => {
      const [groupsQ, membersQ, paymentsQ] = await Promise.all([
        tx.query(
          `SELECT id, name, amount_kobo::text, every, starts_on::text AS starts_on, status, created_at
             FROM barakah_coop_ajo_groups
            ORDER BY created_at DESC`,
        ),
        tx.query(
          `SELECT m.group_id, m.tenant_id, m.turn, t.name AS company_name, cm.member_no
             FROM barakah_coop_ajo_members m
             JOIN tenants t ON t.id = m.tenant_id
             LEFT JOIN barakah_coop_memberships cm ON cm.tenant_id = m.tenant_id
            ORDER BY m.group_id, m.turn ASC`,
        ),
        tx.query(
          `SELECT id, group_id, tenant_id, round, kind, amount_kobo::text, payment_date::text AS payment_date,
                  reference, notes
             FROM barakah_coop_ajo_payments
            ORDER BY payment_date DESC, created_at DESC`,
        ),
      ]);

      const groups = groupsQ.rows.map((g) => {
        const gId = g.id as string;
        const amt = BigInt(g.amount_kobo as string);
        const mems = membersQ.rows.filter((m) => m.group_id === gId);
        const pays = paymentsQ.rows.filter((p) => p.group_id === gId);
        const rounds = mems.map((m) => {
          const roundNo = Number(m.turn);
          const roundPays = pays.filter((p) => Number(p.round) === roundNo);
          const collected = roundPays
            .filter((p) => p.kind === 'contribution')
            .reduce((acc, p) => acc + BigInt(p.amount_kobo as string), 0n);
          const paidOut = roundPays
            .filter((p) => p.kind === 'payout')
            .reduce((acc, p) => acc + BigInt(p.amount_kobo as string), 0n);
          const expected = amt * BigInt(mems.length);
          return {
            round: roundNo,
            collectorTenantId: m.tenant_id as string,
            collectorName: m.company_name as string,
            expectedKobo: expected.toString(),
            collectedKobo: collected.toString(),
            paidOutKobo: paidOut.toString(),
            availableToPayOutKobo: (collected > paidOut ? collected - paidOut : 0n).toString(),
          };
        });
        return {
          id: gId,
          name: g.name as string,
          amountKobo: amt.toString(),
          every: g.every as 'week' | 'fortnight' | 'month',
          startsOn: g.starts_on as string,
          status: g.status as 'active' | 'completed' | 'cancelled',
          members: mems.map((m) => ({
            tenantId: m.tenant_id as string,
            companyName: m.company_name as string,
            memberNo: (m.member_no as string | null) ?? null,
            turn: Number(m.turn),
          })),
          rounds,
        };
      });

      return { groups };
    });
  }

  async createCentralAjoGroup(
    staff: StaffProfile,
    input: {
      name: string;
      amountKobo: string;
      every: 'week' | 'fortnight' | 'month';
      startsOn: string;
      tenantIds: string[];
    },
    ip?: string,
  ) {
    return this.db.tx(async (tx) => {
      const uniqueIds = [...new Set(input.tenantIds)];
      if (uniqueIds.length !== input.tenantIds.length)
        throw new DomainError(
          'DUPLICATE_MEMBER',
          422,
          'Each organization can appear only once in an Ajo group',
        );
      const activeQ = await tx.query<{ tenant_id: string }>(
        `SELECT tenant_id FROM barakah_coop_memberships WHERE tenant_id = ANY($1::uuid[]) AND status = 'active'`,
        [uniqueIds],
      );
      if (activeQ.rowCount !== uniqueIds.length)
        throw new DomainError(
          'INACTIVE_COOP_MEMBER',
          422,
          'Every organization in an Ajo group must be an active Barakah Cooperative member',
        );

      const id = randomUUID();
      await tx.query(
        `INSERT INTO barakah_coop_ajo_groups (id, name, amount_kobo, every, starts_on, created_by)
         VALUES ($1,$2,$3,$4,$5::date,$6)`,
        [id, input.name.trim(), input.amountKobo, input.every, input.startsOn, staff.id],
      );
      for (const [idx, tid] of uniqueIds.entries()) {
        await tx.query(
          `INSERT INTO barakah_coop_ajo_members (group_id, tenant_id, turn) VALUES ($1,$2,$3)`,
          [id, tid, idx + 1],
        );
      }
      await this.audit.record(tx, staff, {
        action: 'cooperative.ajo_group_created',
        entityType: 'barakah_coop_ajo_group',
        entityId: id,
        summary: `Created central Ajo group "${input.name}" with ${uniqueIds.length} member organizations`,
        ip,
      });
      return {
        id,
        name: input.name.trim(),
        memberCount: uniqueIds.length,
        status: 'active' as const,
      };
    });
  }

  async recordCentralAjoPayment(
    staff: StaffProfile,
    groupId: string,
    input: {
      tenantId: string;
      round: number;
      kind: 'contribution' | 'payout';
      amountKobo: string;
      paymentDate: string;
      reference?: string;
      notes?: string;
    },
    ip?: string,
  ) {
    return this.db.tx(async (tx) => {
      const g = (
        await tx.query(`SELECT * FROM barakah_coop_ajo_groups WHERE id = $1 FOR UPDATE`, [groupId])
      ).rows[0];
      if (!g) throw new DomainError('NOT_FOUND', 404, 'Ajo group not found');
      if (g.status !== 'active')
        throw new DomainError(
          'GROUP_NOT_ACTIVE',
          409,
          'Payments can only be recorded on active Ajo groups',
        );

      const mems = (
        await tx.query<{ tenant_id: string; turn: number }>(
          `SELECT tenant_id, turn FROM barakah_coop_ajo_members WHERE group_id = $1 ORDER BY turn`,
          [groupId],
        )
      ).rows;
      if (input.round < 1 || input.round > mems.length)
        throw new DomainError('INVALID_ROUND', 422, `Round must be between 1 and ${mems.length}`);
      if (!mems.some((m) => m.tenant_id === input.tenantId))
        throw new DomainError(
          'NOT_IN_GROUP',
          409,
          'That organization is not a member of this Ajo group',
        );

      const amt = BigInt(input.amountKobo);
      if (input.kind === 'contribution') {
        const alreadyQ = await tx.query<{ paid: string }>(
          `SELECT COALESCE(SUM(amount_kobo), 0)::text AS paid
             FROM barakah_coop_ajo_payments
            WHERE group_id = $1 AND round = $2 AND tenant_id = $3 AND kind = 'contribution'`,
          [groupId, input.round, input.tenantId],
        );
        const already = BigInt(alreadyQ.rows[0]!.paid);
        const perMember = BigInt(g.amount_kobo as string);
        if (already + amt > perMember)
          throw new DomainError(
            'OVERPAYMENT',
            409,
            'Contribution exceeds what this organization owes for this round',
          );
      } else {
        const turnHolder = mems.find((m) => Number(m.turn) === input.round)!;
        if (turnHolder.tenant_id !== input.tenantId)
          throw new DomainError(
            'NOT_THEIR_TURN',
            409,
            `Only the Turn ${input.round} organization can collect the Round ${input.round} payout`,
          );
        const potQ = await tx.query<{ collected: string; paid_out: string }>(
          `SELECT COALESCE(SUM(amount_kobo) FILTER (WHERE kind = 'contribution'), 0)::text AS collected,
                  COALESCE(SUM(amount_kobo) FILTER (WHERE kind = 'payout'), 0)::text AS paid_out
             FROM barakah_coop_ajo_payments
            WHERE group_id = $1 AND round = $2`,
          [groupId, input.round],
        );
        const available = BigInt(potQ.rows[0]!.collected) - BigInt(potQ.rows[0]!.paid_out);
        if (amt > available)
          throw new DomainError(
            'INSUFFICIENT_ROUND_POT',
            409,
            'Payout cannot exceed the total contributions collected in this round',
          );
      }

      const id = randomUUID();
      await tx.query(
        `INSERT INTO barakah_coop_ajo_payments
           (id, group_id, tenant_id, round, kind, amount_kobo, payment_date, reference, notes, recorded_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7::date,$8,$9,$10)`,
        [
          id,
          groupId,
          input.tenantId,
          input.round,
          input.kind,
          amt.toString(),
          input.paymentDate,
          input.reference ?? null,
          input.notes ?? null,
          staff.id,
        ],
      );
      await this.audit.record(tx, staff, {
        action: `cooperative.ajo_${input.kind}`,
        entityType: 'barakah_coop_ajo_group',
        entityId: groupId,
        summary: `Recorded Ajo ${input.kind} of ${amt} kobo for round ${input.round}`,
        ip,
      });
      return { id, groupId, round: input.round, kind: input.kind, amountKobo: amt.toString() };
    });
  }

  async updateCentralAjoGroupStatus(
    staff: StaffProfile,
    groupId: string,
    status: 'active' | 'completed' | 'cancelled',
    ip?: string,
  ) {
    return this.db.tx(async (tx) => {
      const r = await tx.query(
        `UPDATE barakah_coop_ajo_groups SET status = $2, updated_at = now() WHERE id = $1 RETURNING id, status`,
        [groupId, status],
      );
      if (r.rowCount === 0) throw new DomainError('NOT_FOUND', 404, 'Ajo group not found');
      await this.audit.record(tx, staff, {
        action: 'cooperative.ajo_group_status',
        entityType: 'barakah_coop_ajo_group',
        entityId: groupId,
        summary: `Updated central Ajo group status to ${status}`,
        ip,
      });
      return { id: groupId, status };
    });
  }

  // ------------------------------------------------------------------ Central Cooperative: Savings Confirmation, Withdrawals, Surplus & Group Buying

  async listCooperativeSavings() {
    return this.db.tx(async (tx) => {
      const rows = (
        await tx.query(
          `SELECT s.id, s.tenant_id, t.name AS company_name, s.kind, s.amount_kobo::text,
                  s.contribution_date::text AS contribution_date, s.reference, s.notes, s.status
             FROM barakah_coop_savings s
             JOIN tenants t ON t.id = s.tenant_id
            ORDER BY CASE WHEN s.status = 'recorded' THEN 0 ELSE 1 END, s.contribution_date DESC
            LIMIT 200`,
        )
      ).rows;
      return {
        entries: rows.map((r) => ({
          id: r.id as string,
          tenantId: r.tenant_id as string,
          companyName: r.company_name as string,
          kind: r.kind as 'savings' | 'ajo_collection',
          amountKobo: String(r.amount_kobo),
          date: r.contribution_date as string,
          reference: (r.reference as string | null) ?? null,
          notes: (r.notes as string | null) ?? null,
          status: r.status as 'recorded' | 'confirmed',
        })),
      };
    });
  }

  async confirmCooperativeSaving(staff: StaffProfile, savingId: string, ip?: string) {
    return this.db.tx(async (tx) => {
      const r = await tx.query(
        `UPDATE barakah_coop_savings SET status = 'confirmed' WHERE id = $1 RETURNING id, tenant_id, amount_kobo::text`,
        [savingId],
      );
      if (r.rowCount === 0) throw new DomainError('NOT_FOUND', 404, 'Savings entry not found');
      await this.audit.record(tx, staff, {
        action: 'cooperative.saving_confirmed',
        entityType: 'barakah_coop_saving',
        entityId: savingId,
        summary: `Confirmed cooperative contribution ${r.rows[0].amount_kobo} kobo`,
        ip,
      });
      return { id: savingId, status: 'confirmed' as const };
    });
  }

  async listCooperativeWithdrawals() {
    return this.db.tx(async (tx) => {
      const rows = (
        await tx.query(
          `SELECT w.id, w.tenant_id, t.name AS company_name, w.amount_kobo::text, w.reason,
                  w.bank_details, w.status, w.decision_note, w.created_at, w.paid_at
             FROM barakah_coop_withdrawals w
             JOIN tenants t ON t.id = w.tenant_id
            ORDER BY CASE WHEN w.status = 'pending' THEN 0 ELSE 1 END, w.created_at DESC
            LIMIT 200`,
        )
      ).rows;
      return {
        withdrawals: rows.map((r) => ({
          id: r.id as string,
          tenantId: r.tenant_id as string,
          companyName: r.company_name as string,
          amountKobo: String(r.amount_kobo),
          reason: r.reason as string,
          bankDetails: (r.bank_details as string | null) ?? null,
          status: r.status as 'pending' | 'approved' | 'paid' | 'rejected',
          decisionNote: (r.decision_note as string | null) ?? null,
          createdAt: new Date(r.created_at).toISOString(),
          paidAt: r.paid_at ? new Date(r.paid_at).toISOString() : null,
        })),
      };
    });
  }

  async decideCooperativeWithdrawal(
    staff: StaffProfile,
    withdrawalId: string,
    input: { status: 'approved' | 'paid' | 'rejected'; decisionNote?: string },
    ip?: string,
  ) {
    return this.db.tx(async (tx) => {
      const cur = (
        await tx.query(`SELECT * FROM barakah_coop_withdrawals WHERE id = $1 FOR UPDATE`, [
          withdrawalId,
        ])
      ).rows[0];
      if (!cur) throw new DomainError('NOT_FOUND', 404, 'Withdrawal request not found');
      if (cur.status === 'paid' || cur.status === 'rejected')
        throw new DomainError('INVALID_STATE', 409, `Withdrawal is already ${cur.status}`);

      await tx.query(
        `UPDATE barakah_coop_withdrawals
            SET status = $2,
                decision_note = COALESCE($3, decision_note),
                decided_by = $4,
                decided_at = now(),
                paid_at = CASE WHEN $2 = 'paid' THEN now() ELSE paid_at END
          WHERE id = $1`,
        [withdrawalId, input.status, input.decisionNote ?? null, staff.id],
      );
      await this.audit.record(tx, staff, {
        action: `cooperative.withdrawal_${input.status}`,
        entityType: 'barakah_coop_withdrawal',
        entityId: withdrawalId,
        summary: `Withdrawal ${withdrawalId} marked ${input.status}`,
        ip,
      });
      return { id: withdrawalId, status: input.status };
    });
  }

  async listCooperativeDistributions() {
    return this.db.tx(async (tx) => {
      const [distsQ, linesQ] = await Promise.all([
        tx.query(`SELECT * FROM barakah_coop_distributions ORDER BY created_at DESC LIMIT 100`),
        tx.query(
          `SELECT l.distribution_id, l.tenant_id, t.name AS company_name, l.amount_kobo::text
             FROM barakah_coop_distribution_lines l
             JOIN tenants t ON t.id = l.tenant_id
            ORDER BY l.amount_kobo DESC`,
        ),
      ]);
      return {
        distributions: distsQ.rows.map((d) => ({
          id: d.id as string,
          title: d.title as string,
          periodLabel: d.period_label as string,
          basis: d.basis as 'equal' | 'savings_pro_rata',
          totalKobo: String(d.total_kobo),
          status: d.status as 'draft' | 'distributed' | 'cancelled',
          distributedAt: d.distributed_at ? new Date(d.distributed_at).toISOString() : null,
          lines: linesQ.rows
            .filter((l) => l.distribution_id === d.id)
            .map((l) => ({
              tenantId: l.tenant_id as string,
              companyName: l.company_name as string,
              amountKobo: String(l.amount_kobo),
            })),
        })),
      };
    });
  }

  async createCooperativeDistribution(
    staff: StaffProfile,
    input: {
      title: string;
      periodLabel: string;
      totalKobo: string;
      basis: 'equal' | 'savings_pro_rata';
    },
    ip?: string,
  ) {
    return this.db.tx(async (tx) => {
      const mems = (
        await tx.query<{ tenant_id: string; savings: string }>(
          `SELECT m.tenant_id,
                  COALESCE((SELECT SUM(s.amount_kobo) FROM barakah_coop_savings s
                             WHERE s.tenant_id = m.tenant_id AND s.status = 'confirmed'), 0)::text AS savings
             FROM barakah_coop_memberships m
            WHERE m.status = 'active'
            ORDER BY m.joined_at ASC`,
        )
      ).rows;
      if (mems.length === 0)
        throw new DomainError(
          'NO_ACTIVE_MEMBERS',
          422,
          'Approve at least one active cooperative member first',
        );

      const total = BigInt(input.totalKobo);
      const totalSav = mems.reduce((acc, m) => acc + BigInt(m.savings), 0n);
      const useProRata = input.basis === 'savings_pro_rata' && totalSav > 0n;

      const id = randomUUID();
      await tx.query(
        `INSERT INTO barakah_coop_distributions (id, title, period_label, basis, total_kobo, created_by)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [id, input.title.trim(), input.periodLabel.trim(), input.basis, total.toString(), staff.id],
      );

      let allocated = 0n;
      for (let i = 0; i < mems.length; i++) {
        const m = mems[i]!;
        const isLast = i === mems.length - 1;
        const share = isLast
          ? total - allocated
          : useProRata
            ? (total * BigInt(m.savings)) / totalSav
            : total / BigInt(mems.length);
        allocated += share;
        await tx.query(
          `INSERT INTO barakah_coop_distribution_lines (distribution_id, tenant_id, amount_kobo)
           VALUES ($1,$2,$3)`,
          [id, m.tenant_id, share.toString()],
        );
      }

      await this.audit.record(tx, staff, {
        action: 'cooperative.distribution_created',
        entityType: 'barakah_coop_distribution',
        entityId: id,
        summary: `Created surplus distribution "${input.title}" (${total} kobo across ${mems.length} members)`,
        ip,
      });
      return { id, status: 'draft' as const, memberCount: mems.length };
    });
  }

  async distributeCooperativeSurplus(staff: StaffProfile, distributionId: string, ip?: string) {
    return this.db.tx(async (tx) => {
      const r = await tx.query(
        `UPDATE barakah_coop_distributions
            SET status = 'distributed', distributed_at = now()
          WHERE id = $1 AND status = 'draft'
          RETURNING id, title`,
        [distributionId],
      );
      if (r.rowCount === 0)
        throw new DomainError(
          'INVALID_STATE',
          409,
          'Distribution not found or already distributed',
        );
      await this.audit.record(tx, staff, {
        action: 'cooperative.distribution_released',
        entityType: 'barakah_coop_distribution',
        entityId: distributionId,
        summary: `Released surplus distribution "${r.rows[0].title}" to members`,
        ip,
      });
      return { id: distributionId, status: 'distributed' as const };
    });
  }

  async listCooperativeGroupOrders() {
    return this.db.tx(async (tx) => {
      const [ordersQ, pledgesQ] = await Promise.all([
        tx.query(
          `SELECT id, title, supplier_name, item_description, unit_price_kobo::text, target_quantity,
                  closes_on::text AS closes_on, status, created_at
             FROM barakah_coop_group_orders
            ORDER BY created_at DESC LIMIT 100`,
        ),
        tx.query(
          `SELECT p.order_id, p.tenant_id, t.name AS company_name, p.quantity, p.total_kobo::text, p.notes
             FROM barakah_coop_group_order_pledges p
             JOIN tenants t ON t.id = p.tenant_id
            ORDER BY p.created_at ASC`,
        ),
      ]);
      return {
        orders: ordersQ.rows.map((o) => {
          const pledges = pledgesQ.rows.filter((p) => p.order_id === o.id);
          const pledgedQty = pledges.reduce((acc, p) => acc + Number(p.quantity), 0);
          const pledgedKobo = pledges.reduce((acc, p) => acc + BigInt(p.total_kobo as string), 0n);
          return {
            id: o.id as string,
            title: o.title as string,
            supplierName: o.supplier_name as string,
            itemDescription: o.item_description as string,
            unitPriceKobo: String(o.unit_price_kobo),
            targetQuantity: Number(o.target_quantity),
            pledgedQuantity: pledgedQty,
            pledgedKobo: pledgedKobo.toString(),
            closesOn: o.closes_on as string,
            status: o.status as 'open' | 'ordered' | 'delivered' | 'cancelled',
            pledges: pledges.map((p) => ({
              tenantId: p.tenant_id as string,
              companyName: p.company_name as string,
              quantity: Number(p.quantity),
              totalKobo: String(p.total_kobo),
              notes: (p.notes as string | null) ?? null,
            })),
          };
        }),
      };
    });
  }

  async createCooperativeGroupOrder(
    staff: StaffProfile,
    input: {
      title: string;
      supplierName: string;
      itemDescription: string;
      unitPriceKobo: string;
      targetQuantity: number;
      closesOn: string;
    },
    ip?: string,
  ) {
    return this.db.tx(async (tx) => {
      const id = randomUUID();
      await tx.query(
        `INSERT INTO barakah_coop_group_orders
           (id, title, supplier_name, item_description, unit_price_kobo, target_quantity, closes_on, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7::date,$8)`,
        [
          id,
          input.title.trim(),
          input.supplierName.trim(),
          input.itemDescription.trim(),
          input.unitPriceKobo,
          input.targetQuantity,
          input.closesOn,
          staff.id,
        ],
      );
      await this.audit.record(tx, staff, {
        action: 'cooperative.group_order_created',
        entityType: 'barakah_coop_group_order',
        entityId: id,
        summary: `Opened group-buying pool "${input.title}" (${input.targetQuantity} units)`,
        ip,
      });
      return { id, status: 'open' as const };
    });
  }

  async updateCooperativeGroupOrderStatus(
    staff: StaffProfile,
    orderId: string,
    status: 'open' | 'ordered' | 'delivered' | 'cancelled',
    ip?: string,
  ) {
    return this.db.tx(async (tx) => {
      const r = await tx.query(
        `UPDATE barakah_coop_group_orders SET status = $2, updated_at = now() WHERE id = $1 RETURNING id`,
        [orderId, status],
      );
      if (r.rowCount === 0) throw new DomainError('NOT_FOUND', 404, 'Group order not found');
      await this.audit.record(tx, staff, {
        action: 'cooperative.group_order_status',
        entityType: 'barakah_coop_group_order',
        entityId: orderId,
        summary: `Updated group-buying pool status to ${status}`,
        ip,
      });
      return { id: orderId, status };
    });
  }
}

export { ATTENTION };
