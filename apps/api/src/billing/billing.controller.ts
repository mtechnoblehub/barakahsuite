import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Inject,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import {
  AllowWhenPaused,
  AllowWhenReadOnly,
  RequirePermission,
  TenantMember,
} from '../access/require.decorators.js';
import { DomainError } from '../common/domain-error.js';
import { Public } from '../common/public.decorator.js';
import { currentContext } from '../common/request-context.js';
import { ZodValidationPipe } from '../common/zod.pipe.js';
import { RateLimit } from '../security/rate-limit.decorator.js';
import { BillingService, type BillingActor } from './billing.service.js';
import { FreeTierQuotaService } from './free-tier-quota.service.js';

const resetFreeTierSchema = z.object({ confirm: z.string().trim().min(1).max(20) }).strict();
const trackUpgradePromptSchema = z
  .object({
    area: z.string().trim().min(2).max(60),
    eventType: z.enum(['impression', 'click', 'conversion']),
    planKey: z.string().trim().max(60).optional(),
  })
  .strict();

const checkoutSchema = z
  .object({
    planKey: z.string().min(1).max(60),
    period: z.enum(['monthly', 'yearly']),
    promoCode: z.string().trim().min(3).max(40).optional(),
  })
  .strict();
const promoCheckSchema = z
  .object({
    code: z.string().trim().min(3).max(40),
    planKey: z.string().min(1).max(60),
    period: z.enum(['monthly', 'yearly']),
  })
  .strict();
const uuid = new ParseUUIDPipe();

function actor(): BillingActor {
  const c = currentContext();
  if (!c?.tenantId || !c.userId) throw new DomainError('UNAUTHENTICATED', 401, 'Sign in first');
  return { userId: c.userId, tenantId: c.tenantId };
}

@Controller('billing')
@AllowWhenPaused()
export class BillingController {
  constructor(
    @Inject(BillingService) private readonly billing: BillingService,
    @Inject(FreeTierQuotaService) private readonly freeQuota: FreeTierQuotaService,
  ) {}

  @Get('plans')
  @Public()
  plans() {
    return this.billing.listPlans();
  }

  @Get('subscription')
  @AllowWhenReadOnly()
  @RequirePermission('billing:subscription:read')
  subscription() {
    return this.billing.getSubscription(actor().tenantId);
  }

  @Get('plan-change-impact')
  @AllowWhenReadOnly()
  @RequirePermission('billing:subscription:read')
  planChangeImpact(@Query('planKey') planKey: string) {
    if (!planKey?.trim()) throw new DomainError('VALIDATION_ERROR', 400, 'planKey is required');
    return this.billing.getPlanChangeImpact(actor().tenantId, planKey.trim());
  }

  /** What a promo code would do to a plan's price, before paying. */
  @Post('promo/check')
  @HttpCode(200)
  @AllowWhenReadOnly()
  @RequirePermission('billing:subscription:create')
  @RateLimit({ name: 'billing-promo-check', limit: 30, windowSeconds: 600, by: 'ip' })
  checkPromo(@Body(new ZodValidationPipe(promoCheckSchema)) b: z.infer<typeof promoCheckSchema>) {
    return this.billing.checkPromo(actor().tenantId, b);
  }

  @Post('checkout')
  @HttpCode(200)
  @AllowWhenReadOnly()
  @RequirePermission('billing:subscription:create')
  @RateLimit({ name: 'billing-checkout', limit: 30, windowSeconds: 3600, by: 'ip' })
  checkout(
    @Body(new ZodValidationPipe(checkoutSchema)) b: z.infer<typeof checkoutSchema>,
    @Headers('idempotency-key') key?: string,
  ) {
    if (key !== undefined && !/^[A-Za-z0-9_-]{8,100}$/.test(key))
      throw new DomainError(
        'INVALID_IDEMPOTENCY_KEY',
        400,
        'Idempotency-Key must be 8-100 letters, digits, - or _',
      );
    return this.billing.checkout(actor(), b, key);
  }

  @Post('cancel')
  @HttpCode(204)
  @AllowWhenReadOnly()
  @RequirePermission('billing:subscription:edit')
  async cancel() {
    await this.billing.cancel(actor());
  }

  @Post('resume')
  @HttpCode(204)
  @AllowWhenReadOnly()
  @RequirePermission('billing:subscription:edit')
  async resume() {
    await this.billing.resume(actor());
  }

  @Get('invoices')
  @AllowWhenReadOnly()
  @RequirePermission('billing:subscription:read')
  invoices() {
    return this.billing.listInvoices(actor().tenantId);
  }

  @Get('invoices/:id')
  @AllowWhenReadOnly()
  @RequirePermission('billing:subscription:read')
  invoice(@Param('id', uuid) id: string) {
    return this.billing.getInvoice(actor().tenantId, id);
  }

  @Get('free-tier/quota')
  @AllowWhenReadOnly()
  @RequirePermission('billing:subscription:read')
  freeTierQuota() {
    return this.freeQuota.getQuotaWithHistory(actor().tenantId);
  }

  @Post('free-tier/reset')
  @HttpCode(200)
  @AllowWhenReadOnly()
  @RequirePermission('billing:subscription:edit')
  @RateLimit({ name: 'free-tier-reset', limit: 5, windowSeconds: 3600, by: 'ip' })
  resetFreeTier(
    @Body(new ZodValidationPipe(resetFreeTierSchema)) body: z.infer<typeof resetFreeTierSchema>,
  ) {
    return this.freeQuota.resetFreeTierData(actor(), body.confirm);
  }

  @Post('upgrade-prompts/track')
  @HttpCode(200)
  @AllowWhenReadOnly()
  @TenantMember()
  @RateLimit({ name: 'upgrade-prompt-track', limit: 120, windowSeconds: 3600, by: 'ip' })
  trackUpgradePrompt(
    @Body(new ZodValidationPipe(trackUpgradePromptSchema))
    body: z.infer<typeof trackUpgradePromptSchema>,
  ) {
    return this.freeQuota.trackUpgradePrompt(actor(), body);
  }
}

@Controller('webhooks')
export class WebhooksController {
  constructor(
    @Inject(BillingService) private readonly billing: BillingService,
    @Inject(FreeTierQuotaService) private readonly freeQuota: FreeTierQuotaService,
  ) {}

  @Post('paystack')
  @HttpCode(200)
  @Public()
  @RateLimit({ name: 'webhook-paystack', limit: 600, windowSeconds: 60, by: 'ip' })
  paystack(
    @Req() req: Request & { rawBody?: Buffer },
    @Headers('x-paystack-signature') signature: string | undefined,
    @Body() body: unknown,
  ) {
    return this.billing.handleWebhook(req.rawBody ?? Buffer.alloc(0), signature, body);
  }
}
