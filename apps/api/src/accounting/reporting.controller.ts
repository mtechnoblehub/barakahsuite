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
  Res,
} from '@nestjs/common';
import {
  cancelSchema,
  discontinuedSchema,
  endDiscontinuedSchema,
  forecastItemSchema,
  forecastQuerySchema,
  forecastScenarioSchema,
  goingConcernSchema,
  potentialSharesSchema,
  segmentQuerySchema,
  shareEventSchema,
} from '@barakah/contracts';
import type { Response } from 'express';
import { z } from 'zod';
import { RequireModule, RequirePermission } from '../access/require.decorators.js';
import { ZodValidationPipe } from '../common/zod.pipe.js';
import { actor } from '../org/org.guards.js';
import { ReportOutput } from '../reports/reports.service.js';
import { CashForecastService } from './cash-forecast.service.js';
import { ReportingRecordsService } from './reporting-records.service.js';

const Id = () => Param('id', new ParseUUIDPipe());
const body = <T extends z.ZodType>(s: T) => Body(new ZodValidationPipe(s));
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const yearQuery = z.object({ yearEnd: day }).strict();
const shareQuery = z
  .object({
    from: day.optional(),
    to: day.optional(),
    preferenceKobo: z
      .string()
      .regex(/^\d{1,15}$/)
      .optional(),
  })
  .strict();
const segments = segmentQuerySchema
  .extend({ format: z.enum(['json', 'xlsx', 'pdf']).optional() })
  .strict();

/** The records behind the statements, results by segment, and the cash forecast by date. */
@Controller('accounting/reporting')
@RequireModule('accounting')
export class ReportingController {
  constructor(
    @Inject(ReportingRecordsService) private readonly records: ReportingRecordsService,
    @Inject(CashForecastService) private readonly cash: CashForecastService,
    @Inject(ReportOutput) private readonly out: ReportOutput,
  ) {}

  @Get('year-end')
  @RequirePermission('reports:report:read')
  yearEnd() {
    return this.records.yearEnd(actor());
  }
  @Get('going-concern')
  @RequirePermission('reports:report:read')
  concerns() {
    return this.records.concerns(actor());
  }
  @Get('going-concern/indicators')
  @RequirePermission('reports:report:read')
  indicators(@Query(new ZodValidationPipe(yearQuery)) q: z.infer<typeof yearQuery>) {
    return this.records.indicators(actor(), q.yearEnd);
  }
  @Post('going-concern')
  @RequirePermission('accounting:period:approve')
  assess(@body(goingConcernSchema) b: z.infer<typeof goingConcernSchema>) {
    return this.records.assess(actor(), b);
  }

  @Get('discontinued')
  @RequirePermission('reports:report:read')
  discontinued() {
    return this.records.discontinued(actor());
  }
  @Post('discontinued')
  @RequirePermission('accounting:period:approve')
  discontinue(@body(discontinuedSchema) b: z.infer<typeof discontinuedSchema>) {
    return this.records.discontinue(actor(), b);
  }
  @Post('discontinued/:id/end')
  @HttpCode(200)
  @RequirePermission('accounting:period:approve')
  endDiscontinued(
    @Id() id: string,
    @body(endDiscontinuedSchema) b: z.infer<typeof endDiscontinuedSchema>,
  ) {
    return this.records.endDiscontinued(actor(), id, b.endedOn);
  }
  @Post('discontinued/:id/withdraw')
  @HttpCode(200)
  @RequirePermission('accounting:period:approve')
  withdraw(@Id() id: string, @body(cancelSchema) b: z.infer<typeof cancelSchema>) {
    return this.records.withdraw(actor(), id, b.reason);
  }

  @Get('shares')
  @RequirePermission('reports:report:read')
  shares(@Query(new ZodValidationPipe(shareQuery)) q: z.infer<typeof shareQuery>) {
    return this.records.earningsPerShare(actor(), q);
  }
  @Post('shares/events')
  @RequirePermission('accounting:period:approve')
  addEvent(@body(shareEventSchema) b: z.infer<typeof shareEventSchema>) {
    return this.records.addShareEvent(actor(), b);
  }
  @Delete('shares/events/:id')
  @RequirePermission('accounting:period:approve')
  removeEvent(@Id() id: string) {
    return this.records.removeShares(actor(), 'share_events', id);
  }
  @Post('shares/potential')
  @RequirePermission('accounting:period:approve')
  addPotential(@body(potentialSharesSchema) b: z.infer<typeof potentialSharesSchema>) {
    return this.records.addPotential(actor(), b);
  }
  @Delete('shares/potential/:id')
  @RequirePermission('accounting:period:approve')
  removePotential(@Id() id: string) {
    return this.records.removeShares(actor(), 'potential_shares', id);
  }

  @Get('segments')
  @RequirePermission('reports:report:read')
  async segments(
    @Query(new ZodValidationPipe(segments)) q: z.infer<typeof segments>,
    @Res({ passthrough: true }) res: Response,
  ) {
    const a = actor();
    const r = await this.records.segments(a, q);
    return this.out.respond(res, a, q.format, r.json, async () => r.doc);
  }

  @Get('cash-forecast')
  @RequirePermission('reports:report:read')
  forecast(
    @Query(new ZodValidationPipe(forecastQuerySchema)) q: z.infer<typeof forecastQuerySchema>,
  ) {
    return this.cash.forecast(actor(), q);
  }
  @Post('cash-forecast/items')
  @RequirePermission('accounting:journal:create')
  addItem(@body(forecastItemSchema) b: z.infer<typeof forecastItemSchema>) {
    return this.cash.addItem(actor(), b);
  }
  @Delete('cash-forecast/items/:id')
  @RequirePermission('accounting:journal:create')
  removeItem(@Id() id: string) {
    return this.cash.remove(actor(), 'items', id);
  }
  @Post('cash-forecast/scenarios')
  @RequirePermission('accounting:journal:create')
  addScenario(@body(forecastScenarioSchema) b: z.infer<typeof forecastScenarioSchema>) {
    return this.cash.addScenario(actor(), b);
  }
  @Delete('cash-forecast/scenarios/:id')
  @RequirePermission('accounting:journal:create')
  removeScenario(@Id() id: string) {
    return this.cash.remove(actor(), 'scenarios', id);
  }
}
