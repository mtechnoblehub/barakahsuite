import { Inject, Injectable } from '@nestjs/common';
import { DomainError } from '../../common/domain-error.js';
import { PlatformAuditService } from './platform-audit.service.js';
import type { StaffProfile } from './platform-auth.service.js';
import { PlatformDbService } from './platform-db.service.js';
import { isFinancier } from './staff-permissions.js';

export interface FinancierAssignmentView {
  id: string;
  financierStaffId: string;
  financierName: string;
  financierEmail: string;
  tenantId: string;
  assignedByName: string | null;
  assignedAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
  notes: string | null;
  active: boolean;
}

/**
 * Enforces strict tenant isolation for `financier` staff accounts and manages
 * admin-controlled assignments between financiers and businesses seeking financing.
 */
@Injectable()
export class FinancierScopeService {
  constructor(
    @Inject(PlatformDbService) private readonly db: PlatformDbService,
    @Inject(PlatformAuditService) private readonly audit: PlatformAuditService,
  ) {}

  /**
   * Throws 403 if a financier is not actively assigned to `tenantId`.
   * Non-financier staff pass through immediately.
   */
  async assertCompanyAccess(staff: { id: string; role: string }, tenantId: string): Promise<void> {
    if (!isFinancier(staff)) return;
    const ok = await this.db.tx(async (tx) => {
      const r = await tx.query(
        `SELECT 1 FROM financier_assignments
          WHERE financier_staff_id = $1 AND tenant_id = $2
            AND revoked_at IS NULL
            AND (expires_at IS NULL OR expires_at > now())
          LIMIT 1`,
        [staff.id, tenantId],
      );
      return r.rowCount! > 0;
    });
    if (!ok) {
      throw new DomainError(
        'FORBIDDEN',
        403,
        'You do not have access to this business. Only assigned businesses are visible to financiers.',
      );
    }
  }

  /** Returns active, non-expired tenant IDs assigned to a financier. */
  async assignedTenantIds(financierStaffId: string): Promise<string[]> {
    return this.db.tx(async (tx) => {
      const r = await tx.query(
        `SELECT tenant_id FROM financier_assignments
          WHERE financier_staff_id = $1
            AND revoked_at IS NULL
            AND (expires_at IS NULL OR expires_at > now())`,
        [financierStaffId],
      );
      return r.rows.map((x) => x.tenant_id as string);
    });
  }

  /** Lists all active platform staff with the `financier` role (for admin assignment pickers). */
  async listFinanciers() {
    return this.db.tx(async (tx) => {
      const r = await tx.query(
        `SELECT id, name, email, status,
                (SELECT count(*)::int FROM financier_assignments fa
                  WHERE fa.financier_staff_id = pu.id
                    AND fa.revoked_at IS NULL
                    AND (fa.expires_at IS NULL OR fa.expires_at > now())) AS active_assignments
           FROM platform_users pu
          WHERE pu.role = 'financier' AND pu.status = 'active'
          ORDER BY lower(pu.name) ASC`,
      );
      return {
        financiers: r.rows.map((x) => ({
          id: x.id as string,
          name: x.name as string,
          email: x.email as string,
          activeAssignments: Number(x.active_assignments),
        })),
      };
    });
  }

  /** Lists financier assignments (active + revoked history) for a single business. */
  async listForCompany(tenantId: string): Promise<{ assignments: FinancierAssignmentView[] }> {
    return this.db.tx(async (tx) => {
      const r = await tx.query(
        `SELECT fa.id, fa.financier_staff_id, fa.tenant_id, fa.assigned_at, fa.expires_at,
                fa.revoked_at, fa.notes,
                f.name AS financier_name, f.email AS financier_email,
                a.name AS assigned_by_name,
                (fa.revoked_at IS NULL AND (fa.expires_at IS NULL OR fa.expires_at > now())) AS is_active
           FROM financier_assignments fa
           JOIN platform_users f ON f.id = fa.financier_staff_id
           LEFT JOIN platform_users a ON a.id = fa.assigned_by
          WHERE fa.tenant_id = $1
          ORDER BY is_active DESC, fa.assigned_at DESC
          LIMIT 50`,
        [tenantId],
      );
      return {
        assignments: r.rows.map((x) => ({
          id: x.id as string,
          financierStaffId: x.financier_staff_id as string,
          financierName: x.financier_name as string,
          financierEmail: x.financier_email as string,
          tenantId: x.tenant_id as string,
          assignedByName: (x.assigned_by_name as string | null) ?? null,
          assignedAt: new Date(x.assigned_at).toISOString(),
          expiresAt: x.expires_at ? new Date(x.expires_at).toISOString() : null,
          revokedAt: x.revoked_at ? new Date(x.revoked_at).toISOString() : null,
          notes: (x.notes as string | null) ?? null,
          active: Boolean(x.is_active),
        })),
      };
    });
  }

  /** Assigns a financier to a business (updating expiry/notes if already actively assigned). */
  async assign(
    admin: StaffProfile,
    tenantId: string,
    input: { financierStaffId: string; expiresAt?: string; notes?: string },
    ip?: string,
  ) {
    return this.db.tx(async (tx) => {
      const staff = (
        await tx.query(`SELECT id, name, email, role, status FROM platform_users WHERE id = $1`, [
          input.financierStaffId,
        ])
      ).rows[0];
      if (!staff || staff.role !== 'financier' || staff.status !== 'active') {
        throw new DomainError(
          'INVALID_FINANCIER',
          422,
          'Selected user must be an active staff account with the Financier role',
        );
      }
      const tenant = (await tx.query(`SELECT id, name FROM tenants WHERE id = $1`, [tenantId]))
        .rows[0];
      if (!tenant) throw new DomainError('NOT_FOUND', 404, 'Business not found');

      const existing = (
        await tx.query(
          `SELECT id FROM financier_assignments
            WHERE financier_staff_id = $1 AND tenant_id = $2 AND revoked_at IS NULL`,
          [input.financierStaffId, tenantId],
        )
      ).rows[0];

      let id: string;
      if (existing) {
        id = existing.id as string;
        await tx.query(
          `UPDATE financier_assignments
              SET expires_at = $2, notes = $3, assigned_by = $4, assigned_at = now()
            WHERE id = $1`,
          [id, input.expiresAt ?? null, input.notes ?? null, admin.id],
        );
      } else {
        const ins = await tx.query(
          `INSERT INTO financier_assignments
             (financier_staff_id, tenant_id, assigned_by, expires_at, notes)
           VALUES ($1, $2, $3, $4, $5)
           RETURNING id`,
          [
            input.financierStaffId,
            tenantId,
            admin.id,
            input.expiresAt ?? null,
            input.notes ?? null,
          ],
        );
        id = ins.rows[0].id as string;
      }

      await this.audit.record(tx, admin, {
        action: 'financier.assigned',
        entityType: 'tenant',
        entityId: tenantId,
        summary: `Assigned financier ${staff.email} to ${tenant.name}${input.expiresAt ? ` until ${input.expiresAt}` : ''}`,
        ip,
      });

      return { id, tenantId, financierStaffId: input.financierStaffId };
    });
  }

  /** Revokes an active financier assignment immediately. */
  async revoke(admin: StaffProfile, tenantId: string, assignmentId: string, ip?: string) {
    return this.db.tx(async (tx) => {
      const r = await tx.query(
        `UPDATE financier_assignments
            SET revoked_at = now(), revoked_by = $3
          WHERE id = $1 AND tenant_id = $2 AND revoked_at IS NULL
          RETURNING id, financier_staff_id`,
        [assignmentId, tenantId, admin.id],
      );
      if (r.rowCount === 0) {
        throw new DomainError('NOT_FOUND', 404, 'Active financier assignment not found');
      }
      await this.audit.record(tx, admin, {
        action: 'financier.revoked',
        entityType: 'tenant',
        entityId: tenantId,
        summary: `Revoked financier assignment ${assignmentId}`,
        ip,
      });
      return { id: assignmentId, revoked: true };
    });
  }
}
