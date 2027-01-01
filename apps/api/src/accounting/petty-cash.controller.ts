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
  cancelSchema,
  classifySurplusSchema,
  pettyCashCountSchema,
  pettyCashFundSchema,
  pettyCashVoucherSchema,
  updatePettyCashFundSchema,
} from '@barakah/contracts';
import type { z } from 'zod';
import { RequireModule, RequirePermission } from '../access/require.decorators.js';
import { ZodValidationPipe } from '../common/zod.pipe.js';
import { actor } from '../org/org.guards.js';
import { PettyCashService } from './petty-cash.service.js';

const uuid = new ParseUUIDPipe();

/** Petty cash imprest funds, expense vouchers and replenishment transfers (TX043-TX045). */
@Controller('accounting/petty-cash')
@RequireModule('accounting')
export class PettyCashController {
  constructor(@Inject(PettyCashService) private readonly svc: PettyCashService) {}

  @Get()
  @RequirePermission('accounting:payment:read')
  overview() {
    return this.svc.overview(actor().tenantId);
  }

  @Post('funds')
  @RequirePermission('accounting:account:edit')
  createFund(
    @Body(new ZodValidationPipe(pettyCashFundSchema)) body: z.infer<typeof pettyCashFundSchema>,
  ) {
    return this.svc.createFund(actor(), body);
  }

  @Patch('funds/:id')
  @RequirePermission('accounting:account:edit')
  updateFund(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(updatePettyCashFundSchema))
    body: z.infer<typeof updatePettyCashFundSchema>,
  ) {
    return this.svc.updateFund(actor(), id, body);
  }

  @Post('funds/:id/vouchers')
  @RequirePermission('accounting:payment:create')
  postVoucher(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(pettyCashVoucherSchema))
    body: z.infer<typeof pettyCashVoucherSchema>,
  ) {
    return this.svc.postVoucher(actor(), id, body);
  }

  @Post('vouchers/:id/reverse')
  @HttpCode(200)
  @RequirePermission('accounting:payment:approve')
  reverseVoucher(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(cancelSchema)) body: z.infer<typeof cancelSchema>,
  ) {
    return this.svc.reverseVoucher(actor(), id, body.reason);
  }

  @Post('funds/:id/count')
  @RequirePermission('accounting:payment:create')
  count(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(pettyCashCountSchema)) body: z.infer<typeof pettyCashCountSchema>,
  ) {
    return this.svc.count(actor(), id, body);
  }

  @Post('counts/:id/surplus')
  @HttpCode(200)
  @RequirePermission('accounting:payment:approve')
  explain(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(classifySurplusSchema))
    body: z.infer<typeof classifySurplusSchema>,
  ) {
    return this.svc.explainSurplus(actor(), id, body);
  }
}
