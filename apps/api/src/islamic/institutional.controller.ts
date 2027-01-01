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
} from '@nestjs/common';
import {
  createAumHoldingSchema,
  createInvestmentPoolSchema,
  createQuasiEquitySchema,
  createTakafulOperatorFundSchema,
  createUnitFundSchema,
  poolMovementSchema,
  poolReserveSchema,
  poolTransferSchema,
  quasiEquityMovementSchema,
  recordAumFeeSchema,
  recordTakafulOperatorTxnSchema,
  recordUnitFundTxnSchema,
  releasePoolReserveSchema,
  updateAumHoldingSchema,
} from '@barakah/contracts';
import type { z } from 'zod';
import { RequirePermission } from '../access/require.decorators.js';
import { ZodValidationPipe } from '../common/zod.pipe.js';
import { actor } from '../org/org.guards.js';
import { IslamicInstitutionalService } from './institutional.service.js';

const uuid = new ParseUUIDPipe();

/** Institutional Islamic Finance (AAOIFI FAS 45 Quasi-Equity, FAS 46 Off-BS AUM, FAS 47 Investment Pools). */
@Controller('islamic/institutional')
export class IslamicInstitutionalController {
  constructor(
    @Inject(IslamicInstitutionalService) private readonly svc: IslamicInstitutionalService,
  ) {}

  @Get()
  @RequirePermission('islamic:financing:read')
  overview() {
    return this.svc.overview(actor().tenantId);
  }

  @Post('pools')
  @RequirePermission('islamic:financing:approve')
  createPool(
    @Body(new ZodValidationPipe(createInvestmentPoolSchema))
    body: z.infer<typeof createInvestmentPoolSchema>,
  ) {
    return this.svc.createPool(actor(), body);
  }

  @Post('pools/transfer')
  @HttpCode(200)
  @RequirePermission('islamic:financing:approve')
  transferPools(
    @Body(new ZodValidationPipe(poolTransferSchema)) body: z.infer<typeof poolTransferSchema>,
  ) {
    return this.svc.transferBetweenPools(actor(), body);
  }

  @Post('pools/:id/movements')
  @RequirePermission('islamic:financing:approve')
  recordPoolMovement(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(poolMovementSchema)) body: z.infer<typeof poolMovementSchema>,
  ) {
    return this.svc.recordPoolMovement(actor(), id, body);
  }

  @Post('pools/:id/reserves')
  @RequirePermission('islamic:financing:approve')
  allocateReserve(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(poolReserveSchema)) body: z.infer<typeof poolReserveSchema>,
  ) {
    return this.svc.allocatePoolReserve(actor(), id, body);
  }

  @Post('quasi-equity')
  @RequirePermission('islamic:financing:approve')
  createQuasiEquity(
    @Body(new ZodValidationPipe(createQuasiEquitySchema))
    body: z.infer<typeof createQuasiEquitySchema>,
  ) {
    return this.svc.createQuasiEquity(actor(), body);
  }

  @Post('quasi-equity/:id/movements')
  @RequirePermission('islamic:financing:approve')
  recordQuasiEquityMovement(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(quasiEquityMovementSchema))
    body: z.infer<typeof quasiEquityMovementSchema>,
  ) {
    return this.svc.recordQuasiEquityMovement(actor(), id, body);
  }

  @Post('aum')
  @RequirePermission('islamic:financing:create')
  createAum(
    @Body(new ZodValidationPipe(createAumHoldingSchema))
    body: z.infer<typeof createAumHoldingSchema>,
  ) {
    return this.svc.createAumHolding(actor(), body);
  }

  @Post('aum/:id/fees')
  @RequirePermission('islamic:financing:approve')
  recordAumFee(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(recordAumFeeSchema)) body: z.infer<typeof recordAumFeeSchema>,
  ) {
    return this.svc.recordAumFee(actor(), id, body);
  }

  @Post('pools/:id/reserves/release')
  @HttpCode(200)
  @RequirePermission('islamic:financing:approve')
  releasePoolReserve(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(releasePoolReserveSchema))
    body: z.infer<typeof releasePoolReserveSchema>,
  ) {
    return this.svc.releasePoolReserve(actor(), id, body);
  }

  @Post('pools/:id/close')
  @HttpCode(200)
  @RequirePermission('islamic:financing:approve')
  closePool(@Param('id', uuid) id: string) {
    return this.svc.closePool(actor(), id);
  }

  @Patch('aum/:id')
  @RequirePermission('islamic:financing:approve')
  updateAum(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(updateAumHoldingSchema))
    body: z.infer<typeof updateAumHoldingSchema>,
  ) {
    return this.svc.updateAumHolding(actor(), id, body);
  }

  @Get('takaful-funds')
  @RequirePermission('islamic:financing:read')
  listTakafulFunds() {
    return this.svc.listTakafulFunds(actor().tenantId);
  }

  @Post('takaful-funds')
  @RequirePermission('islamic:financing:approve')
  createTakafulFund(
    @Body(new ZodValidationPipe(createTakafulOperatorFundSchema))
    body: z.infer<typeof createTakafulOperatorFundSchema>,
  ) {
    return this.svc.createTakafulFund(actor(), body);
  }

  @Post('takaful-funds/:id/transactions')
  @RequirePermission('islamic:financing:approve')
  recordTakafulTxn(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(recordTakafulOperatorTxnSchema))
    body: z.infer<typeof recordTakafulOperatorTxnSchema>,
  ) {
    return this.svc.recordTakafulTransaction(actor(), id, body);
  }

  @Get('unit-funds')
  @RequirePermission('islamic:financing:read')
  listUnitFunds() {
    return this.svc.listUnitFunds(actor().tenantId);
  }

  @Post('unit-funds')
  @RequirePermission('islamic:financing:approve')
  createUnitFund(
    @Body(new ZodValidationPipe(createUnitFundSchema))
    body: z.infer<typeof createUnitFundSchema>,
  ) {
    return this.svc.createUnitFund(actor(), body);
  }

  @Post('unit-funds/:id/transactions')
  @RequirePermission('islamic:financing:approve')
  recordUnitFundTxn(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(recordUnitFundTxnSchema))
    body: z.infer<typeof recordUnitFundTxnSchema>,
  ) {
    return this.svc.recordUnitFundTransaction(actor(), id, body);
  }
}
