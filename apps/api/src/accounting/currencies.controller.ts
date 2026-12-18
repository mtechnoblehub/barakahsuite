import { Body, Controller, Delete, Get, Inject, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { z } from 'zod';
import { AllowWhenReadOnly, RequirePermission } from '../access/require.decorators.js';
import { DomainError } from '../common/domain-error.js';
import { currentContext } from '../common/request-context.js';
import { ZodValidationPipe } from '../common/zod.pipe.js';
import { CurrenciesService } from './currencies.service.js';

const uuid = new ParseUUIDPipe();

const upsertRateSchema = z
  .object({
    currencyCode: z.string().trim().length(3),
    rateToNgn: z.coerce.number().positive().max(1_000_000),
    effectiveDate: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional(),
    notes: z.string().trim().max(240).optional(),
  })
  .strict();

function actor() {
  const c = currentContext();
  if (!c?.tenantId || !c.userId) throw new DomainError('UNAUTHENTICATED', 401, 'Sign in first');
  return { tenantId: c.tenantId, userId: c.userId };
}

@Controller('accounting/currencies')
export class CurrenciesController {
  constructor(@Inject(CurrenciesService) private readonly svc: CurrenciesService) {}

  @Get()
  @AllowWhenReadOnly()
  @RequirePermission('org:settings:read')
  list() {
    return this.svc.list(actor().tenantId);
  }

  @Post('sync-live')
  @RequirePermission('org:settings:edit')
  syncLive() {
    return this.svc.syncLiveRates(actor());
  }

  @Post('rates')
  @RequirePermission('org:settings:edit')
  upsertRate(
    @Body(new ZodValidationPipe(upsertRateSchema)) body: z.infer<typeof upsertRateSchema>,
  ) {
    return this.svc.upsertRate(actor(), body);
  }

  @Delete('rates/:id')
  @RequirePermission('org:settings:edit')
  deleteRate(@Param('id', uuid) id: string) {
    return this.svc.deleteRate(actor(), id);
  }
}
