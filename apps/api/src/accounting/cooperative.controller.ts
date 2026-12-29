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
} from '@nestjs/common';
import {
  cancelSchema,
  coopDistributionSchema,
  coopGoalSchema,
  coopGoalUpdateSchema,
  coopGroupSchema,
  coopLeaveSchema,
  coopMemberSchema,
  coopOrderLinesSchema,
  coopOrderSchema,
  coopPaymentSchema,
  coopSettingsSchema,
  decisionSchema,
} from '@barakah/contracts';
import type { z } from 'zod';
import { RequireModule, RequirePermission } from '../access/require.decorators.js';
import { ZodValidationPipe } from '../common/zod.pipe.js';
import { actor } from '../org/org.guards.js';
import { CooperativeService } from './cooperative.service.js';

const Id = () => Param('id', new ParseUUIDPipe());
const body = <T extends z.ZodType>(s: T) => Body(new ZodValidationPipe(s));
type In<T extends z.ZodType> = z.infer<T>;

/** A cooperative's members, their money, Ajo/Esusu, surplus and group buying. */
@Controller('accounting/cooperative')
@RequireModule('accounting')
export class CooperativeController {
  constructor(@Inject(CooperativeService) private readonly coop: CooperativeService) {}

  @Get()
  @RequirePermission('accounting:payment:read')
  overview() {
    return this.coop.overview(actor().tenantId);
  }
  @Get('members/:id')
  @RequirePermission('accounting:payment:read')
  member(@Id() id: string) {
    return this.coop.member(actor().tenantId, id);
  }
  @Put('settings')
  @RequirePermission('accounting:payment:approve')
  settings(@body(coopSettingsSchema) b: In<typeof coopSettingsSchema>) {
    return this.coop.setSettings(actor(), b);
  }
  @Post('members')
  @RequirePermission('accounting:payment:create')
  addMember(@body(coopMemberSchema) b: In<typeof coopMemberSchema>) {
    return this.coop.addMember(actor(), b);
  }
  @Post('members/:id/leave')
  @HttpCode(200)
  @RequirePermission('accounting:payment:create')
  leave(@Id() id: string, @body(coopLeaveSchema) b: In<typeof coopLeaveSchema>) {
    return this.coop.leave(actor(), id, b.leftOn);
  }
  @Post('members/:id/goals')
  @RequirePermission('accounting:payment:create')
  addGoal(@Id() id: string, @body(coopGoalSchema) b: In<typeof coopGoalSchema>) {
    return this.coop.addGoal(actor(), id, b);
  }
  @Put('goals/:id')
  @RequirePermission('accounting:payment:create')
  updateGoal(@Id() id: string, @body(coopGoalUpdateSchema) b: In<typeof coopGoalUpdateSchema>) {
    return this.coop.updateGoal(actor(), id, b);
  }
  @Post('payments')
  @RequirePermission('accounting:payment:create')
  pay(@body(coopPaymentSchema) b: In<typeof coopPaymentSchema>) {
    return this.coop.pay(actor(), b);
  }
  @Post('payments/:id/reverse')
  @HttpCode(200)
  @RequirePermission('accounting:payment:approve')
  reversePayment(@Id() id: string, @body(cancelSchema) b: In<typeof cancelSchema>) {
    return this.coop.reversePayment(actor(), id, b.reason);
  }
  @Post('groups')
  @RequirePermission('accounting:payment:create')
  addGroup(@body(coopGroupSchema) b: In<typeof coopGroupSchema>) {
    return this.coop.addGroup(actor(), b);
  }
  @Post('distributions')
  @RequirePermission('accounting:payment:create')
  ask(@body(coopDistributionSchema) b: In<typeof coopDistributionSchema>) {
    return this.coop.askDistribution(actor(), b);
  }
  @Post('distributions/:id/decide')
  @HttpCode(200)
  @RequirePermission('accounting:payment:approve')
  decide(@Id() id: string, @body(decisionSchema) b: In<typeof decisionSchema>) {
    return this.coop.decide(actor(), id, b);
  }
  @Post('distributions/:id/reverse')
  @HttpCode(200)
  @RequirePermission('accounting:payment:approve')
  reverseDistribution(@Id() id: string, @body(cancelSchema) b: In<typeof cancelSchema>) {
    return this.coop.reverseDistribution(actor(), id, b.reason);
  }
  @Post('orders')
  @RequirePermission('accounting:invoice:create')
  addOrder(@body(coopOrderSchema) b: In<typeof coopOrderSchema>) {
    return this.coop.addOrder(actor(), b);
  }
  @Put('orders/:id/lines')
  @RequirePermission('accounting:invoice:create')
  setLines(@Id() id: string, @body(coopOrderLinesSchema) b: In<typeof coopOrderLinesSchema>) {
    return this.coop.setOrderLines(actor(), id, b);
  }
  @Post('orders/:id/invoice')
  @HttpCode(200)
  @RequirePermission('accounting:invoice:create')
  invoiceOrder(@Id() id: string) {
    return this.coop.invoiceOrder(actor(), id);
  }
  @Post('orders/:id/cancel')
  @HttpCode(200)
  @RequirePermission('accounting:invoice:create')
  cancelOrder(@Id() id: string, @body(cancelSchema) b: In<typeof cancelSchema>) {
    return this.coop.cancelOrder(actor(), id, b.reason);
  }
}
