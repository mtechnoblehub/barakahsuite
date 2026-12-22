import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { z } from 'zod';
import { DomainError } from '../../common/domain-error.js';
import { Public } from '../../common/public.decorator.js';
import { ZodValidationPipe } from '../../common/zod.pipe.js';
import { RateLimit } from '../../security/rate-limit.decorator.js';
import { PlatformActionsService } from './platform-actions.service.js';
import { PlatformAuditService } from './platform-audit.service.js';
import { PlatformDbService, type PTx } from './platform-db.service.js';
import { PlatformGuard, type StaffRequest } from './platform.guard.js';
import { need } from './staff-permissions.js';

/** At most this many businesses in one go, so a request always finishes. */
const MAX_AT_ONCE = 5000;

const reason = z.string().trim().min(5).max(500);
const amount = {
  days: z.number().int().min(1).max(366).optional(),
  months: z.number().int().min(1).max(12).optional(),
};
const oneAmount = (b: { days?: number; months?: number }) =>
  (b.days === undefined) !== (b.months === undefined);
const bulkBody = z
  .object({ ids: z.array(z.string().uuid()).min(1).max(500), ...amount, reason })
  .strict()
  .refine(oneAmount, { message: 'Give either days or months', path: ['days'] });
const audience = z.enum(['paying', 'trialing', 'all']);
const allBody = z
  .object({
    audience,
    ...amount,
    reason,
    /** the number of businesses the person saw before confirming: stops a surprise if it has changed */
    confirmCount: z.number().int().min(0),
  })
  .strict()
  .refine(oneAmount, { message: 'Give either days or months', path: ['days'] });

/**
 * The businesses free time can go to: not closed, not on the free plan (which never runs out), and paying (active
 * or in their grace days), on a trial, or both.
 */
async function eligible(tx: PTx, who: z.infer<typeof audience>): Promise<string[]> {
  const statuses =
    who === 'paying'
      ? ['active', 'past_due']
      : who === 'trialing'
        ? ['trialing']
        : ['active', 'past_due', 'trialing'];
  return (
    await tx.query<{ id: string }>(
      `SELECT t.id FROM tenants t
         JOIN subscriptions s ON s.tenant_id = t.id
         JOIN plan_versions pv ON pv.id = s.plan_version_id
         JOIN plans p ON p.id = pv.plan_id
        WHERE t.status NOT IN ('closed', 'deleted') AND p.tier <> 'free' AND s.status = ANY($1)
        ORDER BY t.created_at
        LIMIT ${MAX_AT_ONCE + 1}`,
      [statuses],
    )
  ).rows.map((r) => r.id);
}

/**
 * Free time for many businesses at once: the ticked ones, or everyone eligible (for example after downtime). Each
 * business gets exactly what Give free time gives one business (its period extended from where it ends, an e-mail
 * to its owner and a line in the staff record), and one more line records the whole action.
 */
@Public()
@UseGuards(PlatformGuard)
@Controller('admin')
export class PlatformFreeTimeController {
  constructor(
    @Inject(PlatformDbService) private readonly db: PlatformDbService,
    @Inject(PlatformAuditService) private readonly audit: PlatformAuditService,
    @Inject(PlatformActionsService) private readonly act: PlatformActionsService,
  ) {}

  private async giveMany(
    req: StaffRequest,
    ids: string[],
    b: { days?: number; months?: number; reason: string },
    summary: string,
  ) {
    const grant = b.months !== undefined ? { months: b.months } : { days: b.days! };
    let given = 0;
    const failed: Array<{ id: string; error: string }> = [];
    for (const id of ids) {
      try {
        await this.act.grantFreePeriod(req.staff!, id, grant, b.reason, req.ip);
        given++;
      } catch (e) {
        failed.push({ id, error: e instanceof Error ? e.message : String(e) });
      }
    }
    const howMuch =
      b.months !== undefined
        ? `${b.months} month${b.months === 1 ? '' : 's'}`
        : `${b.days} day${b.days === 1 ? '' : 's'}`;
    await this.db.tx((tx) =>
      this.audit.record(tx, req.staff!, {
        action: 'free_time.bulk_granted',
        entityType: 'company',
        summary: `${summary}: gave ${howMuch} of free time to ${given} business${given === 1 ? '' : 'es'}${
          failed.length ? ` (${failed.length} could not be given it)` : ''
        }. Reason: ${b.reason}`,
        ip: req.ip,
      }),
    );
    return { given, failed };
  }

  @Post('companies-bulk/free-time')
  @HttpCode(200)
  @RateLimit({ name: 'admin-bulk-free-time', limit: 20, windowSeconds: 3600, by: 'ip' })
  bulk(
    @Req() req: StaffRequest,
    @Body(new ZodValidationPipe(bulkBody)) b: z.infer<typeof bulkBody>,
  ) {
    need(req.staff!, 'subscriptions:manage');
    return this.giveMany(req, [...new Set(b.ids)], b, 'Free time for ticked businesses');
  }

  /** How many businesses free time for everyone would reach, before confirming. */
  @Get('companies/free-time-all/preview')
  async preview(
    @Req() req: StaffRequest,
    @Query(new ZodValidationPipe(z.object({ audience }).strict()))
    q: { audience: 'paying' | 'trialing' | 'all' },
  ) {
    need(req.staff!, 'subscriptions:manage');
    const ids = await this.db.tx((tx) => eligible(tx, q.audience));
    return { count: Math.min(ids.length, MAX_AT_ONCE), tooMany: ids.length > MAX_AT_ONCE };
  }

  @Post('companies/free-time-all')
  @HttpCode(200)
  @RateLimit({ name: 'admin-free-time-all', limit: 5, windowSeconds: 3600, by: 'ip' })
  async all(
    @Req() req: StaffRequest,
    @Body(new ZodValidationPipe(allBody)) b: z.infer<typeof allBody>,
  ) {
    need(req.staff!, 'subscriptions:manage');
    const ids = await this.db.tx((tx) => eligible(tx, b.audience));
    if (ids.length > MAX_AT_ONCE)
      throw new DomainError(
        'TOO_MANY',
        422,
        `More than ${MAX_AT_ONCE} businesses would be affected. Choose a narrower group.`,
      );
    if (ids.length !== b.confirmCount)
      throw new DomainError(
        'COUNT_CHANGED',
        409,
        `The number of businesses has changed from ${b.confirmCount} to ${ids.length}. Check and confirm again.`,
      );
    const who = {
      paying: 'paying businesses',
      trialing: 'businesses on a trial',
      all: 'all paying and trial businesses',
    }[b.audience];
    return this.giveMany(req, ids, b, `Free time for ${who}`);
  }
}
