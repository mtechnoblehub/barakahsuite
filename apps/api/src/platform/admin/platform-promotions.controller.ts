import {
  Body,
  Controller,
  Get,
  Inject,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { z } from 'zod';
import { normaliseCode } from '../../billing/promo.js';
import { DomainError } from '../../common/domain-error.js';
import { Public } from '../../common/public.decorator.js';
import { ZodValidationPipe } from '../../common/zod.pipe.js';
import { PlatformAuditService } from './platform-audit.service.js';
import { PlatformDbService, type PTx } from './platform-db.service.js';
import { PlatformGuard, type StaffRequest } from './platform.guard.js';
import { staffCan } from './staff-permissions.js';

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const fields = {
  code: z
    .string()
    .trim()
    .min(3)
    .max(32)
    .transform(normaliseCode)
    .pipe(z.string().regex(/^[A-Z0-9][A-Z0-9_-]{2,31}$/, 'Letters, numbers, - and _ only')),
  name: z.string().trim().min(2).max(120),
  description: z.string().trim().max(500).nullable().optional(),
  kind: z.enum(['percent', 'amount', 'free_time']),
  /** percent off, 0.01 to 100 */
  percent: z.number().min(0.01).max(100).optional(),
  amountKobo: z
    .string()
    .regex(/^\d{1,13}$/)
    .optional(),
  bonusMonths: z.number().int().min(0).max(24),
  bonusDays: z.number().int().min(0).max(366),
  planKeys: z.array(z.string().trim().min(1).max(60)).max(50),
  periods: z.array(z.enum(['monthly', 'yearly'])).max(2),
  audience: z.enum(['everyone', 'new', 'existing']),
  /** first and last day the code works, Lagos calendar */
  startsOn: day.nullable().optional(),
  endsOn: day.nullable().optional(),
  maxRedemptions: z.number().int().min(1).max(1_000_000).nullable().optional(),
  perBusinessLimit: z.number().int().min(1).max(100),
  partnerId: z.string().uuid().nullable().optional(),
};
// creating fills in the usual choices; editing changes only what is sent (no defaults, or an edit would reset them)
const createBody = z
  .object({
    ...fields,
    bonusMonths: fields.bonusMonths.default(0),
    bonusDays: fields.bonusDays.default(0),
    planKeys: fields.planKeys.default([]),
    periods: fields.periods.default([]),
    audience: fields.audience.default('everyone'),
    perBusinessLimit: fields.perBusinessLimit.default(1),
  })
  .strict();
const updateBody = z
  .object({
    ...Object.fromEntries(
      Object.entries(fields).map(([k, v]) => [k, (v as z.ZodTypeAny).optional()]),
    ),
    status: z.enum(['draft', 'active', 'inactive']).optional(),
  })
  .strict();

type Create = z.infer<typeof createBody>;

const startOf = (d?: string | null) => (d ? new Date(`${d}T00:00:00+01:00`).toISOString() : null);
const endOf = (d?: string | null) => (d ? new Date(`${d}T23:59:59.999+01:00`).toISOString() : null);

const need = (req: StaffRequest, write: boolean) => {
  const ok = write
    ? staffCan(req.staff!.role, 'plans:manage', req.staff!.permissions)
    : staffCan(req.staff!.role, 'plans:manage', req.staff!.permissions) ||
      staffCan(req.staff!.role, 'finance:read', req.staff!.permissions);
  if (!ok) throw new DomainError('FORBIDDEN', 403, 'Your role cannot manage promotions.');
};

/** Checks what a promotion offers makes sense, whatever was sent. */
function checkOffer(p: {
  kind: string;
  percent?: number | null;
  amountKobo?: string | null;
  bonusMonths?: number;
  bonusDays?: number;
  startsOn?: string | null;
  endsOn?: string | null;
}) {
  const bad = (m: string, path: string) =>
    new DomainError('VALIDATION_FAILED', 422, m, [{ path, message: m, code: 'invalid' }]);
  if (p.kind === 'percent' && !p.percent) throw bad('Give the percentage off', 'percent');
  if (p.kind === 'amount' && !p.amountKobo) throw bad('Give the amount off', 'amountKobo');
  if (p.kind === 'free_time' && !p.bonusMonths && !p.bonusDays)
    throw bad('Give the free months or days', 'bonusMonths');
  if (p.startsOn && p.endsOn && p.endsOn < p.startsOn)
    throw bad('The last day must not be before the first', 'endsOn');
}

/** Promotions: promo codes, their campaigns and how they performed (Admin Console, Promotions). */
@Public()
@UseGuards(PlatformGuard)
@Controller('admin/promotions')
export class PlatformPromotionsController {
  constructor(
    @Inject(PlatformDbService) private readonly db: PlatformDbService,
    @Inject(PlatformAuditService) private readonly audit: PlatformAuditService,
  ) {}

  private async partnerCode(tx: PTx, partnerId?: string | null) {
    if (!partnerId) return null;
    const p = (
      await tx.query<{ referral_code: string; name: string }>(
        `SELECT referral_code, name FROM platform_agents WHERE id = $1`,
        [partnerId],
      )
    ).rows[0];
    if (!p?.referral_code)
      throw new DomainError('PARTNER_NOT_FOUND', 422, 'That partner was not found.');
    return p;
  }

  @Get()
  async list(@Req() req: StaffRequest) {
    need(req, false);
    return this.db.tx(async (tx) => {
      const rows = (
        await tx.query(
          `SELECT c.*, a.name AS partner_name,
                  COALESCE(st.uses, 0)::int AS uses, COALESCE(st.businesses, 0)::int AS businesses,
                  COALESCE(st.revenue, 0)::text AS revenue, COALESCE(st.discount, 0)::text AS discount
             FROM promo_codes c
             LEFT JOIN platform_agents a ON a.id = c.partner_id
             LEFT JOIN LATERAL (
               SELECT count(*) AS uses, count(DISTINCT r.tenant_id) AS businesses,
                      sum(i.total) AS revenue, sum(r.discount_kobo) AS discount
                 FROM promo_redemptions r JOIN billing_invoices i ON i.id = r.invoice_id
                WHERE r.promo_id = c.id AND r.status = 'applied'
             ) st ON true
            ORDER BY c.status = 'active' DESC, c.created_at DESC`,
        )
      ).rows;
      const partners = (
        await tx.query(
          `SELECT id, name, referral_code FROM platform_agents
            WHERE status = 'active' AND referral_code IS NOT NULL ORDER BY name LIMIT 500`,
        )
      ).rows;
      return {
        promotions: rows.map((r) => ({
          id: r.id,
          code: r.code,
          name: r.name,
          description: r.description,
          kind: r.kind,
          percent: r.percent_bps === null ? null : r.percent_bps / 100,
          amountKobo: r.amount_kobo === null ? null : String(r.amount_kobo),
          bonusMonths: r.bonus_months,
          bonusDays: r.bonus_days,
          planKeys: r.plan_keys,
          periods: r.periods,
          audience: r.audience,
          startsAt: r.starts_at,
          endsAt: r.ends_at,
          maxRedemptions: r.max_redemptions,
          perBusinessLimit: r.per_business_limit,
          redeemedCount: r.redeemed_count,
          partnerId: r.partner_id,
          partnerName: r.partner_name,
          status: r.status,
          createdAt: r.created_at,
          uses: r.uses,
          businesses: r.businesses,
          revenue: r.revenue,
          discountGiven: r.discount,
        })),
        partners: partners.map((p) => ({ id: p.id, name: p.name, code: p.referral_code })),
      };
    });
  }

  /** Who used a code, newest first. */
  @Get(':id/redemptions')
  async redemptions(@Req() req: StaffRequest, @Param('id', new ParseUUIDPipe()) id: string) {
    need(req, false);
    return this.db.tx(async (tx) => ({
      redemptions: (
        await tx.query(
          `SELECT r.status, r.list_amount::text, r.discount_kobo::text AS discount, r.bonus_months, r.bonus_days,
                  r.created_at, r.applied_at, t.id AS tenant_id, t.name AS business,
                  i.number AS invoice, i.total::text AS paid, i.status AS invoice_status
             FROM promo_redemptions r
             JOIN tenants t ON t.id = r.tenant_id
             JOIN billing_invoices i ON i.id = r.invoice_id
            WHERE r.promo_id = $1
            ORDER BY r.created_at DESC
            LIMIT 500`,
          [id],
        )
      ).rows,
    }));
  }

  @Post()
  async create(@Req() req: StaffRequest, @Body(new ZodValidationPipe(createBody)) b: Create) {
    need(req, true);
    checkOffer(b);
    return this.db.tx(async (tx) => {
      if ((await tx.query(`SELECT 1 FROM promo_codes WHERE code = $1`, [b.code])).rowCount)
        throw new DomainError('PROMO_CODE_TAKEN', 409, `The code ${b.code} is already in use.`, [
          { path: 'code', message: 'Already in use', code: 'TAKEN' },
        ]);
      const partner = await this.partnerCode(tx, b.partnerId);
      const id = (
        await tx.query<{ id: string }>(
          `INSERT INTO promo_codes (code, name, description, kind, percent_bps, amount_kobo, bonus_months, bonus_days,
                                    plan_keys, periods, audience, starts_at, ends_at, max_redemptions,
                                    per_business_limit, partner_id, partner_code, created_by, updated_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$18) RETURNING id`,
          [
            b.code,
            b.name,
            b.description ?? null,
            b.kind,
            b.kind === 'percent' ? Math.round(b.percent! * 100) : null,
            b.kind === 'amount' ? b.amountKobo : null,
            b.bonusMonths,
            b.bonusDays,
            b.planKeys,
            b.periods,
            b.audience,
            startOf(b.startsOn),
            endOf(b.endsOn),
            b.maxRedemptions ?? null,
            b.perBusinessLimit,
            b.partnerId ?? null,
            partner?.referral_code ?? null,
            req.staff!.id,
          ],
        )
      ).rows[0]!.id;
      await this.audit.record(tx, req.staff!, {
        action: 'promotion.created',
        entityType: 'promotion',
        entityId: id,
        summary: `Created promo code ${b.code} (${b.name})${partner ? ` for partner ${partner.name}` : ''}, as a draft`,
        ip: req.ip,
      });
      return { id };
    });
  }

  /** Edits a promotion, and publishes (active), pauses (inactive) or drafts it. */
  @Patch(':id')
  async update(
    @Req() req: StaffRequest,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodValidationPipe(updateBody)) raw: z.infer<typeof updateBody>,
  ) {
    need(req, true);
    const b = raw as Partial<Create> & { status?: 'draft' | 'active' | 'inactive' };
    return this.db.tx(async (tx) => {
      const cur = (await tx.query(`SELECT * FROM promo_codes WHERE id = $1 FOR UPDATE`, [id]))
        .rows[0];
      if (!cur) throw new DomainError('NOT_FOUND', 404, 'That promotion was not found.');
      const next = {
        kind: b.kind ?? cur.kind,
        percent: b.percent ?? (cur.percent_bps === null ? null : cur.percent_bps / 100),
        amountKobo: b.amountKobo ?? (cur.amount_kobo === null ? null : String(cur.amount_kobo)),
        bonusMonths: b.bonusMonths ?? cur.bonus_months,
        bonusDays: b.bonusDays ?? cur.bonus_days,
        startsOn: b.startsOn,
        endsOn: b.endsOn,
      };
      checkOffer(next);
      if (b.code && b.code !== cur.code) {
        if (cur.redeemed_count > 0)
          throw new DomainError(
            'PROMO_CODE_LOCKED',
            409,
            'This code has been used, so it cannot be renamed. Create a new code instead.',
          );
        if ((await tx.query(`SELECT 1 FROM promo_codes WHERE code = $1`, [b.code])).rowCount)
          throw new DomainError('PROMO_CODE_TAKEN', 409, `The code ${b.code} is already in use.`);
      }
      const partner =
        b.partnerId !== undefined ? await this.partnerCode(tx, b.partnerId) : undefined;
      await tx.query(
        `UPDATE promo_codes SET
            code = COALESCE($2, code), name = COALESCE($3, name),
            description = CASE WHEN $4::boolean THEN $5 ELSE description END,
            kind = $6, percent_bps = $7, amount_kobo = $8, bonus_months = $9, bonus_days = $10,
            plan_keys = COALESCE($11, plan_keys), periods = COALESCE($12, periods),
            audience = COALESCE($13, audience),
            starts_at = CASE WHEN $14::boolean THEN $15::timestamptz ELSE starts_at END,
            ends_at = CASE WHEN $16::boolean THEN $17::timestamptz ELSE ends_at END,
            max_redemptions = CASE WHEN $18::boolean THEN $19 ELSE max_redemptions END,
            per_business_limit = COALESCE($20, per_business_limit),
            partner_id = CASE WHEN $21::boolean THEN $22::uuid ELSE partner_id END,
            partner_code = CASE WHEN $21::boolean THEN $23 ELSE partner_code END,
            status = COALESCE($24, status),
            updated_by = $25, updated_at = now()
          WHERE id = $1`,
        [
          id,
          b.code ?? null,
          b.name ?? null,
          b.description !== undefined,
          b.description ?? null,
          next.kind,
          next.kind === 'percent' ? Math.round(Number(next.percent) * 100) : null,
          next.kind === 'amount' ? next.amountKobo : null,
          next.bonusMonths,
          next.bonusDays,
          b.planKeys ?? null,
          b.periods ?? null,
          b.audience ?? null,
          b.startsOn !== undefined,
          startOf(b.startsOn),
          b.endsOn !== undefined,
          endOf(b.endsOn),
          b.maxRedemptions !== undefined,
          b.maxRedemptions ?? null,
          b.perBusinessLimit ?? null,
          b.partnerId !== undefined,
          b.partnerId ?? null,
          partner?.referral_code ?? null,
          b.status ?? null,
          req.staff!.id,
        ],
      );
      const what =
        b.status && b.status !== cur.status
          ? b.status === 'active'
            ? `Published promo code ${b.code ?? cur.code}`
            : b.status === 'inactive'
              ? `Deactivated promo code ${b.code ?? cur.code}`
              : `Moved promo code ${b.code ?? cur.code} back to draft`
          : `Edited promo code ${b.code ?? cur.code}`;
      await this.audit.record(tx, req.staff!, {
        action: 'promotion.updated',
        entityType: 'promotion',
        entityId: id,
        summary: what,
        ip: req.ip,
      });
      return { id };
    });
  }
}
