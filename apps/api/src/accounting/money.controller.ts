import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import {
  cancelSchema,
  ownerEntrySchema,
  REFUND_SOURCES,
  refundSchema,
  settlementSchema,
  settlementSettingSchema,
  taxCalendarSchema,
  taxPaymentSchema,
  taxRefundSchema,
} from '@barakah/contracts';
import { z } from 'zod';
import { RequireModule, RequirePermission } from '../access/require.decorators.js';
import { ZodValidationPipe } from '../common/zod.pipe.js';
import { actor } from '../org/org.guards.js';
import { OwnerMoneyService } from './owner-money.service.js';
import { RefundsService } from './refunds.service.js';
import { SettlementsService } from './settlements.service.js';
import { TaxCalendarService } from './tax-calendar.service.js';
import { TaxPaymentsService } from './tax-payments.service.js';

const uuid = new ParseUUIDPipe();
const refundQuery = z
  .object({ sourceType: z.enum(REFUND_SOURCES), sourceId: z.string().uuid() })
  .strict();

/** Refunds, card and online payouts, tax paid over and paid back, and money between the business and its owners. */
@Controller('accounting')
@RequireModule('accounting')
export class MoneyController {
  constructor(
    @Inject(RefundsService) private readonly refunds: RefundsService,
    @Inject(SettlementsService) private readonly settlements: SettlementsService,
    @Inject(TaxPaymentsService) private readonly taxes: TaxPaymentsService,
    @Inject(TaxCalendarService) private readonly calendar: TaxCalendarService,
    @Inject(OwnerMoneyService) private readonly owners: OwnerMoneyService,
  ) {}

  @Get('refunds')
  @RequirePermission('accounting:payment:read')
  listRefunds(@Query(new ZodValidationPipe(refundQuery)) q: z.infer<typeof refundQuery>) {
    return this.refunds.list(actor().tenantId, q.sourceType, q.sourceId);
  }
  @Post('refunds')
  @RequirePermission('accounting:payment:approve')
  refund(@Body(new ZodValidationPipe(refundSchema)) b: z.infer<typeof refundSchema>) {
    return this.refunds.create(actor(), b);
  }
  @Post('refunds/:id/reverse')
  @HttpCode(200)
  @RequirePermission('accounting:payment:approve')
  reverseRefund(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(cancelSchema)) b: z.infer<typeof cancelSchema>,
  ) {
    return this.refunds.reverse(actor(), id, b.reason);
  }

  @Get('settlements')
  @RequirePermission('accounting:payment:read')
  settlementsOverview() {
    return this.settlements.overview(actor().tenantId);
  }
  @Put('settlements/setting')
  @RequirePermission('accounting:account:edit')
  settlementSetting(
    @Body(new ZodValidationPipe(settlementSettingSchema))
    b: z.infer<typeof settlementSettingSchema>,
  ) {
    return this.settlements.setEnabled(actor(), b.enabled);
  }
  @Post('settlements')
  @RequirePermission('accounting:payment:create')
  settle(@Body(new ZodValidationPipe(settlementSchema)) b: z.infer<typeof settlementSchema>) {
    return this.settlements.create(actor(), b);
  }
  @Post('settlements/:id/reverse')
  @HttpCode(200)
  @RequirePermission('accounting:payment:approve')
  reverseSettlement(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(cancelSchema)) b: z.infer<typeof cancelSchema>,
  ) {
    return this.settlements.reverse(actor(), id, b.reason);
  }

  @Get('tax-calendar')
  @RequirePermission('accounting:payment:read')
  taxCalendar() {
    return this.calendar.view(actor().tenantId);
  }
  @Put('tax-calendar')
  @RequirePermission('accounting:payment:approve')
  saveTaxCalendar(
    @Body(new ZodValidationPipe(taxCalendarSchema)) b: z.infer<typeof taxCalendarSchema>,
  ) {
    return this.calendar.save(actor(), b);
  }

  @Get('tax-payments')
  @RequirePermission('accounting:payment:read')
  taxOverview() {
    return this.taxes.overview(actor().tenantId);
  }
  @Post('tax-payments')
  @RequirePermission('accounting:payment:approve')
  payTax(@Body(new ZodValidationPipe(taxPaymentSchema)) b: z.infer<typeof taxPaymentSchema>) {
    return this.taxes.create(actor(), b);
  }
  @Post('tax-payments/:id/reverse')
  @HttpCode(200)
  @RequirePermission('accounting:payment:approve')
  reverseTax(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(cancelSchema)) b: z.infer<typeof cancelSchema>,
  ) {
    return this.taxes.reverse(actor(), id, b.reason);
  }

  @Post('tax-refunds')
  @RequirePermission('accounting:payment:approve')
  taxRefund(@Body(new ZodValidationPipe(taxRefundSchema)) b: z.infer<typeof taxRefundSchema>) {
    return this.taxes.refund(actor(), b);
  }
  @Post('tax-refunds/:id/reverse')
  @HttpCode(200)
  @RequirePermission('accounting:payment:approve')
  reverseTaxRefund(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(cancelSchema)) b: z.infer<typeof cancelSchema>,
  ) {
    return this.taxes.reverseRefund(actor(), id, b.reason);
  }

  @Get('owner-money')
  @RequirePermission('accounting:journal:read')
  ownerMoney() {
    return this.owners.overview(actor().tenantId);
  }
  @Post('owner-money')
  @RequirePermission('accounting:journal:approve')
  recordOwnerMoney(
    @Body(new ZodValidationPipe(ownerEntrySchema)) b: z.infer<typeof ownerEntrySchema>,
  ) {
    return this.owners.record(actor(), b);
  }
  @Post('owner-money/:id/reverse')
  @HttpCode(200)
  @RequirePermission('accounting:journal:approve')
  reverseOwnerMoney(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(cancelSchema)) b: z.infer<typeof cancelSchema>,
  ) {
    return this.owners.reverse(actor(), id, b.reason);
  }
}
