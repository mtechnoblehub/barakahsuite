import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { DomainError } from '../../common/domain-error.js';
import { PlatformAuditService } from './platform-audit.service.js';
import type { StaffProfile } from './platform-auth.service.js';
import { PlatformDbService } from './platform-db.service.js';
import { staffCan } from './staff-permissions.js';

export type SalesLeadStage =
  | 'new_lead'
  | 'contacted'
  | 'demo_scheduled'
  | 'negotiation'
  | 'converted'
  | 'lost';

export type SalesLeadSource =
  | 'inbound'
  | 'outbound'
  | 'referral'
  | 'demo_request'
  | 'event'
  | 'blog'
  | 'other';

export type SalesActivityType =
  | 'call'
  | 'email'
  | 'whatsapp'
  | 'meeting'
  | 'demo'
  | 'follow_up'
  | 'note'
  | 'stage_change'
  | 'reassigned';

export interface SalesLeadFilters {
  staffId?: string;
  stage?: SalesLeadStage;
  category?: string;
  from?: string;
  to?: string;
  search?: string;
  pendingFollowUp?: boolean;
}

const isSuperAdmin = (staff: StaffProfile) =>
  staffCan(staff.role, 'settings:manage', staff.permissions);

@Injectable()
export class PlatformSalesCrmService {
  constructor(
    @Inject(PlatformDbService) private readonly db: PlatformDbService,
    @Inject(PlatformAuditService) private readonly audit: PlatformAuditService,
  ) {}

  async listLeads(staff: StaffProfile, filters: SalesLeadFilters) {
    const superAdmin = isSuperAdmin(staff);
    const scopedStaffId = filters.staffId || null;
    const like = filters.search?.trim()
      ? `%${filters.search.trim().replace(/[\\%_]/g, (c) => '\\' + c)}%`
      : null;

    return this.db.tx(async (tx) => {
      const rows = (
        await tx.query<{
          id: string;
          business_name: string;
          contact_name: string;
          contact_email: string | null;
          contact_phone: string | null;
          contact_consent: boolean;
          business_category: string;
          location: string | null;
          pain_point: string | null;
          current_tool: string | null;
          relevant_workflow: string | null;
          budget_fit: string | null;
          timing: string | null;
          next_action: string | null;
          source: SalesLeadSource;
          stage: SalesLeadStage;
          estimated_value_kobo: string;
          assigned_staff_id: string;
          assigned_staff_name: string;
          created_by: string;
          next_follow_up_at: Date | null;
          reminder_note: string | null;
          lost_reason: string | null;
          converted_tenant_id: string | null;
          converted_company_name: string | null;
          converted_at: Date | null;
          notes: string | null;
          last_contacted_at: Date | null;
          activity_count: number;
          created_at: Date;
          updated_at: Date;
        }>(
          `SELECT l.id, l.business_name, l.contact_name, l.contact_email, l.contact_phone,
                  l.contact_consent, l.business_category, l.location,
                  l.pain_point, l.current_tool, l.relevant_workflow, l.budget_fit, l.timing, l.next_action,
                  l.source, l.stage,
                  l.estimated_value_kobo::text, l.assigned_staff_id,
                  pu.name AS assigned_staff_name, l.created_by,
                  l.next_follow_up_at, l.reminder_note, l.lost_reason,
                  l.converted_tenant_id, t.name AS converted_company_name,
                  l.converted_at, l.notes, l.last_contacted_at,
                  (SELECT COUNT(*)::int FROM admin_sales_lead_activities a WHERE a.lead_id = l.id) AS activity_count,
                  l.created_at, l.updated_at
             FROM admin_sales_leads l
             JOIN platform_users pu ON pu.id = l.assigned_staff_id
             LEFT JOIN tenants t ON t.id = l.converted_tenant_id
            WHERE ($1::uuid IS NULL OR l.assigned_staff_id = $1)
              AND ($2::text IS NULL OR l.stage = $2)
              AND ($3::text IS NULL OR l.business_category = $3)
              AND ($4::date IS NULL OR l.created_at::date >= $4::date)
              AND ($5::date IS NULL OR l.created_at::date <= $5::date)
              AND ($6::text IS NULL OR l.business_name ILIKE $6 OR l.contact_name ILIKE $6 OR COALESCE(l.contact_email,'') ILIKE $6 OR COALESCE(l.contact_phone,'') ILIKE $6)
              AND ($7::boolean = false OR (l.next_follow_up_at IS NOT NULL AND l.stage NOT IN ('converted', 'lost')))
            ORDER BY
              CASE WHEN l.next_follow_up_at IS NOT NULL AND l.next_follow_up_at <= now() AND l.stage NOT IN ('converted', 'lost') THEN 0 ELSE 1 END,
              l.updated_at DESC
            LIMIT 250`,
          [
            scopedStaffId,
            filters.stage || null,
            filters.category || null,
            filters.from || null,
            filters.to || null,
            like,
            Boolean(filters.pendingFollowUp),
          ],
        )
      ).rows;

      const staffList = (
        await tx.query<{ id: string; name: string; email: string; department: string }>(
          `SELECT id, name, email, performance_department AS department
             FROM platform_users
            WHERE status = 'active'
            ORDER BY name ASC`,
        )
      ).rows;

      const nowMs = Date.now();
      const leads = rows.map((r) => ({
        id: r.id,
        businessName: r.business_name,
        contactName: r.contact_name,
        contactEmail: r.contact_email,
        contactPhone: r.contact_phone,
        contactConsent: r.contact_consent,
        businessCategory: r.business_category,
        location: r.location,
        painPoint: r.pain_point,
        currentTool: r.current_tool,
        relevantWorkflow: r.relevant_workflow,
        budgetFit: r.budget_fit,
        timing: r.timing,
        nextAction: r.next_action,
        source: r.source,
        stage: r.stage,
        estimatedValueKobo: r.estimated_value_kobo,
        assignedStaffId: r.assigned_staff_id,
        assignedStaffName: r.assigned_staff_name,
        nextFollowUpAt: r.next_follow_up_at ? r.next_follow_up_at.toISOString() : null,
        isFollowUpOverdue: Boolean(
          r.next_follow_up_at &&
            r.next_follow_up_at.getTime() <= nowMs &&
            r.stage !== 'converted' &&
            r.stage !== 'lost',
        ),
        reminderNote: r.reminder_note,
        lostReason: r.lost_reason,
        convertedTenantId: r.converted_tenant_id,
        convertedCompanyName: r.converted_company_name,
        convertedAt: r.converted_at ? r.converted_at.toISOString() : null,
        notes: r.notes,
        lastContactedAt: r.last_contacted_at ? r.last_contacted_at.toISOString() : null,
        activityCount: r.activity_count,
        createdAt: r.created_at.toISOString(),
        updatedAt: r.updated_at.toISOString(),
      }));

      const openLeads = leads.filter((l) => l.stage !== 'converted' && l.stage !== 'lost');
      const pipelineValue = openLeads.reduce((s, l) => s + BigInt(l.estimatedValueKobo), 0n);

      return {
        isSuperAdmin: superAdmin,
        staffList,
        summary: {
          total: leads.length,
          newLead: leads.filter((l) => l.stage === 'new_lead').length,
          contacted: leads.filter((l) => l.stage === 'contacted').length,
          demoScheduled: leads.filter((l) => l.stage === 'demo_scheduled').length,
          negotiation: leads.filter((l) => l.stage === 'negotiation').length,
          converted: leads.filter((l) => l.stage === 'converted').length,
          lost: leads.filter((l) => l.stage === 'lost').length,
          pendingFollowUps: openLeads.filter((l) => Boolean(l.nextFollowUpAt)).length,
          overdueFollowUps: openLeads.filter((l) => l.isFollowUpOverdue).length,
          pipelineValueKobo: pipelineValue.toString(),
        },
        leads,
      };
    });
  }

  async getLead(staff: StaffProfile, leadId: string) {
    const superAdmin = isSuperAdmin(staff);
    return this.db.tx(async (tx) => {
      const r = (
        await tx.query<{
          id: string;
          business_name: string;
          contact_name: string;
          contact_email: string | null;
          contact_phone: string | null;
          contact_consent: boolean;
          business_category: string;
          location: string | null;
          pain_point: string | null;
          current_tool: string | null;
          relevant_workflow: string | null;
          budget_fit: string | null;
          timing: string | null;
          next_action: string | null;
          source: SalesLeadSource;
          stage: SalesLeadStage;
          estimated_value_kobo: string;
          assigned_staff_id: string;
          assigned_staff_name: string;
          next_follow_up_at: Date | null;
          reminder_note: string | null;
          lost_reason: string | null;
          converted_tenant_id: string | null;
          converted_company_name: string | null;
          converted_at: Date | null;
          notes: string | null;
          last_contacted_at: Date | null;
          created_at: Date;
          updated_at: Date;
        }>(
          `SELECT l.id, l.business_name, l.contact_name, l.contact_email, l.contact_phone,
                  l.contact_consent, l.business_category, l.location,
                  l.pain_point, l.current_tool, l.relevant_workflow, l.budget_fit, l.timing, l.next_action,
                  l.source, l.stage,
                  l.estimated_value_kobo::text, l.assigned_staff_id,
                  pu.name AS assigned_staff_name,
                  l.next_follow_up_at, l.reminder_note, l.lost_reason,
                  l.converted_tenant_id, t.name AS converted_company_name,
                  l.converted_at, l.notes, l.last_contacted_at, l.created_at, l.updated_at
             FROM admin_sales_leads l
             JOIN platform_users pu ON pu.id = l.assigned_staff_id
             LEFT JOIN tenants t ON t.id = l.converted_tenant_id
            WHERE l.id = $1`,
          [leadId],
        )
      ).rows[0];
      if (!r) throw new DomainError('NOT_FOUND', 404, 'Sales lead not found.');
      if (!superAdmin && r.assigned_staff_id !== staff.id) {
        throw new DomainError('FORBIDDEN', 403, 'You can only access leads assigned to you.');
      }

      const activities = (
        await tx.query<{
          id: string;
          staff_id: string;
          staff_name: string;
          staff_role: string;
          activity_type: SalesActivityType;
          summary: string;
          next_follow_up_at: Date | null;
          created_at: Date;
        }>(
          `SELECT a.id, a.staff_id, pu.name AS staff_name, pu.role AS staff_role,
                  a.activity_type, a.summary, a.next_follow_up_at, a.created_at
             FROM admin_sales_lead_activities a
             JOIN platform_users pu ON pu.id = a.staff_id
            WHERE a.lead_id = $1
            ORDER BY a.created_at DESC
            LIMIT 100`,
          [leadId],
        )
      ).rows;

      return {
        lead: {
          id: r.id,
          businessName: r.business_name,
          contactName: r.contact_name,
          contactEmail: r.contact_email,
          contactPhone: r.contact_phone,
          contactConsent: r.contact_consent,
          businessCategory: r.business_category,
          location: r.location,
          painPoint: r.pain_point,
          currentTool: r.current_tool,
          relevantWorkflow: r.relevant_workflow,
          budgetFit: r.budget_fit,
          timing: r.timing,
          nextAction: r.next_action,
          source: r.source,
          stage: r.stage,
          estimatedValueKobo: r.estimated_value_kobo,
          assignedStaffId: r.assigned_staff_id,
          assignedStaffName: r.assigned_staff_name,
          nextFollowUpAt: r.next_follow_up_at ? r.next_follow_up_at.toISOString() : null,
          reminderNote: r.reminder_note,
          lostReason: r.lost_reason,
          convertedTenantId: r.converted_tenant_id,
          convertedCompanyName: r.converted_company_name,
          convertedAt: r.converted_at ? r.converted_at.toISOString() : null,
          notes: r.notes,
          lastContactedAt: r.last_contacted_at ? r.last_contacted_at.toISOString() : null,
          createdAt: r.created_at.toISOString(),
          updatedAt: r.updated_at.toISOString(),
        },
        activities: activities.map((a) => ({
          id: a.id,
          staffId: a.staff_id,
          staffName: a.staff_name,
          staffRole: a.staff_role,
          activityType: a.activity_type,
          summary: a.summary,
          nextFollowUpAt: a.next_follow_up_at ? a.next_follow_up_at.toISOString() : null,
          createdAt: a.created_at.toISOString(),
        })),
      };
    });
  }

  async createLead(
    staff: StaffProfile,
    input: {
      businessName: string;
      contactName: string;
      contactEmail?: string;
      contactPhone?: string;
      contactConsent?: boolean;
      businessCategory: string;
      location?: string;
      painPoint?: string;
      currentTool?: string;
      relevantWorkflow?: string;
      budgetFit?: string;
      timing?: string;
      nextAction?: string;
      source?: SalesLeadSource;
      stage?: SalesLeadStage;
      estimatedValueKobo?: string;
      assignedStaffId?: string;
      nextFollowUpAt?: string;
      reminderNote?: string;
      notes?: string;
    },
    ip?: string,
  ) {
    const assignedId = input.assignedStaffId || staff.id;
    const stage: SalesLeadStage = input.stage ?? 'new_lead';

    return this.db.tx(async (tx) => {
      if (assignedId !== staff.id) {
        const exists = await tx.query(
          `SELECT 1 FROM platform_users WHERE id = $1 AND status = 'active'`,
          [assignedId],
        );
        if (!exists.rowCount) {
          throw new DomainError('INVALID_STAFF', 422, 'Selected lead owner was not found');
        }
      }
      const id = randomUUID();
      await tx.query(
        `INSERT INTO admin_sales_leads (
           id, business_name, contact_name, contact_email, contact_phone, contact_consent,
           business_category, location, pain_point, current_tool, relevant_workflow,
           budget_fit, timing, next_action, source, stage, estimated_value_kobo,
           assigned_staff_id, created_by, next_follow_up_at, reminder_note, notes
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17::bigint,$18,$19,$20::timestamptz,$21,$22)`,
        [
          id,
          input.businessName.trim(),
          input.contactName.trim(),
          input.contactEmail?.trim() || null,
          input.contactPhone?.trim() || null,
          Boolean(input.contactConsent),
          input.businessCategory.trim(),
          input.location?.trim() || null,
          input.painPoint?.trim() || null,
          input.currentTool?.trim() || null,
          input.relevantWorkflow?.trim() || null,
          input.budgetFit?.trim() || null,
          input.timing?.trim() || null,
          input.nextAction?.trim() || null,
          input.source ?? 'outbound',
          stage,
          input.estimatedValueKobo ?? '0',
          assignedId,
          staff.id,
          input.nextFollowUpAt || null,
          input.reminderNote?.trim() || null,
          input.notes?.trim() || null,
        ],
      );

      await tx.query(
        `INSERT INTO admin_sales_lead_activities (id, lead_id, staff_id, activity_type, summary, next_follow_up_at)
         VALUES ($1, $2, $3, 'note', $4, $5::timestamptz)`,
        [
          randomUUID(),
          id,
          staff.id,
          `Lead created for ${input.businessName.trim()} (${input.businessCategory.trim()}).`,
          input.nextFollowUpAt || null,
        ],
      );

      await this.audit.record(tx, staff, {
        action: 'sales_crm.lead_created',
        entityType: 'admin_sales_lead',
        entityId: id,
        summary: `Created sales lead "${input.businessName.trim()}"`,
        ip,
      });

      return { id };
    });
  }

  async updateLead(
    staff: StaffProfile,
    leadId: string,
    input: {
      businessName?: string;
      contactName?: string;
      contactEmail?: string | null;
      contactPhone?: string | null;
      contactConsent?: boolean;
      businessCategory?: string;
      location?: string | null;
      painPoint?: string | null;
      currentTool?: string | null;
      relevantWorkflow?: string | null;
      budgetFit?: string | null;
      timing?: string | null;
      nextAction?: string | null;
      source?: SalesLeadSource;
      stage?: SalesLeadStage;
      estimatedValueKobo?: string;
      nextFollowUpAt?: string | null;
      reminderNote?: string | null;
      lostReason?: string | null;
      convertedTenantId?: string | null;
      notes?: string | null;
    },
    ip?: string,
  ) {
    const superAdmin = isSuperAdmin(staff);
    return this.db.tx(async (tx) => {
      const cur = (
        await tx.query<{
          id: string;
          business_name: string;
          stage: SalesLeadStage;
          assigned_staff_id: string;
          converted_tenant_id: string | null;
        }>(
          `SELECT id, business_name, stage, assigned_staff_id, converted_tenant_id
             FROM admin_sales_leads
            WHERE id = $1
            FOR UPDATE`,
          [leadId],
        )
      ).rows[0];
      if (!cur) throw new DomainError('NOT_FOUND', 404, 'Sales lead not found.');
      if (!superAdmin && cur.assigned_staff_id !== staff.id) {
        throw new DomainError('FORBIDDEN', 403, 'You can only update leads assigned to you.');
      }

      const nextStage = input.stage ?? cur.stage;
      const converting = nextStage === 'converted' && cur.stage !== 'converted';
      const targetTenantId =
        input.convertedTenantId !== undefined ? input.convertedTenantId : cur.converted_tenant_id;

      await tx.query(
        `UPDATE admin_sales_leads
            SET business_name = COALESCE($2, business_name),
                contact_name = COALESCE($3, contact_name),
                contact_email = CASE WHEN $4::boolean THEN $5 ELSE contact_email END,
                contact_phone = CASE WHEN $6::boolean THEN $7 ELSE contact_phone END,
                contact_consent = COALESCE($8::boolean, contact_consent),
                business_category = COALESCE($9, business_category),
                location = CASE WHEN $10::boolean THEN $11 ELSE location END,
                pain_point = CASE WHEN $12::boolean THEN $13 ELSE pain_point END,
                current_tool = CASE WHEN $14::boolean THEN $15 ELSE current_tool END,
                relevant_workflow = CASE WHEN $16::boolean THEN $17 ELSE relevant_workflow END,
                budget_fit = CASE WHEN $18::boolean THEN $19 ELSE budget_fit END,
                timing = CASE WHEN $20::boolean THEN $21 ELSE timing END,
                next_action = CASE WHEN $22::boolean THEN $23 ELSE next_action END,
                source = COALESCE($24, source),
                stage = $25,
                estimated_value_kobo = COALESCE($26::bigint, estimated_value_kobo),
                next_follow_up_at = CASE WHEN $27::boolean THEN $28::timestamptz ELSE next_follow_up_at END,
                reminder_note = CASE WHEN $29::boolean THEN $30 ELSE reminder_note END,
                lost_reason = CASE WHEN $31::boolean THEN $32 ELSE lost_reason END,
                converted_tenant_id = CASE WHEN $33::boolean THEN $34::uuid ELSE converted_tenant_id END,
                converted_at = CASE WHEN $35::boolean THEN COALESCE(converted_at, now())
                                    WHEN $25 <> 'converted' THEN NULL
                                    ELSE converted_at END,
                notes = CASE WHEN $36::boolean THEN $37 ELSE notes END,
                updated_at = now()
          WHERE id = $1`,
        [
          leadId,
          input.businessName?.trim() || null,
          input.contactName?.trim() || null,
          input.contactEmail !== undefined,
          input.contactEmail?.trim() || null,
          input.contactPhone !== undefined,
          input.contactPhone?.trim() || null,
          input.contactConsent ?? null,
          input.businessCategory?.trim() || null,
          input.location !== undefined,
          input.location?.trim() || null,
          input.painPoint !== undefined,
          input.painPoint?.trim() || null,
          input.currentTool !== undefined,
          input.currentTool?.trim() || null,
          input.relevantWorkflow !== undefined,
          input.relevantWorkflow?.trim() || null,
          input.budgetFit !== undefined,
          input.budgetFit?.trim() || null,
          input.timing !== undefined,
          input.timing?.trim() || null,
          input.nextAction !== undefined,
          input.nextAction?.trim() || null,
          input.source ?? null,
          nextStage,
          input.estimatedValueKobo ?? null,
          input.nextFollowUpAt !== undefined,
          input.nextFollowUpAt || null,
          input.reminderNote !== undefined,
          input.reminderNote?.trim() || null,
          input.lostReason !== undefined,
          input.lostReason?.trim() || null,
          input.convertedTenantId !== undefined,
          input.convertedTenantId || null,
          converting,
          input.notes !== undefined,
          input.notes?.trim() || null,
        ],
      );

      // Integrate converted lead with existing customer record & Staff Performance KPIs
      if (nextStage === 'converted' && targetTenantId) {
        await tx.query(
          `UPDATE tenants
              SET sales_staff_id = COALESCE(sales_staff_id, $2)
            WHERE id = $1`,
          [targetTenantId, cur.assigned_staff_id],
        );
      }

      if (input.stage && input.stage !== cur.stage) {
        const extra =
          input.stage === 'lost' && input.lostReason
            ? ` — Reason: ${input.lostReason.trim()}`
            : input.stage === 'converted' && targetTenantId
              ? ' — Linked to customer account for KPI attribution'
              : '';
        await tx.query(
          `INSERT INTO admin_sales_lead_activities (id, lead_id, staff_id, activity_type, summary)
           VALUES ($1, $2, $3, 'stage_change', $4)`,
          [
            randomUUID(),
            leadId,
            staff.id,
            `Stage moved from ${cur.stage.replace(/_/g, ' ')} to ${input.stage.replace(/_/g, ' ')}${extra}.`,
          ],
        );
      }

      await this.audit.record(tx, staff, {
        action: 'sales_crm.lead_updated',
        entityType: 'admin_sales_lead',
        entityId: leadId,
        summary: `Updated sales lead "${cur.business_name}" (stage: ${nextStage})`,
        ip,
      });

      return { ok: true };
    });
  }

  async addActivity(
    staff: StaffProfile,
    leadId: string,
    input: {
      activityType: Exclude<SalesActivityType, 'stage_change' | 'reassigned'>;
      summary: string;
      nextFollowUpAt?: string | null;
      reminderNote?: string | null;
    },
    ip?: string,
  ) {
    const superAdmin = isSuperAdmin(staff);
    return this.db.tx(async (tx) => {
      const cur = (
        await tx.query<{ id: string; business_name: string; assigned_staff_id: string }>(
          `SELECT id, business_name, assigned_staff_id FROM admin_sales_leads WHERE id = $1 FOR UPDATE`,
          [leadId],
        )
      ).rows[0];
      if (!cur) throw new DomainError('NOT_FOUND', 404, 'Sales lead not found.');
      if (!superAdmin && cur.assigned_staff_id !== staff.id) {
        throw new DomainError(
          'FORBIDDEN',
          403,
          'You can only log interactions on leads assigned to you.',
        );
      }

      const id = randomUUID();
      await tx.query(
        `INSERT INTO admin_sales_lead_activities (id, lead_id, staff_id, activity_type, summary, next_follow_up_at)
         VALUES ($1, $2, $3, $4, $5, $6::timestamptz)`,
        [
          id,
          leadId,
          staff.id,
          input.activityType,
          input.summary.trim(),
          input.nextFollowUpAt || null,
        ],
      );

      await tx.query(
        `UPDATE admin_sales_leads
            SET last_contacted_at = now(),
                next_follow_up_at = CASE WHEN $2::boolean THEN $3::timestamptz ELSE next_follow_up_at END,
                reminder_note = CASE WHEN $4::boolean THEN $5 ELSE reminder_note END,
                updated_at = now()
          WHERE id = $1`,
        [
          leadId,
          input.nextFollowUpAt !== undefined,
          input.nextFollowUpAt || null,
          input.reminderNote !== undefined,
          input.reminderNote?.trim() || null,
        ],
      );

      await this.audit.record(tx, staff, {
        action: 'sales_crm.activity_logged',
        entityType: 'admin_sales_lead',
        entityId: leadId,
        summary: `Logged ${input.activityType} on lead "${cur.business_name}"`,
        ip,
      });

      return { id };
    });
  }

  async reassignLead(
    staff: StaffProfile,
    leadId: string,
    assignedStaffId: string,
    note?: string,
    ip?: string,
  ) {
    return this.db.tx(async (tx) => {
      const cur = (
        await tx.query<{
          id: string;
          business_name: string;
          assigned_staff_id: string;
          prev_name: string;
        }>(
          `SELECT l.id, l.business_name, l.assigned_staff_id, pu.name AS prev_name
             FROM admin_sales_leads l
             JOIN platform_users pu ON pu.id = l.assigned_staff_id
            WHERE l.id = $1
            FOR UPDATE OF l`,
          [leadId],
        )
      ).rows[0];
      if (!cur) throw new DomainError('NOT_FOUND', 404, 'Sales lead not found.');

      const nextStaff = (
        await tx.query<{ id: string; name: string }>(
          `SELECT id, name FROM platform_users WHERE id = $1 AND status = 'active'`,
          [assignedStaffId],
        )
      ).rows[0];
      if (!nextStaff)
        throw new DomainError('NOT_FOUND', 404, 'Target sales representative not found.');

      await tx.query(
        `UPDATE admin_sales_leads SET assigned_staff_id = $2, updated_at = now() WHERE id = $1`,
        [leadId, assignedStaffId],
      );

      const summary = `Reassigned from ${cur.prev_name} to ${nextStaff.name}${note?.trim() ? ` — ${note.trim()}` : ''}.`;
      await tx.query(
        `INSERT INTO admin_sales_lead_activities (id, lead_id, staff_id, activity_type, summary)
         VALUES ($1, $2, $3, 'reassigned', $4)`,
        [randomUUID(), leadId, staff.id, summary],
      );

      await this.audit.record(tx, staff, {
        action: 'sales_crm.lead_reassigned',
        entityType: 'admin_sales_lead',
        entityId: leadId,
        summary: `Reassigned lead "${cur.business_name}" from ${cur.prev_name} to ${nextStaff.name}`,
        ip,
      });

      return { ok: true };
    });
  }
}
