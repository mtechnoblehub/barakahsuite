import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import type { z } from 'zod';
import {
  accountSchema,
  importAccountsSchema,
  setMappingSchema,
  updateAccountSchema,
} from '@barakah/contracts';
import { RequireModule, RequirePermission } from '../access/require.decorators.js';
import { ZodValidationPipe } from '../common/zod.pipe.js';
import { actor } from '../org/org.guards.js';
import { ChartMoveService } from './chart-move.service.js';
import { ChartService } from './chart.service.js';

const uuid = new ParseUUIDPipe();

@Controller('accounting')
@RequireModule('accounting')
export class ChartController {
  constructor(
    @Inject(ChartService) private readonly chart: ChartService,
    @Inject(ChartMoveService) private readonly mover: ChartMoveService,
  ) {}

  @Get('chart')
  @RequirePermission('accounting:account:read')
  tree() {
    return this.chart.tree(actor().tenantId);
  }

  @Get('chart/export')
  @RequirePermission('accounting:account:export')
  async export(@Res({ passthrough: true }) res: Response) {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="chart-of-accounts.csv"');
    return this.chart.exportCsv(actor().tenantId);
  }

  @Post('chart/import')
  @HttpCode(200)
  @RequirePermission('accounting:account:create')
  import(
    @Body(new ZodValidationPipe(importAccountsSchema)) b: z.infer<typeof importAccountsSchema>,
  ) {
    return this.chart.importCsv(actor(), b);
  }

  /** What moving to the framework's account numbers would change. */
  @Get('chart/framework-move')
  @RequirePermission('accounting:account:edit')
  previewMove() {
    return this.mover.preview(actor().tenantId);
  }

  // it renumbers the whole chart, so it takes whoever may close the books
  @Post('chart/framework-move')
  @HttpCode(200)
  @RequirePermission('accounting:period:approve')
  move() {
    return this.mover.move(actor());
  }

  @Get('account-mappings')
  @RequirePermission('accounting:account:read')
  mappings() {
    return this.chart.mappings(actor().tenantId);
  }

  @Put('account-mappings/:key')
  @RequirePermission('accounting:account:edit')
  setMapping(
    @Param('key') key: string,
    @Body(new ZodValidationPipe(setMappingSchema)) b: z.infer<typeof setMappingSchema>,
  ) {
    return this.chart.setMapping(actor(), key, b);
  }

  /** What a change of rule would have done to the last 90 days. */
  @Get('account-mappings/:key/trial')
  @RequirePermission('accounting:account:edit')
  tryRule(@Param('key') key: string, @Query('accountId', uuid) accountId: string) {
    return this.chart.tryRule(actor().tenantId, key, accountId);
  }

  @Post('posting-rules/:id/cancel')
  @HttpCode(204)
  @RequirePermission('accounting:account:edit')
  async cancelRule(@Param('id', uuid) id: string) {
    await this.chart.cancelRule(actor(), id);
  }

  @Post('accounts')
  @RequirePermission('accounting:account:create')
  create(@Body(new ZodValidationPipe(accountSchema)) b: z.infer<typeof accountSchema>) {
    return this.chart.create(actor(), b);
  }

  @Patch('accounts/:id')
  @HttpCode(204)
  @RequirePermission('accounting:account:edit')
  async update(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(updateAccountSchema)) b: z.infer<typeof updateAccountSchema>,
  ) {
    await this.chart.update(actor(), id, b);
  }

  @Post('accounts/:id/deactivate')
  @HttpCode(204)
  @RequirePermission('accounting:account:edit')
  async deactivate(@Param('id', uuid) id: string) {
    await this.chart.setActive(actor(), id, false);
  }

  @Post('accounts/:id/reactivate')
  @HttpCode(204)
  @RequirePermission('accounting:account:edit')
  async reactivate(@Param('id', uuid) id: string) {
    await this.chart.setActive(actor(), id, true);
  }
}
