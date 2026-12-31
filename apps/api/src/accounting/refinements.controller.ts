import { Body, Controller, Get, Inject, Param, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import type { z } from 'zod';
import { RequireModule, RequirePermission, TenantMember } from '../access/require.decorators.js';
import { ZodValidationPipe } from '../common/zod.pipe.js';
import { actor } from '../org/org.guards.js';
import {
  coopSavingSchema,
  createExternalCommissionSchema,
  createMarketplaceIntegrationSchema,
  joinCooperativeSchema,
  RefinementsService,
  syncMarketplaceOrderSchema,
  updateMarketplaceIntegrationSchema,
} from './refinements.service.js';

const uuid = new ParseUUIDPipe();

@Controller('accounting')
@RequireModule('accounting')
export class RefinementsController {
  constructor(@Inject(RefinementsService) private readonly svc: RefinementsService) {}

  @Get('features')
  @TenantMember()
  features() {
    return this.svc.features(actor().tenantId);
  }

  @Get('external-commissions')
  @RequirePermission('accounting:expense:read')
  listExternalCommissions() {
    return this.svc.listExternalCommissions(actor().tenantId);
  }

  @Post('external-commissions')
  @RequirePermission('accounting:expense:create')
  createExternalCommission(
    @Body(new ZodValidationPipe(createExternalCommissionSchema))
    body: z.infer<typeof createExternalCommissionSchema>,
  ) {
    return this.svc.createExternalCommission(actor(), body);
  }

  @Get('marketplace-integrations')
  @RequirePermission('org:settings:read')
  listMarketplaces() {
    return this.svc.listMarketplaceIntegrations(actor().tenantId);
  }

  @Post('marketplace-integrations')
  @RequirePermission('org:settings:edit')
  createMarketplace(
    @Body(new ZodValidationPipe(createMarketplaceIntegrationSchema))
    body: z.infer<typeof createMarketplaceIntegrationSchema>,
  ) {
    return this.svc.createMarketplaceIntegration(actor(), body);
  }

  @Patch('marketplace-integrations/:id')
  @RequirePermission('org:settings:edit')
  updateMarketplace(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(updateMarketplaceIntegrationSchema))
    body: z.infer<typeof updateMarketplaceIntegrationSchema>,
  ) {
    return this.svc.updateMarketplaceIntegration(actor(), id, body);
  }

  @Post('marketplace-integrations/:id/sync-order')
  @RequirePermission('accounting:quick_sale:create')
  syncMarketplaceOrder(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(syncMarketplaceOrderSchema))
    body: z.infer<typeof syncMarketplaceOrderSchema>,
  ) {
    return this.svc.syncMarketplaceOrder(actor(), id, body);
  }

  @Get('cooperative-membership')
  @RequirePermission('org:settings:read')
  cooperativeOverview() {
    return this.svc.cooperativeOverview(actor().tenantId);
  }

  @Post('cooperative-membership/join')
  @RequirePermission('org:settings:edit')
  joinCooperative(
    @Body(new ZodValidationPipe(joinCooperativeSchema))
    body: z.infer<typeof joinCooperativeSchema>,
  ) {
    return this.svc.joinCooperative(actor(), body);
  }

  @Post('cooperative-membership/savings')
  @RequirePermission('org:settings:edit')
  recordCoopSaving(
    @Body(new ZodValidationPipe(coopSavingSchema))
    body: z.infer<typeof coopSavingSchema>,
  ) {
    return this.svc.recordCoopSaving(actor(), body);
  }
}
