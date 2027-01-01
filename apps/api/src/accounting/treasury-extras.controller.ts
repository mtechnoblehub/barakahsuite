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
  assignUnidentifiedReceiptSchema,
  cancelSchema,
  createArApOffsetSchema,
  createTransitTransferSchema,
  createUnidentifiedReceiptSchema,
  receiveTransitTransferSchema,
  reclassifyUnidentifiedReceiptSchema,
} from '@barakah/contracts';
import type { z } from 'zod';
import { RequireModule, RequirePermission } from '../access/require.decorators.js';
import { ZodValidationPipe } from '../common/zod.pipe.js';
import { actor } from '../org/org.guards.js';
import { TreasuryExtrasService } from './treasury-extras.service.js';

const uuid = new ParseUUIDPipe();

/** Cash-in-transit transfers (TX041-TX042) and legally-permitted AR/AP offsets (TX028). */
@Controller('accounting/treasury')
@RequireModule('accounting')
export class TreasuryExtrasController {
  constructor(@Inject(TreasuryExtrasService) private readonly svc: TreasuryExtrasService) {}

  @Get('extras')
  @RequirePermission('accounting:payment:read')
  overview() {
    return this.svc.overview(actor().tenantId);
  }

  @Post('transit-transfers')
  @RequirePermission('accounting:payment:create')
  dispatchTransfer(
    @Body(new ZodValidationPipe(createTransitTransferSchema))
    body: z.infer<typeof createTransitTransferSchema>,
  ) {
    return this.svc.dispatchTransfer(actor(), body);
  }

  @Post('transit-transfers/:id/receive')
  @HttpCode(200)
  @RequirePermission('accounting:payment:approve')
  receiveTransfer(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(receiveTransitTransferSchema))
    body: z.infer<typeof receiveTransitTransferSchema>,
  ) {
    return this.svc.receiveTransfer(actor(), id, body);
  }

  @Post('transit-transfers/:id/cancel')
  @HttpCode(200)
  @RequirePermission('accounting:payment:approve')
  cancelTransfer(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(cancelSchema)) body: z.infer<typeof cancelSchema>,
  ) {
    return this.svc.cancelTransfer(actor(), id, body.reason);
  }

  @Post('ar-ap-offsets')
  @RequirePermission('accounting:payment:approve')
  createArApOffset(
    @Body(new ZodValidationPipe(createArApOffsetSchema))
    body: z.infer<typeof createArApOffsetSchema>,
  ) {
    return this.svc.createArApOffset(actor(), body);
  }

  @Post('ar-ap-offsets/:id/reverse')
  @HttpCode(200)
  @RequirePermission('accounting:payment:approve')
  reverseArApOffset(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(cancelSchema)) body: z.infer<typeof cancelSchema>,
  ) {
    return this.svc.reverseArApOffset(actor(), id, body.reason);
  }

  @Get('unidentified-receipts')
  @RequirePermission('accounting:payment:read')
  listUnidentifiedReceipts() {
    return this.svc.listUnidentifiedReceipts(actor().tenantId);
  }

  @Post('unidentified-receipts')
  @RequirePermission('accounting:payment:create')
  createUnidentifiedReceipt(
    @Body(new ZodValidationPipe(createUnidentifiedReceiptSchema))
    body: z.infer<typeof createUnidentifiedReceiptSchema>,
  ) {
    return this.svc.createUnidentifiedReceipt(actor(), body);
  }

  @Post('unidentified-receipts/:id/assign')
  @HttpCode(200)
  @RequirePermission('accounting:payment:edit')
  assignUnidentifiedReceipt(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(assignUnidentifiedReceiptSchema))
    body: z.infer<typeof assignUnidentifiedReceiptSchema>,
  ) {
    return this.svc.assignUnidentifiedReceipt(actor(), id, body);
  }

  @Post('unidentified-receipts/:id/reclassify')
  @HttpCode(200)
  @RequirePermission('accounting:payment:approve')
  reclassifyUnidentifiedReceipt(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(reclassifyUnidentifiedReceiptSchema))
    body: z.infer<typeof reclassifyUnidentifiedReceiptSchema>,
  ) {
    return this.svc.reclassifyUnidentifiedReceipt(actor(), id, body);
  }
}
