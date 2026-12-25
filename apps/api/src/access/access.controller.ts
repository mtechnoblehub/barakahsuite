import { Controller, Get, Inject } from '@nestjs/common';
import { DomainError } from '../common/domain-error.js';
import { currentContext } from '../common/request-context.js';
import { DbService } from '../db/db.service.js';
import { AllowWhenPaused, AllowWithoutTwoFactor, TenantMember } from './require.decorators.js';
import { EntitlementsService } from './entitlements.service.js';

@Controller('me')
@AllowWhenPaused()
export class AccessController {
  constructor(
    @Inject(EntitlementsService) private readonly entitlements: EntitlementsService,
    @Inject(DbService) private readonly db: DbService,
  ) {}

  @Get('access')
  @TenantMember()
  @AllowWithoutTwoFactor()
  async access() {
    const c = currentContext();
    if (!c?.tenantId || !c.userId || !c.permissions)
      throw new DomainError('NO_COMPANY_SELECTED', 403, 'Choose a company to continue');
    const { plan, role, company, vendorOnly, offline } = await this.db.forTenant(
      c.tenantId,
      async (tx) => {
        const plan = await this.entitlements.snapshotInTx(tx);
        const role = c.roleId
          ? (await tx.query(`SELECT key, name FROM roles WHERE id=$1`, [c.roleId])).rows[0]
          : undefined;
        const company = (await tx.query(`SELECT name FROM tenants LIMIT 1`)).rows[0];
        const vp = (
          await tx.query<{ vendor_only: boolean }>(
            `SELECT vendor_only FROM vendor_profiles WHERE tenant_id = $1`,
            [c.tenantId],
          )
        ).rows[0];
        const off = (
          await tx.query<{ enabled: boolean; role_ids: string[] }>(
            `SELECT offline_mode_enabled AS enabled, offline_role_ids AS role_ids
             FROM tenant_settings LIMIT 1`,
          )
        ).rows[0];
        // a support session never keeps company data on a staff device
        const offline =
          !c.support && off?.enabled === true && !!c.roleId && off.role_ids.includes(c.roleId);
        return { plan, role, company, vendorOnly: Boolean(vp?.vendor_only), offline };
      },
    );
    return {
      company: { id: c.tenantId, name: company?.name as string },
      vendorOnly,
      role: role ? { key: role.key as string, name: role.name as string } : null,
      permissions: [...c.permissions].sort(),
      branchScope: c.branchScope,
      plan: {
        key: plan.planKey,
        modules: [...plan.modules].sort(),
        features: plan.features,
        userLimit: plan.userLimit,
      },
      subscription: {
        status: plan.state?.status ?? null,
        // a support session can never change anything, so the app shows it as read-only (SEC-06)
        readOnly: plan.readOnly || !!c.support,
        paused: plan.paused,
        daysLeft: plan.state?.daysLeft ?? null,
        graceEndsAt: plan.state?.graceEndsAt ?? null,
      },
      support: c.support ?? null,
      twoFactorRequired: c.twoFactorMissing === true,
      twoFactorReason: c.twoFactorReason ?? null,
      twoFactorDueAt: c.twoFactorDueAt ?? null,
      // FEAT-08: the app shows a sign-in-method screen, and signs people out after the idle limit
      signInMethodRequired: c.signInBlocked ?? null,
      sessionIdleMinutes: c.support ? null : (c.sessionIdleMinutes ?? null),
      /** the owner has turned offline mode on for this person's role */
      offlineMode: offline,
    };
  }
}
