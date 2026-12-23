import { Inject, Injectable } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { sha256Hex } from '../auth/crypto.js';
import { checkPasswordPolicy, DUMMY_HASH, hashPassword, verifyPassword } from '../auth/password.js';
import { DomainError } from '../common/domain-error.js';
import { type Env, ENV } from '../config/env.js';
import { Logger } from '../logger/logger.js';
import { MailService } from '../notifications/email.service.js';
import { PlatformDbService, type PTx } from '../platform/admin/platform-db.service.js';
import type { PartnerPrincipal } from './partner.guard.js';
import { PARTNER_REFRESH_TTL_SECONDS, PartnerTokenService } from './partner-token.service.js';

function slugCode(name: string): string {
  const base = name
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '')
    .slice(0, 6);
  const rand = randomBytes(2).toString('hex').toUpperCase();
  return `BRK-${base || 'PART'}-${rand}`;
}

/** How long a partner's password reset link works. */
const PARTNER_RESET_MINUTES = 30;

@Injectable()
export class PartnerAuthService {
  constructor(
    @Inject(PlatformDbService) private readonly db: PlatformDbService,
    @Inject(PartnerTokenService) private readonly tokens: PartnerTokenService,
    @Inject(MailService) private readonly mail: MailService,
    @Inject(ENV) private readonly env: Env,
    @Inject(Logger) private readonly log: Logger,
  ) {}

  /** The partner's own details. Name changes stop once identity checks are approved (it must match the bank). */
  async updateProfile(
    partnerId: string,
    patch: {
      name?: string;
      phone?: string;
      organizationName?: string | null;
      locationState?: string;
      locationLga?: string;
      locationCity?: string | null;
    },
  ): Promise<PartnerPrincipal> {
    this.ensureDb();
    return this.db.tx(async (tx) => {
      const cur = (
        await tx.query<{ name: string; kyc_status: string }>(
          `SELECT name, kyc_status FROM platform_agents WHERE id = $1 FOR UPDATE`,
          [partnerId],
        )
      ).rows[0];
      if (!cur) throw new DomainError('UNAUTHENTICATED', 401, 'Sign in to continue');
      const nameChanges = patch.name !== undefined && patch.name.trim() !== cur.name;
      if (nameChanges && ['submitted', 'approved'].includes(cur.kyc_status))
        throw new DomainError(
          'NAME_LOCKED',
          422,
          'Your name is checked against your ID and bank account, so it cannot be changed here. Contact support',
          [{ path: 'name', message: 'Contact support to change your name', code: 'LOCKED' }],
        );
      const keep = (v: string | null | undefined) => (v === undefined ? null : v?.trim() || '');
      await tx.query(
        `UPDATE platform_agents
            SET name = COALESCE($2, name),
                phone = COALESCE($3, phone),
                organization_name = CASE WHEN $4::text IS NULL THEN organization_name ELSE NULLIF($4, '') END,
                location_state = COALESCE($5, location_state),
                location_lga = COALESCE($7, location_lga),
                location_city = CASE WHEN $6::text IS NULL THEN location_city ELSE NULLIF($6, '') END,
                updated_at = now()
          WHERE id = $1`,
        [
          partnerId,
          patch.name?.trim() ?? null,
          patch.phone?.trim() ?? null,
          keep(patch.organizationName),
          patch.locationState ?? null,
          keep(patch.locationCity),
          patch.locationLga ?? null,
        ],
      );
      return this.loadProfile(tx, partnerId);
    });
  }

  /**
   * Changes a signed-in partner's password: the current one is checked, every other session is signed out (the
   * one making the change stays), and an e-mail tells the partner.
   */
  async changePassword(
    partnerId: string,
    currentRefresh: string | undefined,
    input: { currentPassword: string; newPassword: string },
  ): Promise<{ otherSessionsEnded: number }> {
    this.ensureDb();
    const row = await this.db.tx(
      async (tx) =>
        (
          await tx.query<{ email: string; name: string; password_hash: string | null }>(
            `SELECT email, name, password_hash FROM platform_agents WHERE id = $1`,
            [partnerId],
          )
        ).rows[0],
    );
    if (!row) throw new DomainError('UNAUTHENTICATED', 401, 'Sign in to continue');
    if (!row.password_hash || !(await verifyPassword(row.password_hash, input.currentPassword)))
      throw new DomainError('CURRENT_PASSWORD_WRONG', 422, 'Your current password is not correct', [
        {
          path: 'currentPassword',
          message: 'Your current password is not correct',
          code: 'INVALID',
        },
      ]);
    if (input.currentPassword === input.newPassword)
      throw new DomainError('SAME_PASSWORD', 422, 'Choose a password you are not using now', [
        { path: 'newPassword', message: 'Choose a password you are not using now', code: 'SAME' },
      ]);
    const issues = checkPasswordPolicy(input.newPassword, row.email);
    if (issues.length)
      throw new DomainError(
        'WEAK_PASSWORD',
        422,
        'Choose a stronger password',
        issues.map((i) => ({ path: 'newPassword', message: i, code: i })),
      );
    const hash = await hashPassword(input.newPassword);
    const ended = await this.db.tx(async (tx) => {
      await tx.query(
        `UPDATE platform_agents SET password_hash = $2, failed_login_attempts = 0, locked_until = NULL, updated_at = now()
          WHERE id = $1`,
        [partnerId, hash],
      );
      const r = await tx.query(
        `UPDATE partner_sessions SET revoked_at = now()
          WHERE partner_id = $1 AND revoked_at IS NULL AND refresh_hash IS DISTINCT FROM $2`,
        [partnerId, currentRefresh ? sha256Hex(currentRefresh) : null],
      );
      return r.rowCount ?? 0;
    });
    try {
      await this.mail.send({
        to: row.email,
        kind: 'notification',
        token: '',
        subject: 'Your Barakah Partner Hub password was changed',
        text: `Hello ${row.name},\n\nThe password for your Barakah Partner Hub account was just changed, and you were signed out everywhere else.\n\nIf this was not you, contact Barakah Suite support straight away.\n${this.env.PARTNER_BASE_URL}`,
      });
    } catch (e) {
      this.log.error({ err: e }, 'could not send partner password-changed e-mail');
    }
    return { otherSessionsEnded: ended };
  }

  private ensureDb() {
    if (!this.db.enabled) {
      throw new DomainError(
        'PARTNER_HUB_UNAVAILABLE',
        503,
        'Partner Hub is not enabled on this server.',
      );
    }
  }

  private async loadProfile(tx: PTx, partnerId: string): Promise<PartnerPrincipal> {
    const { rows } = await tx.query<{
      id: string;
      name: string;
      email: string;
      phone: string | null;
      category: PartnerPrincipal['category'];
      organization_name: string | null;
      location_state: string | null;
      location_lga: string | null;
      community_id: string | null;
      location_city: string | null;
      referral_code: string;
      partner_referral_code: string | null;
      code_locked: boolean;
      commission_bps: number;
      status: PartnerPrincipal['status'];
      onboarding_stage: PartnerPrincipal['onboardingStage'];
      lifecycle_status: PartnerPrincipal['lifecycleStatus'];
      tier: PartnerPrincipal['tier'];
      is_certified: boolean;
      kyc_status: PartnerPrincipal['kycStatus'];
      kyc_notes: string | null;
      bank_name: string | null;
      bank_account_no: string | null;
      bank_account_name: string | null;
      payout_account_type: 'bank' | 'virtual';
      bank_verified: boolean;
      agreement_version: string | null;
      agreement_signed_at: string | null;
      training_completed_at: string | null;
      activated_at: string | null;
    }>(
      `SELECT id, name, email, phone, category, organization_name, location_state, location_lga, community_id, location_city,
              referral_code, partner_referral_code, code_locked, commission_bps, status,
              onboarding_stage, lifecycle_status, tier, is_certified, kyc_status, kyc_notes,
              bank_name, bank_account_no, bank_account_name, payout_account_type, bank_verified,
              agreement_version, agreement_signed_at::text, training_completed_at::text,
              activated_at::text
         FROM platform_agents
        WHERE id = $1`,
      [partnerId],
    );
    const r = rows[0];
    if (!r) throw new DomainError('NOT_FOUND', 404, 'Partner account not found.');
    return {
      id: r.id,
      name: r.name,
      email: r.email,
      phone: r.phone,
      category: r.category,
      organizationName: r.organization_name,
      locationState: r.location_state,
      locationLga: r.location_lga,
      communityId: r.community_id,
      locationCity: r.location_city,
      referralCode: r.referral_code,
      partnerReferralCode: r.partner_referral_code,
      codeLocked: r.code_locked,
      commissionBps: r.commission_bps,
      status: r.status,
      onboardingStage: r.onboarding_stage,
      lifecycleStatus: r.lifecycle_status,
      tier: r.tier,
      isCertified: r.is_certified,
      kycStatus: r.kyc_status,
      kycNotes: r.kyc_notes,
      bankName: r.bank_name,
      bankAccountNo: r.bank_account_no,
      bankAccountName: r.bank_account_name,
      payoutAccountType: r.payout_account_type,
      bankVerified: r.bank_verified,
      agreementVersion: r.agreement_version,
      agreementSignedAt: r.agreement_signed_at,
      trainingCompletedAt: r.training_completed_at,
      activatedAt: r.activated_at,
    };
  }

  private async issueSession(
    tx: PTx,
    partnerId: string,
    meta: { ua?: string; ip?: string },
  ): Promise<{
    accessToken: string;
    expiresIn: number;
    refreshToken: string;
    partner: PartnerPrincipal;
  }> {
    const rawRefresh = randomBytes(32).toString('base64url');
    const refreshHash = sha256Hex(rawRefresh);
    const expiresAt = new Date(Date.now() + PARTNER_REFRESH_TTL_SECONDS * 1000).toISOString();
    await tx.query(
      `INSERT INTO partner_sessions (partner_id, refresh_hash, user_agent, ip, expires_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [partnerId, refreshHash, meta.ua?.slice(0, 250) ?? null, meta.ip ?? null, expiresAt],
    );
    const { token, expiresIn } = await this.tokens.signAccess(partnerId);
    const partner = await this.loadProfile(tx, partnerId);
    return { accessToken: token, expiresIn, refreshToken: rawRefresh, partner };
  }

  async openCategories() {
    this.ensureDb();
    return this.db.tx(async (tx) => {
      const { rows } = await tx.query<{ key: string; label: string; description: string | null }>(
        `SELECT key, label, description FROM partner_categories WHERE is_active ORDER BY created_at, label`,
      );
      return { categories: rows };
    });
  }

  async apply(
    input: {
      name: string;
      email: string;
      password: string;
      phone?: string;
      category: string;
      organizationName?: string;
      locationState: string;
      locationLga: string;
      locationCity?: string;
      recruitedByCode?: string;
    },
    meta: { ua?: string; ip?: string },
  ) {
    this.ensureDb();
    const email = input.email.trim().toLowerCase();
    const issues = checkPasswordPolicy(input.password, email);
    if (issues.length > 0) {
      throw new DomainError(
        'WEAK_PASSWORD',
        400,
        'Choose a stronger password (at least 10 characters with letters and numbers).',
      );
    }

    const passwordHash = await hashPassword(input.password);
    const customerCode = slugCode(input.organizationName || input.name);
    const partnerCode = `PRT-${customerCode}`;

    return this.db.tx(async (tx) => {
      const open = await tx.query(`SELECT 1 FROM partner_categories WHERE key = $1 AND is_active`, [
        input.category,
      ]);
      if (!open.rowCount) {
        throw new DomainError(
          'VALIDATION_ERROR',
          400,
          'Choose one of the partner categories listed.',
        );
      }
      let recruitedByPartnerId: string | null = null;
      if (input.recruitedByCode?.trim()) {
        const recCode = input.recruitedByCode.trim().toUpperCase();
        const recRes = await tx.query<{ id: string; status: string; onboarding_stage: string }>(
          `SELECT id, status, onboarding_stage
             FROM platform_agents
            WHERE UPPER(partner_referral_code) = $1 OR UPPER(referral_code) = $1
            LIMIT 1`,
          [recCode],
        );
        const rec = recRes.rows[0];
        if (!rec || rec.status !== 'active' || rec.onboarding_stage !== 'active') {
          throw new DomainError(
            'INVALID_REFERRAL_CODE',
            400,
            'That partner recruitment code is not active or could not be found.',
          );
        }
        recruitedByPartnerId = rec.id;
      }

      try {
        const ins = await tx.query<{ id: string }>(
          `INSERT INTO platform_agents (
             name, email, phone, password_hash, category, organization_name,
             location_state, location_city, referral_code, partner_referral_code,
             commission_bps, status, onboarding_stage, kyc_status, recruited_by_partner_id, location_lga
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,1000,'active','applied','pending',$11,$12)
           RETURNING id`,
          [
            input.name.trim(),
            email,
            input.phone?.trim() || null,
            passwordHash,
            input.category,
            input.organizationName?.trim() || null,
            input.locationState?.trim() || null,
            input.locationCity?.trim() || null,
            customerCode,
            partnerCode,
            recruitedByPartnerId,
            input.locationLga,
          ],
        );
        const partnerId = ins.rows[0]!.id;

        await tx.query(
          `INSERT INTO partner_alerts (partner_id, kind, title, body)
           VALUES ($1, 'kyc', 'Welcome to Barakah Partner Hub', $2)`,
          [
            partnerId,
            'Complete your KYC details, sign the Partner Agreement, and finish onboarding training to activate your referral codes and links.',
          ],
        );

        return this.issueSession(tx, partnerId, meta);
      } catch (e) {
        if ((e as { code?: string }).code === '23505') {
          throw new DomainError(
            'CONFLICT',
            409,
            'A partner application with this email address already exists.',
          );
        }
        throw e;
      }
    });
  }

  async login(input: { email: string; password: string }, meta: { ua?: string; ip?: string }) {
    this.ensureDb();
    const email = input.email.trim().toLowerCase();
    // A wrong password must be counted even though the sign-in fails: the count is saved by letting the transaction
    // finish, and only then is the failure reported. (Throwing inside it would undo the count, so nothing ever locked.)
    const out = await this.db.tx(async (tx) => {
      const { rows } = await tx.query<{
        id: string;
        password_hash: string | null;
        status: string;
        lifecycle_status: string;
        failed_login_attempts: number;
        locked_until: Date | null;
      }>(
        `SELECT id, password_hash, status, lifecycle_status, failed_login_attempts, locked_until
           FROM platform_agents
          WHERE LOWER(email) = $1
          FOR UPDATE`,
        [email],
      );
      const user = rows[0];
      if (user?.locked_until && user.locked_until.getTime() > Date.now()) {
        throw new DomainError(
          'ACCOUNT_LOCKED',
          423,
          'Too many failed sign-in attempts. Try again in 15 minutes.',
        );
      }
      const ok = await verifyPassword(user?.password_hash ?? DUMMY_HASH, input.password);
      if (!user || !user.password_hash || !ok) {
        if (user) {
          const attempts = (user.failed_login_attempts ?? 0) + 1;
          const lockedUntil =
            attempts >= 5 ? new Date(Date.now() + 15 * 60 * 1000).toISOString() : null;
          await tx.query(
            `UPDATE platform_agents
                SET failed_login_attempts = $2,
                    locked_until = COALESCE($3::timestamptz, locked_until)
              WHERE id = $1`,
            [user.id, attempts, lockedUntil],
          );
        }
        return { failed: true as const };
      }
      if (user.status === 'suspended' || user.lifecycle_status === 'terminated') {
        throw new DomainError(
          'PARTNER_SUSPENDED',
          403,
          'Your partner account is suspended. Please contact Partner Support.',
        );
      }
      if (user.failed_login_attempts > 0 || user.locked_until) {
        await tx.query(
          `UPDATE platform_agents SET failed_login_attempts = 0, locked_until = NULL WHERE id = $1`,
          [user.id],
        );
      }
      return { session: await this.issueSession(tx, user.id, meta) };
    });
    if ('failed' in out)
      throw new DomainError('INVALID_CREDENTIALS', 401, 'Invalid email or password.');
    return out.session;
  }

  async refresh(rawRefresh: string | undefined, meta: { ua?: string; ip?: string }) {
    this.ensureDb();
    if (!rawRefresh) throw new DomainError('UNAUTHENTICATED', 401, 'No active session.');
    const hash = sha256Hex(rawRefresh);
    return this.db.tx(async (tx) => {
      const { rows } = await tx.query<{
        id: string;
        partner_id: string;
        revoked_at: Date | null;
        expires_at: Date;
        status: string;
        lifecycle_status: string;
      }>(
        `SELECT s.id, s.partner_id, s.revoked_at, s.expires_at, a.status, a.lifecycle_status
           FROM partner_sessions s
           JOIN platform_agents a ON a.id = s.partner_id
          WHERE s.refresh_hash = $1
          FOR UPDATE OF s`,
        [hash],
      );
      const sess = rows[0];
      if (!sess) throw new DomainError('UNAUTHENTICATED', 401, 'Session expired.');
      // Refresh-token reuse detection: a rotated/revoked token presented again indicates theft.
      // Revoke all active sessions for this partner immediately.
      if (sess.revoked_at !== null) {
        await tx.query(
          `UPDATE partner_sessions SET revoked_at = now()
            WHERE partner_id = $1 AND revoked_at IS NULL`,
          [sess.partner_id],
        );
        throw new DomainError(
          'UNAUTHENTICATED',
          401,
          'Session invalidated for security. Please sign in again.',
        );
      }
      if (sess.expires_at.getTime() <= Date.now()) {
        throw new DomainError('UNAUTHENTICATED', 401, 'Session expired.');
      }
      if (sess.status === 'suspended' || sess.lifecycle_status === 'terminated') {
        throw new DomainError('PARTNER_SUSPENDED', 403, 'Partner account suspended.');
      }
      await tx.query(`UPDATE partner_sessions SET revoked_at = now() WHERE id = $1`, [sess.id]);
      return this.issueSession(tx, sess.partner_id, meta);
    });
  }

  /**
   * Sends a password reset link. The answer never says whether the address has an account, so the form cannot be
   * used to find out who is a partner. A new link cancels any earlier one.
   */
  async forgotPassword(emailInput: string): Promise<void> {
    this.ensureDb();
    const email = emailInput.trim().toLowerCase();
    const token = randomBytes(32).toString('base64url');
    const partner = await this.db.tx(async (tx) => {
      const p = (
        await tx.query<{
          id: string;
          name: string;
          email: string;
          status: string;
          lifecycle_status: string;
        }>(
          `SELECT id, name, email, status, lifecycle_status FROM platform_agents WHERE LOWER(email) = $1`,
          [email],
        )
      ).rows[0];
      if (!p || p.status === 'suspended' || p.lifecycle_status === 'terminated') return null;
      await tx.query(
        `UPDATE partner_password_resets SET used_at = now() WHERE partner_id = $1 AND used_at IS NULL`,
        [p.id],
      );
      await tx.query(
        `INSERT INTO partner_password_resets (partner_id, token_hash, expires_at)
         VALUES ($1, $2, now() + make_interval(mins => $3))`,
        [p.id, sha256Hex(token), PARTNER_RESET_MINUTES],
      );
      return p;
    });
    if (!partner) return;
    const link = `${this.env.PARTNER_BASE_URL.replace(/\/$/, '')}/reset-password?token=${token}`;
    try {
      await this.mail.send({
        to: partner.email,
        kind: 'reset_password',
        token,
        subject: 'Reset your Barakah Partner Hub password',
        text: `Hello ${partner.name},\n\nReset your Partner Hub password:\n${link}\n\nThe link works once and expires in ${PARTNER_RESET_MINUTES} minutes. If you did not ask for this, ignore this message: your password stays as it is.`,
      });
    } catch (e) {
      this.log.error({ err: e }, 'could not send partner reset e-mail');
    }
  }

  /** Sets a new password from a reset link. Every session is signed out, and the account is unlocked. */
  async resetPassword(token: string, password: string): Promise<void> {
    this.ensureDb();
    const found = await this.db.tx(
      async (tx) =>
        (
          await tx.query<{ id: string; partner_id: string; email: string }>(
            `SELECT r.id, r.partner_id, a.email
               FROM partner_password_resets r JOIN platform_agents a ON a.id = r.partner_id
              WHERE r.token_hash = $1 AND r.used_at IS NULL AND r.expires_at > now()`,
            [sha256Hex(token)],
          )
        ).rows[0],
    );
    if (!found)
      throw new DomainError(
        'TOKEN_INVALID',
        400,
        'This link has expired or was already used. Ask for a new one.',
      );
    const issues = checkPasswordPolicy(password, found.email);
    if (issues.length)
      throw new DomainError(
        'WEAK_PASSWORD',
        422,
        'Choose a stronger password',
        issues.map((i) => ({ path: 'password', message: i, code: i })),
      );
    const hash = await hashPassword(password);
    await this.db.tx(async (tx) => {
      // claimed in the same transaction as the change, so a link raced from two tabs works only once
      const claimed = await tx.query(
        `UPDATE partner_password_resets SET used_at = now()
          WHERE id = $1 AND used_at IS NULL AND expires_at > now() RETURNING id`,
        [found.id],
      );
      if (!claimed.rowCount)
        throw new DomainError(
          'TOKEN_INVALID',
          400,
          'This link has expired or was already used. Ask for a new one.',
        );
      await tx.query(
        `UPDATE platform_agents
            SET password_hash = $2, failed_login_attempts = 0, locked_until = NULL, updated_at = now()
          WHERE id = $1`,
        [found.partner_id, hash],
      );
      await tx.query(
        `UPDATE partner_password_resets SET used_at = now() WHERE partner_id = $1 AND used_at IS NULL`,
        [found.partner_id],
      );
      await tx.query(
        `UPDATE partner_sessions SET revoked_at = now() WHERE partner_id = $1 AND revoked_at IS NULL`,
        [found.partner_id],
      );
    });
  }

  async logout(rawRefresh: string | undefined): Promise<void> {
    if (!this.db.enabled || !rawRefresh) return;
    const hash = sha256Hex(rawRefresh);
    await this.db.tx(async (tx) => {
      await tx.query(`UPDATE partner_sessions SET revoked_at = now() WHERE refresh_hash = $1`, [
        hash,
      ]);
    });
  }
}
