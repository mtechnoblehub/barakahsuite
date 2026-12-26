import { Inject, Injectable } from '@nestjs/common';
import { DomainError } from '../../common/domain-error.js';
import { PlatformAuditService } from './platform-audit.service.js';
import type { PTx } from './platform-db.service.js';
import type { StaffProfile } from './platform-auth.service.js';

export interface Notice {
  to: string;
  subject: string;
  text: string;
  tenantId: string;
}

const fail = (code: string, status: number, msg: string) => new DomainError(code, status, msg);

/** How long a deleted business can be restored before it is closed for good. */
export const RESTORE_DAYS = 30;
const dayOf = (d: Date) =>
  d.toLocaleDateString('en-NG', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'Africa/Lagos',
  });

@Injectable()
export class CompanyOperations {
  constructor(@Inject(PlatformAuditService) private readonly audit: PlatformAuditService) {}

  async ownerOf(tx: PTx, companyId: string): Promise<{ email: string; name: string } | null> {
    const r = await tx.query(
      `SELECT u.email, u.name FROM tenant_users tu JOIN users u ON u.id = tu.user_id JOIN roles ro ON ro.id = tu.role_id
        WHERE tu.tenant_id = $1 AND ro.key = 'owner' ORDER BY tu.created_at LIMIT 1`,
      [companyId],
    );
    return r.rows[0] ? { email: r.rows[0].email as string, name: r.rows[0].name as string } : null;
  }

  async setStatus(
    tx: PTx,
    staff: StaffProfile,
    companyId: string,
    to: 'active' | 'suspended' | 'closed',
    reason: string,
    ip?: string,
  ): Promise<Notice | null> {
    const t = (
      await tx.query(`SELECT name, status FROM tenants WHERE id = $1 FOR UPDATE`, [companyId])
    ).rows[0];
    if (!t) throw fail('NOT_FOUND', 404, 'That business was not found');
    const from = t.status as string;
    if (from === 'closed')
      throw fail(
        'ALREADY_CLOSED',
        409,
        'A closed business cannot be changed. It is closed for good',
      );
    if (from === 'deleted')
      throw fail('DELETED', 409, 'This business is deleted. Restore it first');
    if (from === to)
      throw fail('NO_CHANGE', 409, `This business is already ${to === 'active' ? 'active' : to}`);
    await tx.query(
      `UPDATE tenants SET status = $2, status_reason = $3, status_changed_at = now(), status_changed_by = $4 WHERE id = $1`,
      [companyId, to, to === 'active' ? null : reason, staff.id],
    );
    const verb = to === 'suspended' ? 'Suspended' : to === 'closed' ? 'Closed' : 'Reinstated';
    await this.audit.record(tx, staff, {
      action: `company_${to === 'active' ? 'reinstated' : to}`,
      entityType: 'company',
      entityId: companyId,
      summary: `${verb} ${t.name}. Reason: ${reason}`,
      ip,
    });
    const owner = await this.ownerOf(tx, companyId);
    if (!owner) return null;
    const subject =
      to === 'suspended'
        ? 'Your Barakah Suite account has been suspended'
        : to === 'closed'
          ? 'Your Barakah Suite account has been closed'
          : 'Your Barakah Suite account is active again';
    const text =
      to === 'active'
        ? `Hello ${owner.name},\n\n${t.name} is active again. You and your team can sign in as usual.`
        : `Hello ${owner.name},\n\n${t.name} has been ${to}${to === 'suspended' ? ', so nobody in it can use Barakah Suite for now' : ''}.\n\nIf you think this is a mistake, or you would like to know more, please contact our support team and mention the name of your business.`;
    return { to: owner.email, subject, text, tenantId: companyId };
  }

  /**
   * Deletes a business: nobody in it can sign in, and staff can restore it until `restore_until`. After that
   * `closeExpiredDeletions` closes it for good. Its records stay.
   */
  async deleteCompany(
    tx: PTx,
    staff: StaffProfile,
    companyId: string,
    reason: string,
    ip?: string,
  ): Promise<Notice | null> {
    const t = (
      await tx.query(`SELECT name, status FROM tenants WHERE id = $1 FOR UPDATE`, [companyId])
    ).rows[0];
    if (!t) throw fail('NOT_FOUND', 404, 'That business was not found');
    if (t.status === 'closed')
      throw fail('ALREADY_CLOSED', 409, 'This business is closed for good');
    if (t.status === 'deleted')
      throw fail('ALREADY_DELETED', 409, 'This business is already deleted');
    const r = await tx.query(
      `UPDATE tenants SET status = 'deleted', status_before_delete = status, status_reason = $2,
              restore_until = now() + make_interval(days => $4), status_changed_at = now(), status_changed_by = $3
        WHERE id = $1 RETURNING restore_until`,
      [companyId, reason, staff.id, RESTORE_DAYS],
    );
    const until = r.rows[0]!.restore_until as Date;
    // like a suspension, every request checks the business is active, so members are stopped at once
    await this.audit.record(tx, staff, {
      action: 'company_deleted',
      entityType: 'company',
      entityId: companyId,
      summary: `Deleted ${t.name}. It can be restored until ${dayOf(until)}. Reason: ${reason}`,
      ip,
    });
    const owner = await this.ownerOf(tx, companyId);
    if (!owner) return null;
    return {
      to: owner.email,
      subject: 'Your Barakah Suite business has been deleted',
      text: `Hello ${owner.name},\n\n${t.name} has been deleted from Barakah Suite, so nobody in it can sign in.\n\nIt can still be restored until ${dayOf(until)}. After that it is closed for good. If you think this is a mistake, contact our support team before then and mention the name of your business.`,
      tenantId: companyId,
    };
  }

  /** Puts a deleted business back as it was before (active, or still suspended) while it is within its 30 days. */
  async restoreCompany(
    tx: PTx,
    staff: StaffProfile,
    companyId: string,
    reason: string,
    ip?: string,
  ): Promise<Notice | null> {
    const t = (
      await tx.query(
        `SELECT name, status, status_before_delete, restore_until, restore_until > now() AS restorable
           FROM tenants WHERE id = $1 FOR UPDATE`,
        [companyId],
      )
    ).rows[0];
    if (!t) throw fail('NOT_FOUND', 404, 'That business was not found');
    if (t.status !== 'deleted') throw fail('NOT_DELETED', 409, 'This business is not deleted');
    if (!t.restorable)
      throw fail(
        'RESTORE_EXPIRED',
        409,
        `The ${RESTORE_DAYS} days to restore this business have passed. It is being closed for good`,
      );
    const back = t.status_before_delete as 'active' | 'suspended';
    // a business that was suspended when it was deleted comes back suspended
    await tx.query(
      `UPDATE tenants SET status = $2, status_before_delete = NULL, restore_until = NULL,
              status_reason = CASE WHEN $2 = 'active' THEN NULL ELSE $3 END,
              status_changed_at = now(), status_changed_by = $4
        WHERE id = $1`,
      [
        companyId,
        back,
        `It was suspended when it was deleted, so it stays suspended after the restore. Restored because: ${reason}`,
        staff.id,
      ],
    );
    // an unconfirmed account removed with its business comes back with it
    await tx.query(
      `UPDATE users SET unverified_removed_at = NULL
        WHERE unverified_removed_at IS NOT NULL AND deleted_at IS NULL
          AND id IN (SELECT user_id FROM tenant_users WHERE tenant_id = $1)`,
      [companyId],
    );
    await this.audit.record(tx, staff, {
      action: 'company_restored',
      entityType: 'company',
      entityId: companyId,
      summary: `Restored ${t.name}${back === 'suspended' ? ', which stays suspended' : ''}. Reason: ${reason}`,
      ip,
    });
    if (back !== 'active') return null; // nobody can sign in yet, so there is nothing to tell the owner
    const owner = await this.ownerOf(tx, companyId);
    if (!owner) return null;
    return {
      to: owner.email,
      subject: 'Your Barakah Suite business has been restored',
      text: `Hello ${owner.name},\n\n${t.name} has been restored. You and your team can sign in as usual, and everything is as you left it.`,
      tenantId: companyId,
    };
  }

  /** Closes for good every business whose time to be restored has run out. Returns how many. */
  async closeExpiredDeletions(tx: PTx): Promise<number> {
    const r = await tx.query(
      `UPDATE tenants SET status = 'closed', status_before_delete = NULL, restore_until = NULL,
              status_changed_at = now(), status_changed_by = NULL
        WHERE status = 'deleted' AND restore_until <= now()
        RETURNING id, name, status_reason`,
    );
    for (const x of r.rows)
      await this.audit.record(
        tx,
        { id: null, name: 'System' },
        {
          action: 'company_closed',
          entityType: 'company',
          entityId: x.id as string,
          summary: `Closed ${x.name} for good: it was deleted ${RESTORE_DAYS} days ago and not restored. Reason it was deleted: ${x.status_reason ?? 'none given'}`,
        },
      );
    return r.rowCount ?? 0;
  }

  async member(tx: PTx, companyId: string, userId: string) {
    const r = await tx.query(
      `SELECT u.id, u.email, u.name, u.email_verified_at FROM tenant_users tu JOIN users u ON u.id = tu.user_id
        WHERE tu.tenant_id = $1 AND tu.user_id = $2`,
      [companyId, userId],
    );
    if (!r.rows[0]) throw fail('NOT_FOUND', 404, 'That person is not in this business');
    return {
      id: r.rows[0].id as string,
      email: r.rows[0].email as string,
      name: r.rows[0].name as string,
      confirmed: r.rows[0].email_verified_at !== null,
    };
  }

  async resetTwoStep(
    tx: PTx,
    staff: StaffProfile,
    companyId: string,
    userId: string,
    reason: string,
    ip?: string,
  ): Promise<Notice> {
    const who = await this.member(tx, companyId, userId);
    const r = await tx.query(
      `UPDATE users SET totp_secret_enc = NULL, totp_enabled_at = NULL, totp_last_step = NULL, recovery_codes = '{}'
        WHERE id = $1 AND totp_enabled_at IS NOT NULL RETURNING id`,
      [userId],
    );
    if (!r.rowCount)
      throw fail('NOT_ENABLED', 409, 'This person has not turned on two-step sign-in');
    await tx.query(
      `UPDATE refresh_tokens SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`,
      [userId],
    );
    await this.audit.record(tx, staff, {
      action: 'two_step_reset',
      entityType: 'person',
      entityId: userId,
      summary: `Reset two-step sign-in for ${who.email}. Reason: ${reason}`,
      ip,
    });
    return {
      to: who.email,
      subject: 'Two-step sign-in was turned off on your account',
      text: `Hello ${who.name},\n\nBarakah Suite staff turned off two-step sign-in on your account at your request, and signed you out of every device.\n\nSign in, then turn it on again under Profile and security.\n\nIf you did not ask for this, contact our support team straight away.`,
      tenantId: companyId,
    };
  }
}
