import { hasPaid, onPaidPlan, refundedOn } from '../../billing/revenue-sql.js';
import { Inject, Injectable } from '@nestjs/common';
import ExcelJS from 'exceljs';
import PDFDocument from 'pdfkit';
import { randomUUID } from 'node:crypto';
import { DomainError } from '../../common/domain-error.js';
import { PlatformAuditService } from './platform-audit.service.js';
import type { StaffProfile } from './platform-auth.service.js';
import { PlatformDbService } from './platform-db.service.js';

export type StaffDepartment =
  | 'sales'
  | 'implementation'
  | 'customer_service'
  | 'finance'
  | 'compliance'
  | 'operations'
  | 'executive';

/** A staff member's performance department: its own column (0103), apart from the profile's free-text department. */
const DEPT_SQL = 'performance_department';

export type PerformanceStatus = 'exceeding' | 'on_track' | 'underperforming' | 'no_target';
export type BonusReviewPeriod = 'monthly' | 'quarterly' | 'biannual' | 'annual';
export type CustomKpiMetricSource =
  | 'manual'
  | 'auto_investments'
  | 'auto_approved_funding'
  | 'auto_sales_revenue'
  | 'auto_implementations'
  | 'auto_demos'
  | 'auto_tickets_resolved';
export type CustomKpiUnit = 'currency_kobo' | 'count' | 'percent' | 'hours';

export interface SalesBonusPolicy {
  enabled: boolean;
  defaultRateBps: number;
  reviewPeriod: BonusReviewPeriod;
  minRevenueKobo: string;
  autoAccrueOnPayment: boolean;
  notes: string | null;
}

function ratePerformance(pct: number | null): PerformanceStatus {
  if (pct === null) return 'no_target';
  if (pct >= 100) return 'exceeding';
  if (pct >= 75) return 'on_track';
  return 'underperforming';
}

export interface PerformanceFilters {
  staffId?: string;
  department?: string;
  from?: string;
  to?: string;
}

function formatNairaPlain(kobo: string | bigint): string {
  const n = Number(BigInt(kobo)) / 100;
  return `NGN ${n.toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

@Injectable()
export class PlatformStaffPerformanceService {
  constructor(
    @Inject(PlatformDbService) private readonly db: PlatformDbService,
    @Inject(PlatformAuditService) private readonly audit: PlatformAuditService,
  ) {}

  async getAnalytics(filters: PerformanceFilters) {
    const now = new Date(Date.now() + 3_600_000); // the calendar in Lagos, read through the UTC fields
    const defaultFrom = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}-01`;
    const fromDate = filters.from || defaultFrom;
    const toDate = filters.to || now.toISOString().slice(0, 10);
    const targetYear = Number(fromDate.slice(0, 4)) || now.getUTCFullYear();
    const targetMonth = Number(fromDate.slice(5, 7)) || now.getUTCMonth() + 1;

    return this.db.tx(async (tx) => {
      const staffRows = (
        await tx.query<{
          id: string;
          name: string;
          email: string;
          role: string;
          department: StaffDepartment;
          sales_code: string | null;
          commission_bps: number;
          is_active: boolean;
        }>(
          `SELECT id, name, email, role, ${DEPT_SQL} AS department, sales_code, commission_bps, (status = 'active') AS is_active
             FROM platform_users
            WHERE status = 'active'
              AND ($1::uuid IS NULL OR id = $1)
              AND ($2::text IS NULL OR ${DEPT_SQL} = $2)
            ORDER BY name ASC`,
          [filters.staffId || null, filters.department || null],
        )
      ).rows;

      const allStaff = (
        await tx.query<{
          id: string;
          name: string;
          email: string;
          role: string;
          department: StaffDepartment;
          sales_code: string | null;
          commission_bps: number;
        }>(
          `SELECT id, name, email, role, ${DEPT_SQL} AS department, sales_code, commission_bps
             FROM platform_users
            WHERE status = 'active'
            ORDER BY name ASC`,
        )
      ).rows;

      const targets = new Map(
        (
          await tx.query<{
            staff_id: string;
            sales_target_kobo: string;
            customers_target: number;
            onboarding_target: number;
            demos_target: number;
            tickets_target: number;
            sla_hours_target: string;
          }>(
            `SELECT staff_id, sales_target_kobo::text, customers_target, onboarding_target,
                    demos_target, tickets_target, sla_hours_target::text
               FROM staff_kpi_targets
              WHERE period_year = $1 AND period_month = $2`,
            [targetYear, targetMonth],
          )
        ).rows.map((r) => [r.staff_id, r]),
      );

      const policyRow = (
        await tx.query<{
          enabled: boolean;
          default_rate_bps: number;
          review_period: BonusReviewPeriod;
          min_revenue_kobo: string;
          auto_accrue_on_payment: boolean;
          notes: string | null;
        }>(
          `SELECT enabled, default_rate_bps, review_period, min_revenue_kobo::text,
                  auto_accrue_on_payment, notes
             FROM staff_sales_bonus_policy
            WHERE id = 1`,
        )
      ).rows[0];

      const bonusPolicy: SalesBonusPolicy = policyRow
        ? {
            enabled: policyRow.enabled,
            defaultRateBps: policyRow.default_rate_bps,
            reviewPeriod: policyRow.review_period,
            minRevenueKobo: policyRow.min_revenue_kobo,
            autoAccrueOnPayment: policyRow.auto_accrue_on_payment,
            notes: policyRow.notes,
          }
        : {
            enabled: true,
            defaultRateBps: 500,
            reviewPeriod: 'biannual',
            minRevenueKobo: '0',
            autoAccrueOnPayment: true,
            notes: null,
          };

      // 1. Sales Team metrics per staff
      const salesAgg = new Map(
        (
          await tx.query<{
            staff_id: string;
            total_customers: number;
            trial_customers: number;
            paying_customers: number;
            revenue_kobo: string;
            comm_earned_kobo: string;
            comm_paid_kobo: string;
            crm_leads_total: number;
            crm_leads_converted: number;
            crm_pending_followups: number;
          }>(
            `SELECT pu.id AS staff_id,
                    (SELECT COUNT(DISTINCT t.id)::int
                       FROM tenants t
                      WHERE (t.sales_staff_id = pu.id
                             OR (pu.sales_code IS NOT NULL AND UPPER(COALESCE(t.referral_code,'')) = UPPER(pu.sales_code)))
                        AND (t.created_at AT TIME ZONE 'Africa/Lagos')::date BETWEEN $1::date AND $2::date) AS total_customers,
                    (SELECT COUNT(DISTINCT t.id)::int
                       FROM tenants t
                       LEFT JOIN subscriptions s ON s.tenant_id = t.id
                      WHERE (t.sales_staff_id = pu.id
                             OR (pu.sales_code IS NOT NULL AND UPPER(COALESCE(t.referral_code,'')) = UPPER(pu.sales_code)))
                        AND COALESCE(s.status, 'trialing') = 'trialing'
                        AND (t.created_at AT TIME ZONE 'Africa/Lagos')::date BETWEEN $1::date AND $2::date) AS trial_customers,
                    (SELECT COUNT(DISTINCT t.id)::int
                       FROM tenants t
                       JOIN subscriptions s ON s.tenant_id = t.id
                      WHERE (t.sales_staff_id = pu.id
                             OR (pu.sales_code IS NOT NULL AND UPPER(COALESCE(t.referral_code,'')) = UPPER(pu.sales_code)))
                        AND ${onPaidPlan('s')}
                        AND ${hasPaid('t.id')}
                        AND (t.created_at AT TIME ZONE 'Africa/Lagos')::date BETWEEN $1::date AND $2::date) AS paying_customers,
                    COALESCE((SELECT SUM(st.amount_paid)
                                FROM (SELECT tenant_id, amount_paid, created_at FROM settlements
                                      UNION ALL
                                      SELECT tenant_id, -amount, refunded_at FROM billing_refunds) st
                                JOIN tenants t ON t.id = st.tenant_id
                               WHERE (t.sales_staff_id = pu.id
                                      OR (pu.sales_code IS NOT NULL AND UPPER(COALESCE(t.referral_code,'')) = UPPER(pu.sales_code)))
                                 AND (st.created_at AT TIME ZONE 'Africa/Lagos')::date BETWEEN $1::date AND $2::date), 0)::text AS revenue_kobo,
                    COALESCE((SELECT SUM(c.commission_amount_kobo)
                                FROM staff_sales_commissions c
                               WHERE c.staff_id = pu.id AND c.status <> 'reversed'
                                 AND (c.created_at AT TIME ZONE 'Africa/Lagos')::date BETWEEN $1::date AND $2::date), 0)::text AS comm_earned_kobo,
                    COALESCE((SELECT SUM(c.commission_amount_kobo)
                                FROM staff_sales_commissions c
                               WHERE c.staff_id = pu.id AND c.status = 'paid'
                                 AND (c.created_at AT TIME ZONE 'Africa/Lagos')::date BETWEEN $1::date AND $2::date), 0)::text AS comm_paid_kobo,
                    (SELECT COUNT(*)::int FROM admin_sales_leads l
                      WHERE l.assigned_staff_id = pu.id
                        AND (l.created_at AT TIME ZONE 'Africa/Lagos')::date BETWEEN $1::date AND $2::date) AS crm_leads_total,
                    (SELECT COUNT(*)::int FROM admin_sales_leads l
                      WHERE l.assigned_staff_id = pu.id AND l.stage = 'converted'
                        AND (COALESCE(l.converted_at, l.updated_at) AT TIME ZONE 'Africa/Lagos')::date BETWEEN $1::date AND $2::date) AS crm_leads_converted,
                    (SELECT COUNT(*)::int FROM admin_sales_leads l
                      WHERE l.assigned_staff_id = pu.id
                        AND l.next_follow_up_at IS NOT NULL
                        AND l.stage NOT IN ('converted', 'lost')) AS crm_pending_followups
               FROM platform_users pu
              WHERE pu.status = 'active'`,
            [fromDate, toDate],
          )
        ).rows.map((r) => [r.staff_id, r]),
      );

      // Sales acquisition & commission history
      const salesHistory = (
        await tx.query<{
          id: string;
          staff_id: string;
          staff_name: string;
          tenant_id: string;
          company_name: string;
          gross_amount_kobo: string;
          commission_bps: number;
          commission_amount_kobo: string;
          status: string;
          paid_reference: string | null;
          created_at: string;
        }>(
          `SELECT c.id, c.staff_id, pu.name AS staff_name, c.tenant_id, t.name AS company_name,
                  c.gross_amount_kobo::text, c.commission_bps, c.commission_amount_kobo::text,
                  c.status, c.paid_reference, c.created_at::text
             FROM staff_sales_commissions c
             JOIN platform_users pu ON pu.id = c.staff_id
             JOIN tenants t ON t.id = c.tenant_id
            WHERE ($1::uuid IS NULL OR c.staff_id = $1)
              AND (c.created_at AT TIME ZONE 'Africa/Lagos')::date BETWEEN $2::date AND $3::date
            ORDER BY c.created_at DESC
            LIMIT 100`,
          [filters.staffId || null, fromDate, toDate],
        )
      ).rows;

      // 2. Implementation Team metrics per staff
      const implAgg = new Map(
        (
          await tx.query<{
            staff_id: string;
            customers_assigned: number;
            completed: number;
            pending: number;
            sessions_conducted: number;
            avg_days: string | null;
          }>(
            `SELECT staff_id,
                    COUNT(*)::int AS customers_assigned,
                    COUNT(*) FILTER (WHERE status = 'completed')::int AS completed,
                    COUNT(*) FILTER (WHERE status IN ('pending', 'in_progress', 'on_hold'))::int AS pending,
                    COALESCE(SUM(sessions_conducted), 0)::int AS sessions_conducted,
                    ROUND(AVG(EXTRACT(EPOCH FROM (completed_at - assigned_at)) / 86400.0) FILTER (WHERE status = 'completed' AND completed_at IS NOT NULL)::numeric, 1)::text AS avg_days
               FROM staff_implementations
              WHERE (assigned_at AT TIME ZONE 'Africa/Lagos')::date BETWEEN $1::date AND $2::date
                 OR (completed_at IS NOT NULL AND (completed_at AT TIME ZONE 'Africa/Lagos')::date BETWEEN $1::date AND $2::date)
              GROUP BY staff_id`,
            [fromDate, toDate],
          )
        ).rows.map((r) => [r.staff_id, r]),
      );

      // Completed demos from Demo Requests per staff
      const demosAgg = new Map(
        (
          await tx.query<{ staff_id: string; demos_completed: number }>(
            `SELECT demo_completed_by AS staff_id, COUNT(*)::int AS demos_completed
               FROM enquiries
              WHERE kind = 'demo'
                AND demo_completed_by IS NOT NULL
                AND (demo_completed_at AT TIME ZONE 'Africa/Lagos')::date BETWEEN $1::date AND $2::date
              GROUP BY demo_completed_by`,
            [fromDate, toDate],
          )
        ).rows.map((r) => [r.staff_id, r.demos_completed]),
      );

      // 3. Customer Service Team metrics per staff
      const csAgg = new Map(
        (
          await tx.query<{
            staff_id: string;
            customers_assigned: number;
            retained_customers: number;
            tickets_handled: number;
            tickets_resolved: number;
            tickets_outstanding: number;
            avg_response_hours: string | null;
            avg_resolution_hours: string | null;
            avg_csat: string | null;
          }>(
            `SELECT pu.id AS staff_id,
                    (SELECT COUNT(*)::int FROM company_assignments ca WHERE ca.staff_id = pu.id) AS customers_assigned,
                    (SELECT COUNT(*)::int
                       FROM company_assignments ca
                       JOIN subscriptions s ON s.tenant_id = ca.company_id
                      WHERE ca.staff_id = pu.id AND s.status IN ('active', 'trialing')) AS retained_customers,
                    -- a ticket is theirs if it is assigned to them or they resolved it; resolved work counts in the
                    -- period it was resolved, and outstanding work is what they hold open now
                    (SELECT COUNT(*)::int FROM support_tickets st
                      WHERE (st.assigned_to = pu.id OR st.resolved_by = pu.id)
                        AND ((st.created_at AT TIME ZONE 'Africa/Lagos')::date BETWEEN $1::date AND $2::date
                             OR (st.resolved_at AT TIME ZONE 'Africa/Lagos')::date BETWEEN $1::date AND $2::date)) AS tickets_handled,
                    (SELECT COUNT(*)::int FROM support_tickets st
                      WHERE COALESCE(st.resolved_by, st.assigned_to) = pu.id AND st.status IN ('resolved', 'closed')
                        AND (st.resolved_at AT TIME ZONE 'Africa/Lagos')::date BETWEEN $1::date AND $2::date) AS tickets_resolved,
                    (SELECT COUNT(*)::int FROM support_tickets st
                      WHERE st.assigned_to = pu.id
                        AND st.status IN ('open', 'in_progress', 'waiting_customer')) AS tickets_outstanding,
                    (SELECT ROUND(AVG(EXTRACT(EPOCH FROM (st.first_responded_at - st.created_at)) / 3600.0)::numeric, 1)::text
                       FROM support_tickets st
                      WHERE st.assigned_to = pu.id AND st.first_responded_at IS NOT NULL
                        AND (st.created_at AT TIME ZONE 'Africa/Lagos')::date BETWEEN $1::date AND $2::date) AS avg_response_hours,
                    (SELECT ROUND(AVG(EXTRACT(EPOCH FROM (st.resolved_at - st.created_at)) / 3600.0)::numeric, 1)::text
                       FROM support_tickets st
                      WHERE COALESCE(st.resolved_by, st.assigned_to) = pu.id AND st.resolved_at IS NOT NULL
                        AND (st.resolved_at AT TIME ZONE 'Africa/Lagos')::date BETWEEN $1::date AND $2::date) AS avg_resolution_hours,
                    (SELECT ROUND(AVG(st.satisfaction_rating)::numeric, 2)::text
                       FROM support_tickets st
                      WHERE COALESCE(st.resolved_by, st.assigned_to) = pu.id AND st.satisfaction_rating IS NOT NULL
                        AND (st.resolved_at AT TIME ZONE 'Africa/Lagos')::date BETWEEN $1::date AND $2::date) AS avg_csat
               FROM platform_users pu
              WHERE pu.status = 'active'`,
            [fromDate, toDate],
          )
        ).rows.map((r) => [r.staff_id, r]),
      );

      const salesTeam = staffRows
        .filter((s) => !filters.department || s.department === filters.department)
        .filter(
          (s) =>
            s.department === 'sales' ||
            (salesAgg.get(s.id)?.total_customers ?? 0) > 0 ||
            BigInt(salesAgg.get(s.id)?.revenue_kobo ?? '0') > 0n,
        )
        .map((s) => {
          const a = salesAgg.get(s.id);
          const t = targets.get(s.id);
          const totalCust = a?.total_customers ?? 0;
          const paying = a?.paying_customers ?? 0;
          const rev = BigInt(a?.revenue_kobo ?? '0');
          const target = BigInt(t?.sales_target_kobo ?? '0');
          const earned = BigInt(a?.comm_earned_kobo ?? '0');
          const paid = BigInt(a?.comm_paid_kobo ?? '0');
          const outstanding = earned > paid ? earned - paid : 0n;
          const conversionRatePct =
            totalCust > 0 ? Math.round((paying / totalCust) * 1000) / 10 : 0;
          const targetAchievedPct =
            target > 0n ? Math.round((Number(rev) / Number(target)) * 1000) / 10 : 0;
          const minRev = BigInt(bonusPolicy.minRevenueKobo);
          const effectiveBps = s.commission_bps > 0 ? s.commission_bps : bonusPolicy.defaultRateBps;
          const projectedBonusKobo =
            bonusPolicy.enabled && rev >= minRev && effectiveBps > 0
              ? ((rev * BigInt(effectiveBps) + 5000n) / 10000n).toString()
              : '0';
          const performanceStatus = ratePerformance(target > 0n ? targetAchievedPct : null);

          return {
            staffId: s.id,
            name: s.name,
            email: s.email,
            salesCode: s.sales_code,
            commissionBps: s.commission_bps,
            totalCustomers: totalCust,
            freeTrialCustomers: a?.trial_customers ?? 0,
            payingCustomers: paying,
            conversionRatePct,
            totalRevenueKobo: rev.toString(),
            salesTargetKobo: target.toString(),
            targetAchievedPct,
            performanceStatus,
            projectedBonusKobo,
            commissionEarnedKobo: earned.toString(),
            commissionPaidKobo: paid.toString(),
            commissionOutstandingKobo: outstanding.toString(),
            crmLeadsTotal: a?.crm_leads_total ?? 0,
            crmLeadsConverted: a?.crm_leads_converted ?? 0,
            crmPendingFollowUps: a?.crm_pending_followups ?? 0,
          };
        })
        .sort((x, y) => Number(BigInt(y.totalRevenueKobo) - BigInt(x.totalRevenueKobo)))
        .map((row, idx) => ({ rank: idx + 1, ...row }));

      const implementationTeam = staffRows
        .filter((s) => s.department === 'implementation' || implAgg.has(s.id) || demosAgg.has(s.id))
        .map((s) => {
          const a = implAgg.get(s.id);
          const t = targets.get(s.id);
          const completed = a?.completed ?? 0;
          const demosCompleted = demosAgg.get(s.id) ?? 0;
          const onbTarget = t?.onboarding_target ?? 0;
          const demosTarget = t?.demos_target ?? 0;
          const totalWork = completed + demosCompleted;
          const totalTarget = onbTarget + demosTarget;
          const targetAchievedPct =
            totalTarget > 0 ? Math.round((totalWork / totalTarget) * 1000) / 10 : 0;
          const performanceStatus = ratePerformance(totalTarget > 0 ? targetAchievedPct : null);
          return {
            staffId: s.id,
            name: s.name,
            email: s.email,
            customersAssigned: a?.customers_assigned ?? 0,
            customersOnboarded: completed,
            pendingImplementations: a?.pending ?? 0,
            sessionsConducted: a?.sessions_conducted ?? 0,
            demosCompleted,
            demosTarget,
            avgCompletionDays: a?.avg_days ? Number(a.avg_days) : null,
            onboardingTarget: onbTarget,
            targetAchievedPct,
            performanceStatus,
          };
        });

      const customerServiceTeam = staffRows
        .filter(
          (s) =>
            s.department === 'customer_service' ||
            s.role === 'support' ||
            (csAgg.get(s.id)?.tickets_handled ?? 0) > 0,
        )
        .map((s) => {
          const a = csAgg.get(s.id);
          const t = targets.get(s.id);
          const assigned = a?.customers_assigned ?? 0;
          const retained = a?.retained_customers ?? 0;
          const resolved = a?.tickets_resolved ?? 0;
          const ticketsTarget = t?.tickets_target ?? 0;
          const slaHoursTarget = t?.sla_hours_target ? Number(t.sla_hours_target) : 24;
          const avgResponseHours = a?.avg_response_hours ? Number(a.avg_response_hours) : null;
          const targetAchievedPct =
            ticketsTarget > 0 ? Math.round((resolved / ticketsTarget) * 1000) / 10 : 0;
          const performanceStatus =
            ticketsTarget > 0
              ? ratePerformance(targetAchievedPct)
              : avgResponseHours !== null
                ? avgResponseHours <= slaHoursTarget
                  ? 'on_track'
                  : 'underperforming'
                : 'no_target';
          return {
            staffId: s.id,
            name: s.name,
            email: s.email,
            customersAssigned: assigned,
            ticketsHandled: a?.tickets_handled ?? 0,
            ticketsResolved: resolved,
            ticketsOutstanding: a?.tickets_outstanding ?? 0,
            avgResponseHours,
            avgResolutionHours: a?.avg_resolution_hours ? Number(a.avg_resolution_hours) : null,
            avgSatisfaction: a?.avg_csat ? Number(a.avg_csat) : null,
            retentionRatePct: assigned > 0 ? Math.round((retained / assigned) * 1000) / 10 : 0,
            ticketsTarget,
            slaHoursTarget,
            targetAchievedPct,
            performanceStatus,
          };
        });

      const totalSalesRevenue = salesTeam.reduce((s, r) => s + BigInt(r.totalRevenueKobo), 0n);
      const totalCommissionEarned = salesTeam.reduce(
        (s, r) => s + BigInt(r.commissionEarnedKobo),
        0n,
      );

      // 4. Financial Analysis live metrics (User Investments & Approved MSME Funding)
      const ytdStart = `${targetYear}-01-01`;
      const invTotals = (
        await tx.query<{
          period_kobo: string;
          period_count: number;
          ytd_kobo: string;
          ytd_count: number;
        }>(
          `SELECT COALESCE(SUM(amount_kobo) FILTER (WHERE (COALESCE(reviewed_at, created_at) AT TIME ZONE 'Africa/Lagos')::date BETWEEN $1::date AND $2::date), 0)::text AS period_kobo,
                  COUNT(*) FILTER (WHERE (COALESCE(reviewed_at, created_at) AT TIME ZONE 'Africa/Lagos')::date BETWEEN $1::date AND $2::date)::int AS period_count,
                  COALESCE(SUM(amount_kobo) FILTER (WHERE (COALESCE(reviewed_at, created_at) AT TIME ZONE 'Africa/Lagos')::date BETWEEN $3::date AND $2::date), 0)::text AS ytd_kobo,
                  COUNT(*) FILTER (WHERE (COALESCE(reviewed_at, created_at) AT TIME ZONE 'Africa/Lagos')::date BETWEEN $3::date AND $2::date)::int AS ytd_count
             FROM investment_applications
            WHERE status = 'approved'`,
          [fromDate, toDate, ytdStart],
        )
      ).rows[0];

      const fundTotals = (
        await tx.query<{
          period_kobo: string;
          period_count: number;
          ytd_kobo: string;
          ytd_count: number;
        }>(
          `WITH all_approved AS (
             SELECT requested_amount_kobo AS amount_kobo, (COALESCE(decided_at, created_at) AT TIME ZONE 'Africa/Lagos')::date AS dt
               FROM funding_applications
              WHERE status = 'approved'
             UNION ALL
             SELECT requested_amount_kobo AS amount_kobo, (COALESCE(reviewed_at, created_at) AT TIME ZONE 'Africa/Lagos')::date AS dt
               FROM financing_applications
              WHERE status IN ('approved', 'disbursed')
           )
           SELECT COALESCE(SUM(amount_kobo) FILTER (WHERE dt BETWEEN $1::date AND $2::date), 0)::text AS period_kobo,
                  COUNT(*) FILTER (WHERE dt BETWEEN $1::date AND $2::date)::int AS period_count,
                  COALESCE(SUM(amount_kobo) FILTER (WHERE dt BETWEEN $3::date AND $2::date), 0)::text AS ytd_kobo,
                  COUNT(*) FILTER (WHERE dt BETWEEN $3::date AND $2::date)::int AS ytd_count
             FROM all_approved`,
          [fromDate, toDate, ytdStart],
        )
      ).rows[0];

      const finStaffAgg = new Map(
        (
          await tx.query<{
            staff_id: string;
            inv_kobo: string;
            inv_count: number;
            fund_kobo: string;
            fund_count: number;
          }>(
            `SELECT pu.id AS staff_id,
                    COALESCE((SELECT SUM(ia.amount_kobo)
                                FROM investment_applications ia
                               WHERE ia.reviewed_by = pu.id AND ia.status = 'approved'
                                 AND (COALESCE(ia.reviewed_at, ia.created_at) AT TIME ZONE 'Africa/Lagos')::date BETWEEN $1::date AND $2::date), 0)::text AS inv_kobo,
                    (SELECT COUNT(*)::int
                       FROM investment_applications ia
                      WHERE ia.reviewed_by = pu.id AND ia.status = 'approved'
                        AND (COALESCE(ia.reviewed_at, ia.created_at) AT TIME ZONE 'Africa/Lagos')::date BETWEEN $1::date AND $2::date) AS inv_count,
                    (COALESCE((SELECT SUM(fa.requested_amount_kobo)
                                 FROM funding_applications fa
                                WHERE fa.reviewed_by = pu.id AND fa.status = 'approved'
                                  AND (COALESCE(fa.decided_at, fa.created_at) AT TIME ZONE 'Africa/Lagos')::date BETWEEN $1::date AND $2::date), 0)
                     + COALESCE((SELECT SUM(fi.requested_amount_kobo)
                                   FROM financing_applications fi
                                  WHERE fi.reviewed_by = pu.id AND fi.status IN ('approved', 'disbursed')
                                    AND (COALESCE(fi.reviewed_at, fi.created_at) AT TIME ZONE 'Africa/Lagos')::date BETWEEN $1::date AND $2::date), 0))::text AS fund_kobo,
                    ((SELECT COUNT(*)::int
                        FROM funding_applications fa
                       WHERE fa.reviewed_by = pu.id AND fa.status = 'approved'
                         AND (COALESCE(fa.decided_at, fa.created_at) AT TIME ZONE 'Africa/Lagos')::date BETWEEN $1::date AND $2::date)
                     + (SELECT COUNT(*)::int
                          FROM financing_applications fi
                         WHERE fi.reviewed_by = pu.id AND fi.status IN ('approved', 'disbursed')
                           AND (COALESCE(fi.reviewed_at, fi.created_at) AT TIME ZONE 'Africa/Lagos')::date BETWEEN $1::date AND $2::date))::int AS fund_count
               FROM platform_users pu
              WHERE pu.status = 'active'`,
            [fromDate, toDate],
          )
        ).rows.map((r) => [r.staff_id, r]),
      );

      // 5. Custom & Position KPIs (editable for any position, department, or staff member)
      const customKpiRows = (
        await tx.query<{
          id: string;
          staff_id: string | null;
          staff_name: string | null;
          department: StaffDepartment;
          position_label: string;
          kpi_name: string;
          metric_source: CustomKpiMetricSource;
          unit: CustomKpiUnit;
          period_type: BonusReviewPeriod;
          target_value: string;
          actual_value: string;
          notes: string | null;
          updated_at: string;
        }>(
          `SELECT k.id, k.staff_id, pu.name AS staff_name, k.department, k.position_label,
                  k.kpi_name, k.metric_source, k.unit, k.period_type,
                  k.target_value::text, k.actual_value::text, k.notes, k.updated_at::text
             FROM staff_custom_kpis k
             LEFT JOIN platform_users pu ON pu.id = k.staff_id
            WHERE k.is_active = true
              AND ($1::uuid IS NULL OR k.staff_id = $1 OR k.staff_id IS NULL)
              AND ($2::text IS NULL OR k.department = $2)
            ORDER BY k.department ASC, k.created_at ASC`,
          [filters.staffId || null, filters.department || null],
        )
      ).rows;

      const customKpis = customKpiRows.map((k) => {
        let resolvedActual = BigInt(k.actual_value || '0');
        const isAnnual = k.period_type === 'annual';
        if (k.metric_source === 'auto_investments') {
          resolvedActual = k.staff_id
            ? BigInt(finStaffAgg.get(k.staff_id)?.inv_kobo ?? '0')
            : BigInt(isAnnual ? (invTotals?.ytd_kobo ?? '0') : (invTotals?.period_kobo ?? '0'));
        } else if (k.metric_source === 'auto_approved_funding') {
          resolvedActual = k.staff_id
            ? BigInt(finStaffAgg.get(k.staff_id)?.fund_kobo ?? '0')
            : BigInt(isAnnual ? (fundTotals?.ytd_kobo ?? '0') : (fundTotals?.period_kobo ?? '0'));
        } else if (k.metric_source === 'auto_sales_revenue') {
          resolvedActual = k.staff_id
            ? BigInt(salesAgg.get(k.staff_id)?.revenue_kobo ?? '0')
            : totalSalesRevenue;
        } else if (k.metric_source === 'auto_implementations') {
          resolvedActual = BigInt(
            k.staff_id
              ? (implAgg.get(k.staff_id)?.completed ?? 0)
              : implementationTeam.reduce((s, r) => s + r.customersOnboarded, 0),
          );
        } else if (k.metric_source === 'auto_demos') {
          resolvedActual = BigInt(
            k.staff_id
              ? (demosAgg.get(k.staff_id) ?? 0)
              : implementationTeam.reduce((s, r) => s + r.demosCompleted, 0),
          );
        } else if (k.metric_source === 'auto_tickets_resolved') {
          resolvedActual = BigInt(
            k.staff_id
              ? (csAgg.get(k.staff_id)?.tickets_resolved ?? 0)
              : customerServiceTeam.reduce((s, r) => s + r.ticketsResolved, 0),
          );
        }

        const targetVal = BigInt(k.target_value || '0');
        const pct =
          targetVal > 0n ? Math.round((Number(resolvedActual) / Number(targetVal)) * 1000) / 10 : 0;
        const performanceStatus = ratePerformance(targetVal > 0n ? pct : null);

        return {
          id: k.id,
          staffId: k.staff_id,
          staffName: k.staff_name,
          department: k.department,
          positionLabel: k.position_label,
          kpiName: k.kpi_name,
          metricSource: k.metric_source,
          unit: k.unit,
          periodType: k.period_type,
          targetValue: targetVal.toString(),
          actualValue: resolvedActual.toString(),
          targetAchievedPct: pct,
          performanceStatus,
          notes: k.notes,
          updatedAt: k.updated_at,
        };
      });

      const defaultInvKpi = customKpis.find(
        (k) => k.metricSource === 'auto_investments' && !k.staffId,
      );
      const defaultFundKpi = customKpis.find(
        (k) => k.metricSource === 'auto_approved_funding' && !k.staffId,
      );
      const invTargetKobo = BigInt(defaultInvKpi?.targetValue ?? '150000000000');
      const fundTargetKobo = BigInt(defaultFundKpi?.targetValue ?? '500000000000');
      const ytdInvKobo = BigInt(invTotals?.ytd_kobo ?? '0');
      const ytdFundKobo = BigInt(fundTotals?.ytd_kobo ?? '0');
      const invAchievedPct =
        invTargetKobo > 0n
          ? Math.round((Number(ytdInvKobo) / Number(invTargetKobo)) * 1000) / 10
          : 0;
      const fundAchievedPct =
        fundTargetKobo > 0n
          ? Math.round((Number(ytdFundKobo) / Number(fundTargetKobo)) * 1000) / 10
          : 0;

      const financialAnalysisTeam = staffRows
        .filter(
          (s) =>
            s.department === 'finance' ||
            s.role === 'finance' ||
            (finStaffAgg.get(s.id)?.inv_count ?? 0) > 0 ||
            (finStaffAgg.get(s.id)?.fund_count ?? 0) > 0,
        )
        .map((s) => {
          const f = finStaffAgg.get(s.id);
          return {
            staffId: s.id,
            name: s.name,
            email: s.email,
            investmentsApprovedCount: f?.inv_count ?? 0,
            investmentsApprovedKobo: f?.inv_kobo ?? '0',
            fundingApprovedCount: f?.fund_count ?? 0,
            fundingApprovedKobo: f?.fund_kobo ?? '0',
          };
        });

      return {
        period: { from: fromDate, to: toDate, year: targetYear, month: targetMonth },
        bonusPolicy,
        staffList: allStaff,
        summary: {
          salesRevenueKobo: totalSalesRevenue.toString(),
          salesCustomersAcquired: salesTeam.reduce((s, r) => s + r.totalCustomers, 0),
          salesCommissionEarnedKobo: totalCommissionEarned.toString(),
          implementationsCompleted: implementationTeam.reduce(
            (s, r) => s + r.customersOnboarded,
            0,
          ),
          implementationsPending: implementationTeam.reduce(
            (s, r) => s + r.pendingImplementations,
            0,
          ),
          demosCompleted: implementationTeam.reduce((s, r) => s + r.demosCompleted, 0),
          ticketsResolved: customerServiceTeam.reduce((s, r) => s + r.ticketsResolved, 0),
          ticketsOutstanding: customerServiceTeam.reduce((s, r) => s + r.ticketsOutstanding, 0),
          ytdInvestmentsKobo: ytdInvKobo.toString(),
          ytdApprovedFundingKobo: ytdFundKobo.toString(),
        },
        financialAnalysis: {
          year: targetYear,
          periodInvestmentsKobo: invTotals?.period_kobo ?? '0',
          periodInvestmentsCount: invTotals?.period_count ?? 0,
          ytdInvestmentsKobo: ytdInvKobo.toString(),
          ytdInvestmentsCount: invTotals?.ytd_count ?? 0,
          investmentsTargetKobo: invTargetKobo.toString(),
          investmentsAchievedPct: invAchievedPct,
          investmentsStatus: ratePerformance(invTargetKobo > 0n ? invAchievedPct : null),
          periodApprovedFundingKobo: fundTotals?.period_kobo ?? '0',
          periodApprovedFundingCount: fundTotals?.period_count ?? 0,
          ytdApprovedFundingKobo: ytdFundKobo.toString(),
          ytdApprovedFundingCount: fundTotals?.ytd_count ?? 0,
          fundingTargetKobo: fundTargetKobo.toString(),
          fundingAchievedPct: fundAchievedPct,
          fundingStatus: ratePerformance(fundTargetKobo > 0n ? fundAchievedPct : null),
          team: financialAnalysisTeam,
        },
        customKpis,
        salesTeam,
        salesHistory,
        implementationTeam,
        customerServiceTeam,
      };
    });
  }

  async updateStaffConfig(
    staff: StaffProfile,
    targetStaffId: string,
    input: { department?: StaffDepartment; salesCode?: string | null; commissionBps?: number },
    ip?: string,
  ) {
    return this.db.tx(async (tx) => {
      try {
        const res = await tx.query<{ id: string; name: string }>(
          `UPDATE platform_users
              SET performance_department = COALESCE($2, performance_department),
                  sales_code = CASE WHEN $3::boolean THEN $4 ELSE sales_code END,
                  commission_bps = COALESCE($5, commission_bps)
            WHERE id = $1
            RETURNING id, name`,
          [
            targetStaffId,
            input.department ?? null,
            input.salesCode !== undefined,
            input.salesCode?.trim().toUpperCase() || null,
            input.commissionBps ?? null,
          ],
        );
        if (res.rows.length === 0)
          throw new DomainError('NOT_FOUND', 404, 'Staff member not found.');
        await this.audit.record(tx, staff, {
          action: 'staff.performance_config_updated',
          entityType: 'platform_user',
          entityId: targetStaffId,
          summary: `Updated performance profile for ${res.rows[0]!.name} (${JSON.stringify(input)})`,
          ip,
        });
        return { ok: true };
      } catch (e) {
        if ((e as { code?: string }).code === '23505') {
          throw new DomainError(
            'CONFLICT',
            409,
            'That sales code is already assigned to another staff member.',
          );
        }
        throw e;
      }
    });
  }

  async upsertKpiTarget(
    staff: StaffProfile,
    input: {
      staffId: string;
      periodYear: number;
      periodMonth: number;
      department: StaffDepartment;
      salesTargetKobo?: string;
      customersTarget?: number;
      onboardingTarget?: number;
      demosTarget?: number;
      ticketsTarget?: number;
      slaHoursTarget?: number;
      notes?: string;
    },
    ip?: string,
  ) {
    return this.db.tx(async (tx) => {
      const id = randomUUID();
      await tx.query(
        `INSERT INTO staff_kpi_targets (
           id, staff_id, period_year, period_month, department,
           sales_target_kobo, customers_target, onboarding_target, demos_target, tickets_target, sla_hours_target,
           notes, updated_by
         ) VALUES ($1,$2,$3,$4,$5,$6::bigint,$7,$8,$9,$10,$11,$12,$13)
         ON CONFLICT (staff_id, period_year, period_month) DO UPDATE SET
           department = EXCLUDED.department,
           sales_target_kobo = EXCLUDED.sales_target_kobo,
           customers_target = EXCLUDED.customers_target,
           onboarding_target = EXCLUDED.onboarding_target,
           demos_target = EXCLUDED.demos_target,
           tickets_target = EXCLUDED.tickets_target,
           sla_hours_target = EXCLUDED.sla_hours_target,
           notes = EXCLUDED.notes,
           updated_by = EXCLUDED.updated_by,
           updated_at = now()`,
        [
          id,
          input.staffId,
          input.periodYear,
          input.periodMonth,
          input.department,
          input.salesTargetKobo ?? '0',
          input.customersTarget ?? 0,
          input.onboardingTarget ?? 0,
          input.demosTarget ?? 0,
          input.ticketsTarget ?? 0,
          input.slaHoursTarget ?? 24,
          input.notes?.trim() || null,
          staff.id,
        ],
      );
      await this.audit.record(tx, staff, {
        action: 'staff.kpi_target_saved',
        entityType: 'staff_kpi_target',
        entityId: input.staffId,
        summary: `Saved ${input.periodYear}-${String(input.periodMonth).padStart(2, '0')} KPI target for staff ${input.staffId}`,
        ip,
      });

      // A target for this month or a later one also puts the person in that team: setting someone a Customer
      // Service target and still listing them under Operations was the trap. A past month's target moves nobody.
      const thisMonth = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos' })
        .format(new Date())
        .slice(0, 7);
      const period = `${input.periodYear}-${String(input.periodMonth).padStart(2, '0')}`;
      let movedFrom: string | null = null;
      if (period >= thisMonth) {
        const moved = await tx.query<{ was: string }>(
          `UPDATE platform_users p SET performance_department = $2
             FROM (SELECT id, performance_department AS was FROM platform_users WHERE id = $1 FOR UPDATE) o
            WHERE p.id = o.id AND o.was IS DISTINCT FROM $2
            RETURNING o.was`,
          [input.staffId, input.department],
        );
        movedFrom = moved.rows[0]?.was ?? null;
        if (movedFrom)
          await this.audit.record(tx, staff, {
            action: 'staff.config_updated',
            entityType: 'platform_user',
            entityId: input.staffId,
            summary: `Moved staff ${input.staffId} from ${movedFrom} to ${input.department} with their ${period} KPI target`,
            ip,
          });
      }
      return { ok: true, movedFrom, department: input.department };
    });
  }

  async upsertImplementation(
    staff: StaffProfile,
    input: {
      tenantId: string;
      staffId: string;
      status: 'pending' | 'in_progress' | 'completed' | 'on_hold';
      sessionsConducted: number;
      notes?: string;
    },
    ip?: string,
  ) {
    return this.db.tx(async (tx) => {
      const id = randomUUID();
      await tx.query(
        `INSERT INTO staff_implementations (
           id, tenant_id, staff_id, status, sessions_conducted, started_at, completed_at, notes
         ) VALUES (
           $1, $2, $3, $4, $5,
           CASE WHEN $4 IN ('in_progress', 'completed') THEN now() ELSE NULL END,
           CASE WHEN $4 = 'completed' THEN now() ELSE NULL END,
           $6
         )
         ON CONFLICT (tenant_id, staff_id) DO UPDATE SET
           status = EXCLUDED.status,
           sessions_conducted = EXCLUDED.sessions_conducted,
           started_at = COALESCE(staff_implementations.started_at, CASE WHEN EXCLUDED.status IN ('in_progress','completed') THEN now() ELSE NULL END),
           completed_at = CASE WHEN EXCLUDED.status = 'completed' THEN COALESCE(staff_implementations.completed_at, now()) ELSE NULL END,
           notes = COALESCE(EXCLUDED.notes, staff_implementations.notes),
           updated_at = now()`,
        [
          id,
          input.tenantId,
          input.staffId,
          input.status,
          input.sessionsConducted,
          input.notes?.trim() || null,
        ],
      );
      await this.audit.record(tx, staff, {
        action: 'staff.implementation_updated',
        entityType: 'staff_implementation',
        entityId: input.tenantId,
        summary: `Updated implementation status for tenant ${input.tenantId} (${input.status}, ${input.sessionsConducted} sessions)`,
        ip,
      });
      return { ok: true };
    });
  }

  async updateBonusPolicy(
    staff: StaffProfile,
    input: {
      enabled: boolean;
      defaultRateBps: number;
      reviewPeriod: BonusReviewPeriod;
      minRevenueKobo: string;
      autoAccrueOnPayment: boolean;
      notes?: string | null;
    },
    ip?: string,
  ): Promise<SalesBonusPolicy> {
    return this.db.tx(async (tx) => {
      await tx.query(
        `INSERT INTO staff_sales_bonus_policy (
           id, enabled, default_rate_bps, review_period, min_revenue_kobo,
           auto_accrue_on_payment, notes, updated_by, updated_at
         ) VALUES (1, $1, $2, $3, $4::bigint, $5, $6, $7, now())
         ON CONFLICT (id) DO UPDATE SET
           enabled = EXCLUDED.enabled,
           default_rate_bps = EXCLUDED.default_rate_bps,
           review_period = EXCLUDED.review_period,
           min_revenue_kobo = EXCLUDED.min_revenue_kobo,
           auto_accrue_on_payment = EXCLUDED.auto_accrue_on_payment,
           notes = EXCLUDED.notes,
           updated_by = EXCLUDED.updated_by,
           updated_at = now()`,
        [
          input.enabled,
          input.defaultRateBps,
          input.reviewPeriod,
          input.minRevenueKobo,
          input.autoAccrueOnPayment,
          input.notes?.trim() || null,
          staff.id,
        ],
      );
      await this.audit.record(tx, staff, {
        action: 'staff.bonus_policy_updated',
        entityType: 'staff_sales_bonus_policy',
        entityId: '1',
        summary: `Updated sales bonus policy (${input.enabled ? 'enabled' : 'disabled'}, ${(input.defaultRateBps / 100).toFixed(2)}%, ${input.reviewPeriod})`,
        ip,
      });
      return {
        enabled: input.enabled,
        defaultRateBps: input.defaultRateBps,
        reviewPeriod: input.reviewPeriod,
        minRevenueKobo: input.minRevenueKobo,
        autoAccrueOnPayment: input.autoAccrueOnPayment,
        notes: input.notes?.trim() || null,
      };
    });
  }

  /**
   * Dedicated workspace view for an individual staff member to view and log their own
   * implementations, see their completed demos, and copy their own sales referral code.
   */
  async listMyImplementations(staff: StaffProfile) {
    return this.db.tx(async (tx) => {
      const me = (
        await tx.query<{
          department: StaffDepartment;
          sales_code: string | null;
          commission_bps: number;
        }>(
          `SELECT ${DEPT_SQL} AS department, sales_code, commission_bps
             FROM platform_users
            WHERE id = $1`,
          [staff.id],
        )
      ).rows[0];

      const implementations = (
        await tx.query<{
          id: string;
          tenant_id: string;
          company_name: string;
          status: 'pending' | 'in_progress' | 'completed' | 'on_hold';
          sessions_conducted: number;
          assigned_at: string;
          started_at: string | null;
          completed_at: string | null;
          notes: string | null;
          updated_at: string;
        }>(
          `SELECT si.id, si.tenant_id, t.name AS company_name, si.status,
                  si.sessions_conducted, si.assigned_at::text, si.started_at::text,
                  si.completed_at::text, si.notes, si.updated_at::text
             FROM staff_implementations si
             JOIN tenants t ON t.id = si.tenant_id
            WHERE si.staff_id = $1
            ORDER BY CASE WHEN si.status IN ('in_progress', 'pending') THEN 0 ELSE 1 END,
                     si.updated_at DESC
            LIMIT 100`,
          [staff.id],
        )
      ).rows;

      const demosCompleted = Number(
        (
          await tx.query<{ n: number }>(
            `SELECT COUNT(*)::int AS n FROM enquiries WHERE kind = 'demo' AND demo_completed_by = $1`,
            [staff.id],
          )
        ).rows[0]?.n ?? 0,
      );
      const teamDemosCompleted = Number(
        (
          await tx.query<{ n: number }>(
            `SELECT COUNT(*)::int AS n FROM enquiries WHERE kind = 'demo' AND demo_completed_at IS NOT NULL`,
          )
        ).rows[0]?.n ?? 0,
      );

      const referredRows = (
        await tx.query<{
          id: string;
          name: string;
          owner_email: string | null;
          owner_phone: string | null;
          created_at: Date;
          plan_name: string | null;
          sub_status: string | null;
          total_paid_kobo: string;
          payment_count: number;
        }>(
          `SELECT t.id,
                  t.name,
                  o.email AS owner_email,
                  o.phone AS owner_phone,
                  t.created_at,
                  p.name AS plan_name,
                  s.status AS sub_status,
                  COALESCE(pay.total_paid, 0)::text AS total_paid_kobo,
                  COALESCE(pay.payment_count, 0)::int AS payment_count
             FROM tenants t
             LEFT JOIN subscriptions s ON s.tenant_id = t.id
             LEFT JOIN plan_versions pv ON pv.id = s.plan_version_id
             LEFT JOIN plans p ON p.id = pv.plan_id
             LEFT JOIN LATERAL (
               SELECT u.email, u.phone
                 FROM tenant_users tu
                 JOIN users u ON u.id = tu.user_id
                 JOIN roles ro ON ro.id = tu.role_id
                WHERE tu.tenant_id = t.id AND ro.key = 'owner'
                ORDER BY tu.created_at ASC
                LIMIT 1
             ) o ON true
             LEFT JOIN LATERAL (
               SELECT SUM(st.amount_paid - ${refundedOn('st.payment_id')}) AS total_paid,
                      COUNT(*)::int AS payment_count
                 FROM settlements st
                WHERE st.tenant_id = t.id AND st.amount_paid > 0
             ) pay ON true
            WHERE t.sales_staff_id = $1
               OR ($2::text IS NOT NULL AND UPPER(COALESCE(t.referral_code, '')) = UPPER($2))
            ORDER BY t.created_at DESC
            LIMIT 100`,
          [staff.id, me?.sales_code ?? null],
        )
      ).rows;

      return {
        profile: {
          department: me?.department ?? 'operations',
          salesCode: me?.sales_code ?? null,
          commissionBps: me?.commission_bps ?? 0,
        },
        demosCompleted,
        teamDemosCompleted,
        implementations,
        referredCustomers: referredRows.map((r) => ({
          id: r.id,
          name: r.name,
          ownerEmail: r.owner_email,
          ownerPhone: r.owner_phone,
          createdAt: r.created_at.toISOString(),
          planName: r.plan_name,
          subscriptionStatus: r.sub_status ?? 'none',
          totalPaidKobo: r.total_paid_kobo,
          paymentCount: r.payment_count,
          isPaying: BigInt(r.total_paid_kobo) > 0n,
        })),
      };
    });
  }

  async listSalesCustomers(staffId: string, opts: { from?: string; to?: string } = {}) {
    return this.db.tx(async (tx) => {
      const sp = (
        await tx.query<{
          id: string;
          name: string;
          email: string;
          sales_code: string | null;
          commission_bps: number;
        }>(
          `SELECT id, name, email, sales_code, COALESCE(commission_bps, 0)::int AS commission_bps
             FROM platform_users
            WHERE id = $1`,
          [staffId],
        )
      ).rows[0];
      if (!sp) throw new DomainError('NOT_FOUND', 404, 'Staff member not found');

      const params: unknown[] = [sp.id, sp.sales_code];
      let dateClause = '';
      if (opts.from && opts.to) {
        params.push(opts.from, opts.to);
        dateClause = `AND (t.created_at AT TIME ZONE 'Africa/Lagos')::date BETWEEN $3::date AND $4::date`;
      }

      const rows = (
        await tx.query<{
          id: string;
          name: string;
          owner_email: string | null;
          owner_phone: string | null;
          created_at: Date;
          referral_code: string | null;
          plan_name: string | null;
          plan_tier: string | null;
          sub_status: string | null;
          total_paid_kobo: string;
          payment_count: number;
          last_payment_at: Date | null;
        }>(
          `SELECT t.id,
                  t.name,
                  o.email AS owner_email,
                  o.phone AS owner_phone,
                  t.created_at,
                  t.referral_code,
                  p.name AS plan_name,
                  p.tier AS plan_tier,
                  s.status AS sub_status,
                  COALESCE(pay.total_paid, 0)::text AS total_paid_kobo,
                  COALESCE(pay.payment_count, 0)::int AS payment_count,
                  pay.last_payment_at
             FROM tenants t
             LEFT JOIN subscriptions s ON s.tenant_id = t.id
             LEFT JOIN plan_versions pv ON pv.id = s.plan_version_id
             LEFT JOIN plans p ON p.id = pv.plan_id
             LEFT JOIN LATERAL (
               SELECT u.email, u.phone
                 FROM tenant_users tu
                 JOIN users u ON u.id = tu.user_id
                 JOIN roles ro ON ro.id = tu.role_id
                WHERE tu.tenant_id = t.id AND ro.key = 'owner'
                ORDER BY tu.created_at ASC
                LIMIT 1
             ) o ON true
             LEFT JOIN LATERAL (
               SELECT SUM(st.amount_paid - ${refundedOn('st.payment_id')}) AS total_paid,
                      COUNT(*)::int AS payment_count,
                      MAX(st.created_at) AS last_payment_at
                 FROM settlements st
                WHERE st.tenant_id = t.id AND st.amount_paid > 0
             ) pay ON true
            WHERE (t.sales_staff_id = $1
                   OR ($2::text IS NOT NULL AND UPPER(COALESCE(t.referral_code, '')) = UPPER($2)))
              ${dateClause}
            ORDER BY t.created_at DESC
            LIMIT 200`,
          params,
        )
      ).rows;

      return {
        staff: {
          id: sp.id,
          name: sp.name,
          email: sp.email,
          salesCode: sp.sales_code,
          commissionBps: sp.commission_bps,
        },
        customers: rows.map((r) => ({
          id: r.id,
          name: r.name,
          ownerEmail: r.owner_email,
          ownerPhone: r.owner_phone,
          createdAt: r.created_at.toISOString(),
          referralCode: r.referral_code,
          planName: r.plan_name,
          planTier: r.plan_tier,
          subscriptionStatus: r.sub_status ?? 'none',
          totalPaidKobo: r.total_paid_kobo,
          paymentCount: r.payment_count,
          lastPaymentAt: r.last_payment_at ? r.last_payment_at.toISOString() : null,
          isPaying: BigInt(r.total_paid_kobo) > 0n,
        })),
      };
    });
  }

  async createCustomKpi(
    staff: StaffProfile,
    input: {
      staffId?: string | null;
      department: StaffDepartment;
      positionLabel: string;
      kpiName: string;
      metricSource: CustomKpiMetricSource;
      unit: CustomKpiUnit;
      periodType: BonusReviewPeriod;
      targetValue: string;
      actualValue?: string;
      notes?: string | null;
    },
    ip?: string,
  ) {
    return this.db.tx(async (tx) => {
      const id = randomUUID();
      await tx.query(
        `INSERT INTO staff_custom_kpis (
           id, staff_id, department, position_label, kpi_name, metric_source,
           unit, period_type, target_value, actual_value, notes, updated_by
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::bigint,$10::bigint,$11,$12)`,
        [
          id,
          input.staffId || null,
          input.department,
          input.positionLabel.trim(),
          input.kpiName.trim(),
          input.metricSource,
          input.unit,
          input.periodType,
          input.targetValue,
          input.actualValue ?? '0',
          input.notes?.trim() || null,
          staff.id,
        ],
      );
      await this.audit.record(tx, staff, {
        action: 'staff.custom_kpi_created',
        entityType: 'staff_custom_kpi',
        entityId: id,
        summary: `Created KPI "${input.kpiName.trim()}" for ${input.positionLabel.trim()}`,
        ip,
      });
      return { id };
    });
  }

  async updateCustomKpi(
    staff: StaffProfile,
    kpiId: string,
    input: {
      staffId?: string | null;
      department?: StaffDepartment;
      positionLabel?: string;
      kpiName?: string;
      metricSource?: CustomKpiMetricSource;
      unit?: CustomKpiUnit;
      periodType?: BonusReviewPeriod;
      targetValue?: string;
      actualValue?: string;
      notes?: string | null;
    },
    ip?: string,
  ) {
    return this.db.tx(async (tx) => {
      const res = await tx.query<{ id: string; kpi_name: string }>(
        `UPDATE staff_custom_kpis
            SET staff_id = CASE WHEN $2::boolean THEN $3::uuid ELSE staff_id END,
                department = COALESCE($4, department),
                position_label = COALESCE($5, position_label),
                kpi_name = COALESCE($6, kpi_name),
                metric_source = COALESCE($7, metric_source),
                unit = COALESCE($8, unit),
                period_type = COALESCE($9, period_type),
                target_value = COALESCE($10::bigint, target_value),
                actual_value = COALESCE($11::bigint, actual_value),
                notes = CASE WHEN $12::boolean THEN $13 ELSE notes END,
                updated_by = $14,
                updated_at = now()
          WHERE id = $1 AND is_active = true
          RETURNING id, kpi_name`,
        [
          kpiId,
          input.staffId !== undefined,
          input.staffId || null,
          input.department ?? null,
          input.positionLabel?.trim() || null,
          input.kpiName?.trim() || null,
          input.metricSource ?? null,
          input.unit ?? null,
          input.periodType ?? null,
          input.targetValue ?? null,
          input.actualValue ?? null,
          input.notes !== undefined,
          input.notes?.trim() || null,
          staff.id,
        ],
      );
      if (res.rows.length === 0) throw new DomainError('NOT_FOUND', 404, 'Custom KPI not found.');
      await this.audit.record(tx, staff, {
        action: 'staff.custom_kpi_updated',
        entityType: 'staff_custom_kpi',
        entityId: kpiId,
        summary: `Updated KPI "${res.rows[0]!.kpi_name}"`,
        ip,
      });
      return { ok: true };
    });
  }

  async deleteCustomKpi(staff: StaffProfile, kpiId: string, ip?: string) {
    return this.db.tx(async (tx) => {
      const res = await tx.query<{ id: string; kpi_name: string }>(
        `UPDATE staff_custom_kpis SET is_active = false, updated_by = $2, updated_at = now()
          WHERE id = $1 AND is_active = true
          RETURNING id, kpi_name`,
        [kpiId, staff.id],
      );
      if (res.rows.length === 0) throw new DomainError('NOT_FOUND', 404, 'Custom KPI not found.');
      await this.audit.record(tx, staff, {
        action: 'staff.custom_kpi_deleted',
        entityType: 'staff_custom_kpi',
        entityId: kpiId,
        summary: `Removed KPI "${res.rows[0]!.kpi_name}"`,
        ip,
      });
      return { ok: true };
    });
  }

  async markCommissionPaid(
    staff: StaffProfile,
    commissionId: string,
    paidReference: string,
    ip?: string,
  ) {
    return this.db.tx(async (tx) => {
      const res = await tx.query<{ id: string }>(
        `UPDATE staff_sales_commissions
            SET status = 'paid', paid_at = now(), paid_reference = $2
          WHERE id = $1 AND status = 'earned'
          RETURNING id`,
        [commissionId, paidReference.trim()],
      );
      if (res.rows.length === 0) {
        throw new DomainError('NOT_FOUND', 404, 'Earned sales commission not found.');
      }
      await this.audit.record(tx, staff, {
        action: 'staff.commission_paid',
        entityType: 'staff_sales_commission',
        entityId: commissionId,
        summary: `Marked staff sales commission ${commissionId} paid (ref ${paidReference.trim()})`,
        ip,
      });
      return { ok: true };
    });
  }

  /**
   * Automatically accrues salesperson commission when a referred/attributed customer pays a subscription.
   */
  async accrueFromPayment(ev: {
    tenantId: string;
    paymentId: string;
    grossAmountKobo: bigint;
    referralCode: string | null;
  }) {
    if (!this.db.enabled || ev.grossAmountKobo <= 0n) return;
    await this.db.tx(async (tx) => {
      const t = (
        await tx.query<{ sales_staff_id: string | null; referral_code: string | null }>(
          `SELECT sales_staff_id, referral_code FROM tenants WHERE id = $1`,
          [ev.tenantId],
        )
      ).rows[0];
      let staffId = t?.sales_staff_id ?? null;
      const code = ev.referralCode ?? t?.referral_code ?? null;

      if (!staffId && code) {
        const match = (
          await tx.query<{ id: string }>(
            `SELECT id FROM platform_users WHERE status = 'active' AND UPPER(sales_code) = UPPER($1) LIMIT 1`,
            [code.trim()],
          )
        ).rows[0];
        if (match) {
          staffId = match.id;
          await tx.query(`UPDATE tenants SET sales_staff_id = $2 WHERE id = $1`, [
            ev.tenantId,
            staffId,
          ]);
        }
      }
      if (!staffId) return;

      const policy = (
        await tx.query<{
          enabled: boolean;
          default_rate_bps: number;
          auto_accrue_on_payment: boolean;
        }>(
          `SELECT enabled, default_rate_bps, auto_accrue_on_payment FROM staff_sales_bonus_policy WHERE id = 1`,
        )
      ).rows[0];
      if (policy && (!policy.enabled || !policy.auto_accrue_on_payment)) return;

      const sp = (
        await tx.query<{ commission_bps: number }>(
          `SELECT commission_bps FROM platform_users WHERE id = $1 AND status = 'active'`,
          [staffId],
        )
      ).rows[0];
      const effectiveBps = sp?.commission_bps || policy?.default_rate_bps || 0;
      if (!sp || effectiveBps <= 0) return;

      const amount = (ev.grossAmountKobo * BigInt(effectiveBps) + 5000n) / 10000n;
      if (amount <= 0n) return;

      await tx.query(
        `INSERT INTO staff_sales_commissions (
           id, staff_id, tenant_id, payment_id, gross_amount_kobo, commission_bps, commission_amount_kobo, status, notes
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,'earned','Auto-accrued from verified subscription payment')
         ON CONFLICT (staff_id, payment_id) WHERE payment_id IS NOT NULL DO NOTHING`,
        [
          randomUUID(),
          staffId,
          ev.tenantId,
          ev.paymentId,
          ev.grossAmountKobo.toString(),
          effectiveBps,
          amount.toString(),
        ],
      );
    });
  }

  /** A payment refunded in full earns no sales commission. One already paid out is left for staff to recover. */
  async reverseRefunded(paymentId: string) {
    if (!this.db.enabled) return;
    await this.db.tx((tx) =>
      tx.query(
        `UPDATE staff_sales_commissions SET status = 'reversed' WHERE payment_id = $1 AND status = 'earned'`,
        [paymentId],
      ),
    );
  }

  async exportExcel(filters: PerformanceFilters): Promise<Buffer> {
    const data = await this.getAnalytics(filters);
    const wb = new ExcelJS.Workbook();
    wb.creator = 'Barakah Suite Admin Console';

    const s1 = wb.addWorksheet('Sales Team');
    s1.addRow([
      'Rank',
      'Staff Name',
      'Sales Code',
      'Total Customers',
      'Free Trial',
      'Paying',
      'Conversion %',
      'Revenue (NGN)',
      'Target (NGN)',
      'Target Achieved %',
      'Commission Earned (NGN)',
      'Commission Paid (NGN)',
      'Commission Outstanding (NGN)',
    ]);
    for (const r of data.salesTeam) {
      s1.addRow([
        r.rank,
        r.name,
        r.salesCode ?? '',
        r.totalCustomers,
        r.freeTrialCustomers,
        r.payingCustomers,
        r.conversionRatePct,
        Number(BigInt(r.totalRevenueKobo)) / 100,
        Number(BigInt(r.salesTargetKobo)) / 100,
        r.targetAchievedPct,
        Number(BigInt(r.commissionEarnedKobo)) / 100,
        Number(BigInt(r.commissionPaidKobo)) / 100,
        Number(BigInt(r.commissionOutstandingKobo)) / 100,
      ]);
    }

    const s2 = wb.addWorksheet('Implementation Team');
    s2.addRow([
      'Staff Name',
      'Customers Assigned',
      'Onboarded (Completed)',
      'Pending',
      'Sessions Conducted',
      'Avg Completion (Days)',
      'Target',
      'Target Achieved %',
    ]);
    for (const r of data.implementationTeam) {
      s2.addRow([
        r.name,
        r.customersAssigned,
        r.customersOnboarded,
        r.pendingImplementations,
        r.sessionsConducted,
        r.avgCompletionDays ?? '',
        r.onboardingTarget,
        r.targetAchievedPct,
      ]);
    }

    const s3 = wb.addWorksheet('Customer Service Team');
    s3.addRow([
      'Staff Name',
      'Customers Assigned',
      'Tickets Handled',
      'Resolved',
      'Outstanding',
      'Avg Response (Hrs)',
      'Avg Resolution (Hrs)',
      'CSAT (/5)',
      'Retention %',
    ]);
    for (const r of data.customerServiceTeam) {
      s3.addRow([
        r.name,
        r.customersAssigned,
        r.ticketsHandled,
        r.ticketsResolved,
        r.ticketsOutstanding,
        r.avgResponseHours ?? '',
        r.avgResolutionHours ?? '',
        r.avgSatisfaction ?? '',
        r.retentionRatePct,
      ]);
    }

    const buf = await wb.xlsx.writeBuffer();
    return Buffer.from(buf);
  }

  async exportPdf(filters: PerformanceFilters): Promise<Buffer> {
    const data = await this.getAnalytics(filters);
    return new Promise<Buffer>((resolve, reject) => {
      const doc = new PDFDocument({ margin: 40, size: 'A4' });
      const chunks: Buffer[] = [];
      doc.on('data', (c: Buffer) => chunks.push(c));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      doc.fontSize(16).text('Barakah Suite — Staff Performance Analytics', { underline: true });
      doc.fontSize(10).text(`Period: ${data.period.from} to ${data.period.to}`).moveDown(0.8);

      doc.fontSize(12).text('1. Sales Team Leaderboard');
      if (data.salesTeam.length === 0) {
        doc.fontSize(9).text('No sales records in this period.');
      } else {
        for (const r of data.salesTeam) {
          doc
            .fontSize(9)
            .text(
              `#${r.rank} ${r.name} | Customers: ${r.totalCustomers} (${r.payingCustomers} paying, ${r.conversionRatePct}%) | Revenue: ${formatNairaPlain(r.totalRevenueKobo)} | Target: ${r.targetAchievedPct}% | Comm Earned: ${formatNairaPlain(r.commissionEarnedKobo)} (Outstanding: ${formatNairaPlain(r.commissionOutstandingKobo)})`,
            );
        }
      }
      doc.moveDown(0.8);

      doc.fontSize(12).text('2. Implementation Team');
      if (data.implementationTeam.length === 0) {
        doc.fontSize(9).text('No implementation records in this period.');
      } else {
        for (const r of data.implementationTeam) {
          doc
            .fontSize(9)
            .text(
              `${r.name} | Assigned: ${r.customersAssigned} | Onboarded: ${r.customersOnboarded} | Pending: ${r.pendingImplementations} | Sessions: ${r.sessionsConducted} | Avg Days: ${r.avgCompletionDays ?? 'N/A'}`,
            );
        }
      }
      doc.moveDown(0.8);

      doc.fontSize(12).text('3. Customer Service Team');
      if (data.customerServiceTeam.length === 0) {
        doc.fontSize(9).text('No customer service records in this period.');
      } else {
        for (const r of data.customerServiceTeam) {
          doc
            .fontSize(9)
            .text(
              `${r.name} | Assigned: ${r.customersAssigned} | Tickets: ${r.ticketsHandled} (${r.ticketsResolved} resolved, ${r.ticketsOutstanding} open) | Resp: ${r.avgResponseHours ?? 'N/A'}h | Res: ${r.avgResolutionHours ?? 'N/A'}h | CSAT: ${r.avgSatisfaction ?? 'N/A'}/5 | Retention: ${r.retentionRatePct}%`,
            );
        }
      }

      doc.end();
    });
  }
}
