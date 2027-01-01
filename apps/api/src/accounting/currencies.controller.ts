import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
} from '@nestjs/common';
import { cancelSchema, revaluationSchema } from '@barakah/contracts';
import { z } from 'zod';
import {
  AllowWhenReadOnly,
  RequireModule,
  RequirePermission,
} from '../access/require.decorators.js';
import { DomainError } from '../common/domain-error.js';
import { currentContext } from '../common/request-context.js';
import { ZodValidationPipe } from '../common/zod.pipe.js';
import { CurrenciesService } from './currencies.service.js';
import { RevaluationService } from './revaluation.service.js';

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

const balancesQuery = revaluationSchema.pick({ asOf: true }).partial();

function actor() {
  const c = currentContext();
  if (!c?.tenantId || !c.userId) throw new DomainError('UNAUTHENTICATED', 401, 'Sign in first');
  return { tenantId: c.tenantId, userId: c.userId };
}

@Controller('accounting/currencies')
export class CurrenciesController {
  constructor(
    @Inject(CurrenciesService) private readonly svc: CurrenciesService,
    @Inject(RevaluationService) private readonly revaluation: RevaluationService,
  ) {}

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

  @Get('fx-report')
  @RequireModule('accounting')
  @RequirePermission('reports:report:read')
  fxReport() {
    return this.svc.fxReport(actor().tenantId);
  }

  // ---- money held and owed in other currencies
  @Get('balances')
  @RequireModule('accounting')
  @RequirePermission('accounting:period:read')
  balances(@Query(new ZodValidationPipe(balancesQuery)) q: z.infer<typeof balancesQuery>) {
    return this.revaluation.preview(actor().tenantId, q.asOf);
  }

  @Post('revaluations')
  @RequireModule('accounting')
  @RequirePermission('accounting:period:approve')
  revalue(@Body(new ZodValidationPipe(revaluationSchema)) b: z.infer<typeof revaluationSchema>) {
    return this.revaluation.run(actor(), b);
  }

  @Post('revaluations/:id/reverse')
  @HttpCode(200)
  @RequireModule('accounting')
  @RequirePermission('accounting:period:approve')
  undo(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(cancelSchema)) b: z.infer<typeof cancelSchema>,
  ) {
    return this.revaluation.reverse(actor(), id, b.reason);
  }
}
