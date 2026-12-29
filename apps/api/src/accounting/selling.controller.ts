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
  agentCustomersSchema,
  cancelSchema,
  commissionPaymentSchema,
  commissionRateSchema,
  commissionRunSchema,
  decisionSchema,
  endCommissionRateSchema,
  marketplaceOrderSchema,
  marketplacePayoutSchema,
  marketplaceReturnSchema,
  marketplaceSchema,
  ownerPaymentSchema,
} from '@barakah/contracts';
import type { z } from 'zod';
import { RequireModule, RequirePermission } from '../access/require.decorators.js';
import { ZodValidationPipe } from '../common/zod.pipe.js';
import { actor } from '../org/org.guards.js';
import { CommissionService } from './commission.service.js';
import { MarketplacesService } from './marketplaces.service.js';

const uuid = new ParseUUIDPipe();
const body = <T extends z.ZodType>(s: T) => Body(new ZodValidationPipe(s));
type Reason = z.infer<typeof cancelSchema>;

/** Commission to sales people and agents, and sales made through marketplaces. */
@Controller('accounting')
@RequireModule('accounting')
export class SellingController {
  constructor(
    @Inject(CommissionService) private readonly commission: CommissionService,
    @Inject(MarketplacesService) private readonly places: MarketplacesService,
  ) {}

  // ---- commission
  @Get('commission')
  @RequirePermission('accounting:payment:read')
  overview() {
    return this.commission.overview(actor().tenantId);
  }
  @Get('commission/preview')
  @RequirePermission('accounting:payment:read')
  preview(@Query(new ZodValidationPipe(commissionRunSchema)) q: { upTo: string }) {
    return this.commission.preview(actor().tenantId, q.upTo);
  }
  @Post('commission/rates')
  @RequirePermission('accounting:payment:approve')
  addRate(@body(commissionRateSchema) b: z.infer<typeof commissionRateSchema>) {
    return this.commission.addRate(actor(), b);
  }
  @Post('commission/rates/:id/end')
  @HttpCode(200)
  @RequirePermission('accounting:payment:approve')
  endRate(@Param('id', uuid) id: string, @body(endCommissionRateSchema) b: { endsOn: string }) {
    return this.commission.endRate(actor(), id, b.endsOn);
  }
  @Put('commission/agents/:id/customers')
  @RequirePermission('accounting:payment:approve')
  customers(
    @Param('id', uuid) id: string,
    @body(agentCustomersSchema) b: z.infer<typeof agentCustomersSchema>,
  ) {
    return this.commission.setCustomers(actor(), id, b);
  }
  @Post('commission/runs')
  @RequirePermission('accounting:payment:create')
  run(@body(commissionRunSchema) b: { upTo: string }) {
    return this.commission.request(actor(), b.upTo);
  }
  @Post('commission/runs/:id/decide')
  @HttpCode(200)
  @RequirePermission('accounting:payment:approve')
  decide(@Param('id', uuid) id: string, @body(decisionSchema) b: z.infer<typeof decisionSchema>) {
    return this.commission.decide(actor(), id, b);
  }
  @Post('commission/runs/:id/reverse')
  @HttpCode(200)
  @RequirePermission('accounting:payment:approve')
  reverseRun(@Param('id', uuid) id: string, @body(cancelSchema) b: Reason) {
    return this.commission.reverseRun(actor(), id, b.reason);
  }
  @Post('commission/payments')
  @RequirePermission('accounting:payment:create')
  pay(@body(commissionPaymentSchema) b: z.infer<typeof commissionPaymentSchema>) {
    return this.commission.pay(actor(), b);
  }
  @Post('commission/payments/:id/reverse')
  @HttpCode(200)
  @RequirePermission('accounting:payment:approve')
  reversePayment(@Param('id', uuid) id: string, @body(cancelSchema) b: Reason) {
    return this.commission.reversePayment(actor(), id, b.reason);
  }

  // ---- marketplaces
  @Get('marketplaces')
  @RequirePermission('accounting:payment:read')
  marketplaces() {
    return this.places.overview(actor().tenantId);
  }
  @Post('marketplaces')
  @RequirePermission('accounting:payment:create')
  addMarketplace(@body(marketplaceSchema) b: z.infer<typeof marketplaceSchema>) {
    return this.places.save(actor(), b);
  }
  @Post('marketplaces/orders')
  @RequirePermission('accounting:invoice:create')
  addOrder(@body(marketplaceOrderSchema) b: z.infer<typeof marketplaceOrderSchema>) {
    return this.places.addOrder(actor(), b);
  }
  @Post('marketplaces/orders/:id/return')
  @HttpCode(200)
  @RequirePermission('accounting:payment:approve')
  returnOrder(
    @Param('id', uuid) id: string,
    @body(marketplaceReturnSchema) b: z.infer<typeof marketplaceReturnSchema>,
  ) {
    return this.places.returnOrder(actor(), id, b);
  }
  @Post('marketplaces/payouts')
  @RequirePermission('accounting:payment:create')
  payout(@body(marketplacePayoutSchema) b: z.infer<typeof marketplacePayoutSchema>) {
    return this.places.payout(actor(), b);
  }
  @Post('marketplaces/payouts/:id/reverse')
  @HttpCode(200)
  @RequirePermission('accounting:payment:approve')
  reversePayout(@Param('id', uuid) id: string, @body(cancelSchema) b: Reason) {
    return this.places.reversePayout(actor(), id, b.reason);
  }
  @Post('marketplaces/owner-payments')
  @RequirePermission('accounting:payment:create')
  payOwner(@body(ownerPaymentSchema) b: z.infer<typeof ownerPaymentSchema>) {
    return this.places.payOwner(actor(), b);
  }
  @Post('marketplaces/owner-payments/:id/reverse')
  @HttpCode(200)
  @RequirePermission('accounting:payment:approve')
  reverseOwnerPayment(@Param('id', uuid) id: string, @body(cancelSchema) b: Reason) {
    return this.places.reverseOwnerPayment(actor(), id, b.reason);
  }
  @Put('marketplaces/:id')
  @RequirePermission('accounting:payment:create')
  editMarketplace(
    @Param('id', uuid) id: string,
    @body(marketplaceSchema) b: z.infer<typeof marketplaceSchema>,
  ) {
    return this.places.save(actor(), b, id);
  }
}
