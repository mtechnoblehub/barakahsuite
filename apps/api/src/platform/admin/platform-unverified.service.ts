import { Inject, Injectable } from '@nestjs/common';
import { CompanyOperations } from './company-operations.js';
import { type Page, pageSql } from './paging.js';
import { PlatformAuditService } from './platform-audit.service.js';
import { PlatformAuthService, type StaffProfile } from './platform-auth.service.js';
import { type PTx, PlatformDbService } from './platform-db.service.js';

/** An account this new may simply not have opened its e-mail yet. */
export const UNVERIFIED_DAYS = 7;

/**
 * Tables that get rows for a business without anyone using it: what sign-up creates, and what the system writes.
 * A row in any other table means the business has been used. A new table counts as use until it is listed here.
 */
const NOT_USE = [
  'account_mappings',
  'accounts',
  'amanah_inactive_weeks',
  'amanah_index_snapshots',
  'audit_log',
  'billing_reminders',
  'branches',
  'document_sequences',
  'email_log',
  'employees', // sign-up adds the owner; anyone else is checked on their own
  'fiscal_periods',
  'free_tier_quota_cycles',
  'free_tier_reset_history',
  'hr_reminders',
  'notifications',
  'nudge_sends',
  'outbox_events',
  'role_permissions',
  'roles',
  'subscriptions',
  'tenant_settings',
  'tenant_users', // members are checked on their own
  'vendor_profiles',
  'vendor_subscriptions',
  'virtual_accounts', // opened at sign-up; an open one is checked on its own
  'warehouses',
];

export interface UnverifiedAccount {
  userId: string;
  companyId: string;
  company: string;
  name: string;
  email: string;
  phone: string | null;
  createdAt: string;
  /** why this account may not be removed; null when it may */
  keep: string | null;
}

const FROM = `
    FROM users u
    JOIN LATERAL (SELECT tu.tenant_id, tu.role_id FROM tenant_users tu WHERE tu.user_id = u.id
                   ORDER BY tu.created_at LIMIT 1) m ON true
    JOIN tenants t ON t.id = m.tenant_id
   WHERE u.email_verified_at IS NULL AND u.deleted_at IS NULL AND u.unverified_removed_at IS NULL
     AND t.status IN ('active', 'suspended')`;

const COLUMNS = `u.id, u.name, u.email, u.phone, u.created_at, t.id AS company_id, t.name AS company,
  CASE
    WHEN u.created_at > now() - interval '${UNVERIFIED_DAYS} days' THEN 'Signed up less than ${UNVERIFIED_DAYS} days ago'
    WHEN t.status <> 'active' THEN 'The business is suspended'
    WHEN EXISTS (SELECT 1 FROM user_identities i WHERE i.user_id = u.id)
      OR EXISTS (SELECT 1 FROM refresh_tokens r WHERE r.user_id = u.id)
      OR EXISTS (SELECT 1 FROM tenant_users x WHERE x.tenant_id = t.id AND x.last_used_at IS NOT NULL)
      THEN 'Has signed in before'
    WHEN (SELECT count(*) FROM tenant_users x WHERE x.user_id = u.id) > 1
      OR (SELECT count(*) FROM tenant_users x WHERE x.tenant_id = t.id) > 1
      OR NOT EXISTS (SELECT 1 FROM roles ro WHERE ro.id = m.role_id AND ro.key = 'owner')
      OR EXISTS (SELECT 1 FROM employees e WHERE e.tenant_id = t.id AND e.user_id IS DISTINCT FROM u.id)
      THEN 'Shares a business with other people'
    WHEN t.sales_staff_id IS NOT NULL
      OR EXISTS (SELECT 1 FROM company_tags c WHERE c.company_id = t.id)
      OR EXISTS (SELECT 1 FROM company_notes c WHERE c.company_id = t.id)
      OR EXISTS (SELECT 1 FROM company_followups c WHERE c.company_id = t.id)
      OR EXISTS (SELECT 1 FROM company_assignments c WHERE c.company_id = t.id AND c.staff_id IS NOT NULL)
      THEN 'Tagged, noted or looked after by staff'
    WHEN EXISTS (SELECT 1 FROM virtual_accounts v WHERE v.tenant_id = t.id AND v.account_number IS NOT NULL)
      THEN 'Has an open bank account'
  END AS keep`;

/** Accounts whose e-mail was never confirmed. Staff choose each one to remove; nothing here runs on its own. */
@Injectable()
export class PlatformUnverifiedService {
  constructor(
    @Inject(PlatformDbService) private readonly db: PlatformDbService,
    @Inject(PlatformAuthService) private readonly auth: PlatformAuthService,
    @Inject(PlatformAuditService) private readonly audit: PlatformAuditService,
    @Inject(CompanyOperations) private readonly ops: CompanyOperations,
  ) {}

  list(search: string, page: Page) {
    return this.db.tx(async (tx) => {
      const like = `%${search.replace(/[\\%_]/g, '\\$&')}%`;
      const match = `AND ($1 = '%%' OR u.email ILIKE $1 OR u.name ILIKE $1 OR t.name ILIKE $1)`;
      const total = (await tx.query(`SELECT count(*)::int AS n ${FROM} ${match}`, [like])).rows[0]
        .n as number;
      const accounts = await this.read(
        tx,
        `${match} ORDER BY u.created_at, u.id ${pageSql(page)}`,
        [like],
      );
      return { accounts, total, limit: page.limit, offset: page.offset };
    });
  }

  /** Checks every account again, then removes the ones that may go. The people are not e-mailed. */
  async remove(staff: StaffProfile, userIds: string[], code: string, reason: string, ip?: string) {
    await this.auth.confirmCode(staff.id, code, { ip });
    return this.db.tx(async (tx) => {
      // held until the end, so nobody confirms their e-mail between the check and the removal
      await tx.query(`SELECT 1 FROM users WHERE id = ANY($1) ORDER BY id FOR UPDATE`, [userIds]);
      const found = await this.read(tx, `AND u.id = ANY($1) ORDER BY u.created_at, u.id`, [
        userIds,
      ]);
      const going = found.filter((a) => !a.keep);
      for (const a of going) {
        await this.ops.deleteCompany(tx, staff, a.companyId, reason, ip);
        await tx.query(`UPDATE users SET unverified_removed_at = now() WHERE id = $1`, [a.userId]);
        await this.audit.record(tx, staff, {
          action: 'unverified_account_removed',
          entityType: 'company',
          entityId: a.companyId,
          summary: `Removed the unconfirmed account of ${a.company}. Reason: ${reason}`,
          ip,
        });
      }
      return { removed: going.length, kept: userIds.length - going.length };
    });
  }

  private async read(tx: PTx, rest: string, args: unknown[]): Promise<UnverifiedAccount[]> {
    const rows = (await tx.query(`SELECT ${COLUMNS} ${FROM} ${rest}`, args)).rows;
    const used = await this.used(
      tx,
      rows.filter((r) => !r.keep).map((r) => r.company_id as string),
    );
    return rows.map((r) => ({
      userId: r.id as string,
      companyId: r.company_id as string,
      company: r.company as string,
      name: r.name as string,
      email: r.email as string,
      phone: (r.phone as string | null) ?? null,
      createdAt: (r.created_at as Date).toISOString(),
      keep:
        (r.keep as string | null) ?? (used.has(r.company_id) ? 'The business has records' : null),
    }));
  }

  /** The businesses with a row in any table that only use of the product fills. */
  private async used(tx: PTx, companyIds: string[]): Promise<Set<string>> {
    if (!companyIds.length) return new Set();
    const tables = (
      await tx.query<{ name: string }>(
        `SELECT format('%I', c.relname) AS name
           FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'tenant_id'
          WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND NOT c.relispartition
            AND has_table_privilege(c.oid, 'SELECT') AND c.relname <> ALL($1)`,
        [NOT_USE],
      )
    ).rows;
    const r = await tx.query<{ tenant_id: string }>(
      tables
        .map((t) => `SELECT tenant_id FROM ${t.name} WHERE tenant_id = ANY($1::uuid[])`)
        .join(' UNION '),
      [companyIds],
    );
    return new Set(r.rows.map((x) => x.tenant_id));
  }
}
