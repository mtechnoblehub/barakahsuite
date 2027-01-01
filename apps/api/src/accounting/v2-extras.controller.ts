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
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import {
  VOUCHER_CATEGORY_KEYS,
  completeProductionSchema,
  createAcquisitionSchema,
  createIntangibleProjectSchema,
  createProductionBatchSchema,
  createSnapshotSchema,
  disposeIntangibleSchema,
  intangibleAmortiseSchema,
  intangibleSpendSchema,
  linkAcquisitionSchema,
  productionOverheadSchema,
  restateSnapshotSchema,
  transitionIntangibleSchema,
} from '@barakah/contracts';
import { z } from 'zod';
import { RequireModule, RequirePermission } from '../access/require.decorators.js';
import { ZodValidationPipe } from '../common/zod.pipe.js';
import { actor } from '../org/org.guards.js';
import { V2ExtrasService } from './v2-extras.service.js';

const uuid = new ParseUUIDPipe();
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const voucherQuery = z.object({ category: z.enum(VOUCHER_CATEGORY_KEYS).optional() }).strict();
const ociQuery = z.object({ from: date.optional(), to: date.optional() }).strict();

/** Voucher Workspace + PDFs, OCI Statement, Snapshots/Restatements, Production WIP, Intangibles & Goodwill. */
@Controller('accounting')
@RequireModule('accounting')
export class V2ExtrasController {
  constructor(@Inject(V2ExtrasService) private readonly svc: V2ExtrasService) {}

  @Get('vouchers')
  @RequirePermission('accounting:journal:read')
  listVouchers(@Query(new ZodValidationPipe(voucherQuery)) q: z.infer<typeof voucherQuery>) {
    return this.svc.listVouchers(actor().tenantId, q.category);
  }

  @Get('vouchers/:entryId/pdf')
  @RequirePermission('accounting:journal:read')
  async voucherPdf(@Param('entryId', uuid) entryId: string, @Res() res: Response) {
    const { filename, buffer } = await this.svc.voucherPdf(actor().tenantId, entryId);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
    res.send(buffer);
  }

  @Get('reports/oci')
  @RequirePermission('reports:report:read')
  oci(@Query(new ZodValidationPipe(ociQuery)) q: z.infer<typeof ociQuery>) {
    return this.svc.ociStatement(actor().tenantId, q);
  }

  @Get('v2-extras')
  @RequirePermission('reports:report:read')
  overview() {
    return this.svc.overview(actor().tenantId);
  }

  @Post('v2-extras/snapshots')
  @RequirePermission('accounting:period:approve')
  createSnapshot(
    @Body(new ZodValidationPipe(createSnapshotSchema)) body: z.infer<typeof createSnapshotSchema>,
  ) {
    return this.svc.createSnapshot(actor(), body);
  }

  @Get('v2-extras/snapshots/:id')
  @RequirePermission('reports:report:read')
  snapshot(@Param('id', uuid) id: string) {
    return this.svc.snapshot(actor().tenantId, id);
  }

  @Post('v2-extras/snapshots/:id/restate')
  @HttpCode(200)
  @RequirePermission('accounting:period:approve')
  restateSnapshot(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(restateSnapshotSchema))
    body: z.infer<typeof restateSnapshotSchema>,
  ) {
    return this.svc.restateSnapshot(actor(), id, body);
  }

  @Post('v2-extras/production')
  @RequirePermission('accounting:journal:create')
  createProduction(
    @Body(new ZodValidationPipe(createProductionBatchSchema))
    body: z.infer<typeof createProductionBatchSchema>,
  ) {
    return this.svc.createProductionBatch(actor(), body);
  }

  @Post('v2-extras/production/:id/overhead')
  @RequirePermission('accounting:journal:approve')
  allocateOverhead(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(productionOverheadSchema))
    body: z.infer<typeof productionOverheadSchema>,
  ) {
    return this.svc.allocateProductionOverhead(actor(), id, body);
  }

  @Post('v2-extras/production/:id/complete')
  @HttpCode(200)
  @RequirePermission('accounting:journal:approve')
  completeProduction(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(completeProductionSchema))
    body: z.infer<typeof completeProductionSchema>,
  ) {
    return this.svc.completeProductionBatch(actor(), id, body);
  }

  @Post('v2-extras/intangibles')
  @RequirePermission('accounting:journal:approve')
  createIntangible(
    @Body(new ZodValidationPipe(createIntangibleProjectSchema))
    body: z.infer<typeof createIntangibleProjectSchema>,
  ) {
    return this.svc.createIntangibleProject(actor(), body);
  }

  @Post('v2-extras/intangibles/:id/spend')
  @RequirePermission('accounting:payment:create')
  spendIntangible(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(intangibleSpendSchema))
    body: z.infer<typeof intangibleSpendSchema>,
  ) {
    return this.svc.recordIntangibleSpend(actor(), id, body);
  }

  @Post('v2-extras/intangibles/:id/amortise')
  @RequirePermission('accounting:journal:approve')
  amortiseIntangible(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(intangibleAmortiseSchema))
    body: z.infer<typeof intangibleAmortiseSchema>,
  ) {
    return this.svc.amortiseIntangible(actor(), id, body);
  }

  @Post('v2-extras/intangibles/:id/transition')
  @HttpCode(200)
  @RequirePermission('accounting:journal:approve')
  transitionIntangible(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(transitionIntangibleSchema))
    body: z.infer<typeof transitionIntangibleSchema>,
  ) {
    return this.svc.transitionIntangible(actor(), id, body);
  }

  @Post('v2-extras/intangibles/:id/dispose')
  @HttpCode(200)
  @RequirePermission('accounting:journal:approve')
  disposeIntangible(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(disposeIntangibleSchema))
    body: z.infer<typeof disposeIntangibleSchema>,
  ) {
    return this.svc.disposeIntangible(actor(), id, body);
  }

  @Post('v2-extras/acquisitions/:id/link')
  @HttpCode(200)
  @RequirePermission('accounting:period:approve')
  linkAcquisition(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(linkAcquisitionSchema)) body: z.infer<typeof linkAcquisitionSchema>,
  ) {
    return this.svc.linkAcquisition(actor(), id, body);
  }

  @Post('v2-extras/acquisitions')
  @RequirePermission('accounting:period:approve')
  recordAcquisition(
    @Body(new ZodValidationPipe(createAcquisitionSchema))
    body: z.infer<typeof createAcquisitionSchema>,
  ) {
    return this.svc.recordAcquisition(actor(), body);
  }
}
