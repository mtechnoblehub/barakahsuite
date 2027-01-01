import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  ParseUUIDPipe,
  Post,
} from '@nestjs/common';
import {
  cancelScheduleSchema,
  cancelSchema,
  changeScheduleSchema,
  clearAccrualSchema,
  createProvisionSchema,
  createScheduleSchema,
  provisionMovementSchema,
  runDueSchedulesSchema,
  scheduleAutoSchema,
} from '@barakah/contracts';
import type { z } from 'zod';
import { RequireModule, RequirePermission } from '../access/require.decorators.js';
import { ZodValidationPipe } from '../common/zod.pipe.js';
import { actor } from '../org/org.guards.js';
import { SchedulesService } from './schedules.service.js';

const uuid = new ParseUUIDPipe();

/** Accounting schedules (prepayments, deferred revenue, accruals, grants) and provisions/warranties. */
@Controller('accounting')
@RequireModule('accounting')
export class SchedulesController {
  constructor(@Inject(SchedulesService) private readonly svc: SchedulesService) {}

  @Get('schedules')
  @RequirePermission('accounting:journal:read')
  overview() {
    return this.svc.overview(actor().tenantId);
  }

  @Post('schedules')
  @RequirePermission('accounting:journal:create')
  createSchedule(
    @Body(new ZodValidationPipe(createScheduleSchema)) body: z.infer<typeof createScheduleSchema>,
  ) {
    return this.svc.createSchedule(actor(), body);
  }

  @Post('schedules/run-due')
  @HttpCode(200)
  @RequirePermission('accounting:journal:approve')
  runDue(
    @Body(new ZodValidationPipe(runDueSchedulesSchema))
    body: z.infer<typeof runDueSchedulesSchema>,
  ) {
    return this.svc.runDue(actor(), body.upTo);
  }

  @Post('schedules/:id/auto')
  @HttpCode(200)
  @RequirePermission('accounting:journal:approve')
  auto(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(scheduleAutoSchema)) body: z.infer<typeof scheduleAutoSchema>,
  ) {
    return this.svc.setAuto(actor(), id, body.allow);
  }

  @Post('schedules/:id/cancel')
  @HttpCode(200)
  @RequirePermission('accounting:journal:approve')
  cancel(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(cancelScheduleSchema)) body: z.infer<typeof cancelScheduleSchema>,
  ) {
    return this.svc.cancelSchedule(actor(), id, body);
  }

  @Post('schedules/:id/change')
  @HttpCode(200)
  @RequirePermission('accounting:journal:approve')
  change(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(changeScheduleSchema)) body: z.infer<typeof changeScheduleSchema>,
  ) {
    return this.svc.changeSchedule(actor(), id, body);
  }

  @Post('schedules/:id/lines/:lineId/post')
  @HttpCode(200)
  @RequirePermission('accounting:journal:approve')
  postLine(@Param('id', uuid) id: string, @Param('lineId', uuid) lineId: string) {
    return this.svc.postLine(actor(), id, lineId);
  }

  @Post('schedules/:id/lines/:lineId/reverse')
  @HttpCode(200)
  @RequirePermission('accounting:journal:approve')
  reverseLine(
    @Param('id', uuid) id: string,
    @Param('lineId', uuid) lineId: string,
    @Body(new ZodValidationPipe(cancelSchema)) body: z.infer<typeof cancelSchema>,
  ) {
    return this.svc.reverseLine(actor(), id, lineId, body.reason);
  }

  @Post('schedules/:id/clear')
  @HttpCode(200)
  @RequirePermission('accounting:journal:approve')
  clearAccrual(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(clearAccrualSchema)) body: z.infer<typeof clearAccrualSchema>,
  ) {
    return this.svc.clearAccrual(actor(), id, body);
  }

  @Post('provisions')
  @RequirePermission('accounting:journal:approve')
  createProvision(
    @Body(new ZodValidationPipe(createProvisionSchema))
    body: z.infer<typeof createProvisionSchema>,
  ) {
    return this.svc.createProvision(actor(), body);
  }

  @Post('provisions/:id/movements')
  @RequirePermission('accounting:journal:approve')
  recordMovement(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(provisionMovementSchema))
    body: z.infer<typeof provisionMovementSchema>,
  ) {
    return this.svc.recordProvisionMovement(actor(), id, body);
  }
}
