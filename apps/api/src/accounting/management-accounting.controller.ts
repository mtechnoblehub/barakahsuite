import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
} from '@nestjs/common';
import {
  assetRevaluationSchema,
  createAllocationProfileSchema,
  createCwipSchema,
  changeLeaseSchema,
  createLeaseSchema,
  endLeaseSchema,
  cwipCommissionSchema,
  cwipSpendSchema,
  leaseDepreciationSchema,
  leasePaymentSchema,
  runAllocationSchema,
} from '@barakah/contracts';
import { z } from 'zod';
import { RequireModule, RequirePermission } from '../access/require.decorators.js';
import { ZodValidationPipe } from '../common/zod.pipe.js';
import { actor } from '../org/org.guards.js';
import { LeaseTermsService } from './lease-terms.service.js';
import { ManagementAccountingService } from './management-accounting.service.js';

const uuid = new ParseUUIDPipe();
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const overviewQuery = z.object({ from: date.optional(), to: date.optional() }).strict();

/** Cost allocation profiles (AT74), IFRS 16 leases (AT64), CWIP (AT62), PPE revaluations (AT98) & analytics. */
@Controller('accounting/management')
@RequireModule('accounting')
export class ManagementAccountingController {
  constructor(
    @Inject(ManagementAccountingService) private readonly svc: ManagementAccountingService,
    @Inject(LeaseTermsService) private readonly leases: LeaseTermsService,
  ) {}

  @Get()
  @RequirePermission('reports:report:read')
  overview(@Query(new ZodValidationPipe(overviewQuery)) q: z.infer<typeof overviewQuery>) {
    return this.svc.overview(actor().tenantId, q);
  }

  @Post('allocations/profiles')
  @RequirePermission('accounting:journal:approve')
  createProfile(
    @Body(new ZodValidationPipe(createAllocationProfileSchema))
    body: z.infer<typeof createAllocationProfileSchema>,
  ) {
    return this.svc.createAllocationProfile(actor(), body);
  }

  @Post('allocations/profiles/:id/run')
  @HttpCode(200)
  @RequirePermission('accounting:journal:approve')
  runProfile(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(runAllocationSchema)) body: z.infer<typeof runAllocationSchema>,
  ) {
    return this.svc.runAllocation(actor(), id, body);
  }

  @Post('leases')
  @RequirePermission('accounting:journal:approve')
  createLease(
    @Body(new ZodValidationPipe(createLeaseSchema)) body: z.infer<typeof createLeaseSchema>,
  ) {
    return this.svc.createLease(actor(), body);
  }

  @Post('leases/:id/payments')
  @RequirePermission('accounting:payment:create')
  recordLeasePayment(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(leasePaymentSchema)) body: z.infer<typeof leasePaymentSchema>,
  ) {
    return this.svc.recordLeasePayment(actor(), id, body);
  }

  @Post('leases/:id/depreciation')
  @RequirePermission('accounting:journal:approve')
  recordLeaseDepreciation(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(leaseDepreciationSchema))
    body: z.infer<typeof leaseDepreciationSchema>,
  ) {
    return this.svc.recordLeaseDepreciation(actor(), id, body);
  }

  @Get('leases/:id/schedule')
  @RequirePermission('reports:report:read')
  leaseSchedule(@Param('id', uuid) id: string) {
    return this.leases.schedule(actor().tenantId, id);
  }

  @Post('leases/:id/change')
  @RequirePermission('accounting:journal:approve')
  changeLease(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(changeLeaseSchema)) body: z.infer<typeof changeLeaseSchema>,
  ) {
    return this.leases.change(actor(), id, body);
  }

  @Post('leases/:id/end')
  @RequirePermission('accounting:journal:approve')
  endLease(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(endLeaseSchema)) body: z.infer<typeof endLeaseSchema>,
  ) {
    return this.leases.end(actor(), id, body);
  }

  @Post('cwip')
  @RequirePermission('accounting:journal:create')
  createCwip(
    @Body(new ZodValidationPipe(createCwipSchema)) body: z.infer<typeof createCwipSchema>,
  ) {
    return this.svc.createCwip(actor(), body);
  }

  @Post('cwip/:id/spend')
  @RequirePermission('accounting:payment:create')
  recordCwipSpend(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(cwipSpendSchema)) body: z.infer<typeof cwipSpendSchema>,
  ) {
    return this.svc.recordCwipSpend(actor(), id, body);
  }

  @Post('cwip/:id/commission')
  @HttpCode(200)
  @RequirePermission('accounting:journal:approve')
  commissionCwip(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(cwipCommissionSchema)) body: z.infer<typeof cwipCommissionSchema>,
  ) {
    return this.svc.commissionCwip(actor(), id, body);
  }

  @Post('revaluations')
  @RequirePermission('accounting:journal:approve')
  recordRevaluation(
    @Body(new ZodValidationPipe(assetRevaluationSchema))
    body: z.infer<typeof assetRevaluationSchema>,
  ) {
    return this.svc.recordRevaluation(actor(), body);
  }
}
