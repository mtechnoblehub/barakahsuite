import { randomBytes, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { checkPasswordPolicy, hashPassword } from '../../auth/password.js';
import { DEMO_PLAN_KEY } from '../../billing/plans.js';
import { ProvisioningService } from '../provisioning/provisioning.service.js';

export interface ProvisionDemoInput {
  email: string;
  password?: string;
  name?: string;
  businessName?: string;
  phone?: string;
  reset?: boolean;
}

export interface ProvisionDemoResult {
  email: string;
  password: string | null;
  userCreated: boolean;
  tenantId: string;
  tenantCreated: boolean;
  vendorCreated: boolean;
  partnerCreated: boolean;
  partnerSkipped: boolean;
  passwordUpdated: boolean;
}

const FAR_FUTURE = '2099-12-31T23:59:59.000Z';

function generateDemoPassword(): string {
  // Meets password policy (10+ chars, mixed letters, digits, symbols) and easy to copy-paste.
  return `Barakah-Demo-${randomBytes(6).toString('base64url')}9!`;
}

async function runScoped<T>(
  pool: pg.Pool,
  scope: { tenantId?: string; userId?: string; authEmail?: string },
  fn: (tx: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const cfg: Array<[string, string]> = [];
    if (scope.tenantId) cfg.push(['app.tenant_id', scope.tenantId]);
    if (scope.userId) cfg.push(['app.user_id', scope.userId]);
    if (scope.authEmail) cfg.push(['app.auth_email', scope.authEmail.toLowerCase()]);
    if (cfg.length > 0) {
      const exprs = cfg.map((_, i) => `set_config($${i * 2 + 1}, $${i * 2 + 2}, true)`).join(', ');
      await client.query(`SELECT ${exprs}`, cfg.flat());
    }
    const res = await fn(client);
    await client.query('COMMIT');
    return res;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Provisions a single, idempotent, zero-cost Demo account with full access to:
 *   1. Business User Dashboard (apps/web) — owner role + hidden 'demo-all-access' plan (never expires, no quotas)
 *   2. Vendor Dashboard (apps/web/vendor) — verified premium vendor profile on the same tenant (₦0, never expires)
 *   3. Partner Hub (apps/partners)        — active, KYC-approved partner account with the exact same email & password
 *
 * Never creates or touches platform_users (Admin Console remains strictly inaccessible).
 */
export async function provisionDemoAccount(
  appPool: pg.Pool,
  platformPool: pg.Pool | null,
  input: ProvisionDemoInput,
): Promise<ProvisionDemoResult> {
  const email = input.email.trim().toLowerCase();
  const name = (input.name ?? 'Barakah Demo').trim();
  const businessName = (input.businessName ?? 'Barakah Demo Enterprises').trim();
  const phone = (input.phone ?? '+234 800 000 0000').trim();
  const reset = Boolean(input.reset);

  if (!email || !email.includes('@')) {
    throw new Error('A valid --email address is required.');
  }

  // Check if user already exists (scoped by auth_email for RLS on users).
  const existingUser = await runScoped(appPool, { authEmail: email }, async (tx) => {
    const r = await tx.query<{ id: string }>(
      `SELECT id FROM users WHERE lower(email) = lower($1)`,
      [email],
    );
    return r.rows[0] ?? null;
  });

  const needsPassword = !existingUser || reset || Boolean(input.password);
  const plainPassword = needsPassword ? (input.password ?? generateDemoPassword()) : null;

  if (plainPassword) {
    const issues = checkPasswordPolicy(plainPassword, email);
    if (issues.length > 0) {
      throw new Error(
        `Password does not meet policy (${issues.join(', ')}). Use at least 10 characters with letters and numbers.`,
      );
    }
  }

  const passwordHash = plainPassword ? await hashPassword(plainPassword) : null;
  let userId = existingUser?.id ?? randomUUID();
  const userCreated = !existingUser;
  let passwordUpdated = false;

  // Locate existing tenant membership if user already exists.
  let existingTenantId: string | null = null;
  if (existingUser) {
    existingTenantId = await runScoped(appPool, { userId }, async (tx) => {
      const r = await tx.query<{ tenant_id: string }>(
        `SELECT tenant_id FROM tenant_users WHERE user_id = $1 AND status = 'active' ORDER BY created_at ASC LIMIT 1`,
        [userId],
      );
      return r.rows[0]?.tenant_id ?? null;
    });
  }

  const tenantId = existingTenantId ?? randomUUID();
  let tenantCreated = false;
  let vendorCreated = false;

  // 1. Provision or update Business User + Demo Plan + Vendor Profile in app DB.
  await runScoped(appPool, { tenantId, userId, authEmail: email }, async (tx) => {
    const demoPlanRes = await tx.query<{ version_id: string }>(
      `SELECT pv.id AS version_id
         FROM plan_versions pv
         JOIN plans p ON p.id = pv.plan_id
        WHERE p.key = $1 AND pv.is_current
        LIMIT 1`,
      [DEMO_PLAN_KEY],
    );
    const demoPlanVersionId = demoPlanRes.rows[0]?.version_id;
    if (!demoPlanVersionId) {
      throw new Error(
        `Plan '${DEMO_PLAN_KEY}' was not found. Run database migrations first (migration 0134_demo_plan.sql).`,
      );
    }

    if (userCreated) {
      await tx.query(
        `INSERT INTO users (id, email, password_hash, name, phone, email_verified_at)
         VALUES ($1, $2, $3, $4, $5, now())`,
        [userId, email, passwordHash, name, phone],
      );
    } else if (passwordHash) {
      await tx.query(
        `UPDATE users
            SET password_hash = $2,
                email_verified_at = COALESCE(email_verified_at, now()),
                failed_login_count = 0,
                locked_until = NULL,
                updated_at = now()
          WHERE id = $1`,
        [userId, passwordHash],
      );
      passwordUpdated = true;
    }

    if (!existingTenantId) {
      const provisioning = new ProvisioningService();
      await provisioning.provision(tx, {
        tenantId,
        ownerUserId: userId,
        businessName,
        email,
        phone,
        planKey: DEMO_PLAN_KEY,
        allowInactivePlan: true,
        today: new Date(),
      });
      tenantCreated = true;
    } else {
      // Ensure existing demo tenant is on the free non-expiring demo plan and user has owner role.
      await tx.query(
        `UPDATE tenants SET plan_key = $2, trial_ends_at = NULL, updated_at = now() WHERE id = $1`,
        [tenantId, DEMO_PLAN_KEY],
      );
      await tx.query(
        `UPDATE subscriptions
            SET plan_version_id = $2,
                status = 'active',
                trial_ends_at = NULL,
                current_period_end = NULL,
                cancel_at_period_end = false,
                pending_plan_version_id = NULL,
                updated_at = now()
          WHERE tenant_id = $1`,
        [tenantId, demoPlanVersionId],
      );
      const ownerRole = await tx.query<{ id: string }>(
        `SELECT id FROM roles WHERE tenant_id = $1 AND key = 'owner' LIMIT 1`,
        [tenantId],
      );
      if (ownerRole.rows[0]) {
        await tx.query(
          `UPDATE tenant_users SET role_id = $3, status = 'active', updated_at = now()
            WHERE tenant_id = $1 AND user_id = $2`,
          [tenantId, userId, ownerRole.rows[0].id],
        );
      }
    }

    // 2. Ensure Vendor Dashboard profile & non-expiring ₦0 premium vendor subscription.
    const existingVendor = await tx.query<{ id: string }>(
      `SELECT id FROM vendor_profiles WHERE tenant_id = $1`,
      [tenantId],
    );
    if (!existingVendor.rowCount) {
      const vendorCode = `VND-DEMO-${randomBytes(3).toString('hex').toUpperCase()}`;
      await tx.query(
        `INSERT INTO vendor_profiles (
           tenant_id, vendor_code, trading_name, business_type, category,
           description, contact_phone, whatsapp_phone, contact_email, state,
           stock_source, tier, subscription_status, subscription_ends_at, grace_ends_at,
           verification_status, published, vendor_only, created_by
         ) VALUES (
           $1, $2, $3, 'wholesaler', 'General Trading',
           'Official Barakah Suite demonstration vendor storefront.',
           $4, $4, $5, 'Lagos',
           'erp_inventory', 'premium', 'active', $6::timestamptz, $6::timestamptz,
           'verified', true, false, $7
         )`,
        [tenantId, vendorCode, businessName, phone, email, FAR_FUTURE, userId],
      );
      vendorCreated = true;
    } else {
      await tx.query(
        `UPDATE vendor_profiles
            SET tier = 'premium',
                subscription_status = 'active',
                subscription_ends_at = $2::timestamptz,
                grace_ends_at = $2::timestamptz,
                verification_status = 'verified',
                published = true,
                vendor_only = false,
                updated_at = now()
          WHERE tenant_id = $1`,
        [tenantId, FAR_FUTURE],
      );
    }

    await tx.query(
      `INSERT INTO vendor_subscriptions (
         tenant_id, tier, status, base_price_kobo, discount_bps, net_price_kobo,
         current_period_start, current_period_end, grace_ends_at, auto_renew, last_payment_ref
       ) VALUES (
         $1, 'premium', 'active', 0, 0, 0,
         now(), $2::timestamptz, $2::timestamptz, false, 'demo-free-access'
       )
       ON CONFLICT (tenant_id) DO UPDATE SET
         tier = 'premium',
         status = 'active',
         base_price_kobo = 0,
         discount_bps = 0,
         net_price_kobo = 0,
         current_period_end = $2::timestamptz,
         grace_ends_at = $2::timestamptz,
         auto_renew = false,
         updated_at = now()`,
      [tenantId, FAR_FUTURE],
    );
  });

  // 3. Provision or update Partner Hub account in platform DB with the exact same email & password.
  let partnerCreated = false;
  let partnerSkipped = false;

  if (!platformPool) {
    partnerSkipped = true;
  } else {
    const client = await platformPool.connect();
    try {
      await client.query('BEGIN');
      const existingPartner = await client.query<{ id: string }>(
        `SELECT id FROM platform_agents WHERE lower(email) = lower($1)`,
        [email],
      );

      if (!existingPartner.rowCount) {
        if (!passwordHash) {
          throw new Error(
            `User ${email} already exists without a Partner account. Re-run with --reset (or --password <pw>) to sync credentials to Partner Hub.`,
          );
        }
        const catRes = await client.query<{ key: string }>(
          `SELECT key FROM partner_categories WHERE is_active ORDER BY created_at ASC LIMIT 1`,
        );
        const category = catRes.rows[0]?.key ?? 'referral';
        const suffix = randomBytes(2).toString('hex').toUpperCase();
        const referralCode = `BRK-DEMO-${suffix}`;
        const partnerReferralCode = `PRT-${referralCode}`;

        await client.query(
          `INSERT INTO platform_agents (
             name, email, phone, password_hash, category, organization_name,
             location_state, location_city, referral_code, partner_referral_code,
             commission_bps, status, onboarding_stage, lifecycle_status,
             tier, is_certified, kyc_status,
             agreement_version, agreement_signed_at, training_completed_at, activated_at
           ) VALUES (
             $1, $2, $3, $4, $5, $6,
             'Lagos', 'Lagos', $7, $8,
             1000, 'active', 'active', 'active',
             'gold', true, 'approved',
             'v1.0', now(), now(), now()
           )`,
          [
            name,
            email,
            phone,
            passwordHash,
            category,
            businessName,
            referralCode,
            partnerReferralCode,
          ],
        );
        partnerCreated = true;
      } else {
        await client.query(
          `UPDATE platform_agents
              SET password_hash = COALESCE($2, password_hash),
                  status = 'active',
                  onboarding_stage = 'active',
                  lifecycle_status = 'active',
                  kyc_status = 'approved',
                  is_certified = true,
                  agreement_signed_at = COALESCE(agreement_signed_at, now()),
                  training_completed_at = COALESCE(training_completed_at, now()),
                  activated_at = COALESCE(activated_at, now()),
                  failed_login_attempts = 0,
                  locked_until = NULL,
                  updated_at = now()
            WHERE id = $1`,
          [existingPartner.rows[0]!.id, passwordHash],
        );
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  return {
    email,
    password: plainPassword,
    userCreated,
    tenantId,
    tenantCreated,
    vendorCreated,
    partnerCreated,
    partnerSkipped,
    passwordUpdated,
  };
}
