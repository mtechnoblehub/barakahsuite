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
  accrueTaxFilingSchema,
  cancelSchema,
  createDeferredTaxSchema,
  createTaxFilingSchema,
  markTaxFiledSchema,
  recordFiscalResponseSchema,
  submitFiscalInvoiceSchema,
} from '@barakah/contracts';
import type { z } from 'zod';
import { RequireModule, RequirePermission } from '../access/require.decorators.js';
import { ZodValidationPipe } from '../common/zod.pipe.js';
import { actor } from '../org/org.guards.js';
import { TaxComplianceService } from './tax-compliance.service.js';

const uuid = new ParseUUIDPipe();

/** Nigeria Tax Act 2025 compliance: tax filings & calendar, deferred tax schedules, and NRS e-invoicing. */
@Controller('accounting/tax-compliance')
@RequireModule('accounting')
export class TaxComplianceController {
  constructor(@Inject(TaxComplianceService) private readonly svc: TaxComplianceService) {}

  @Get()
  @RequirePermission('accounting:payment:read')
  overview() {
    return this.svc.overview(actor().tenantId);
  }

  @Get('registers')
  @RequirePermission('accounting:payment:read')
  registers() {
    return this.svc.registers(actor().tenantId);
  }

  @Post('filings')
  @RequirePermission('accounting:payment:create')
  createFiling(
    @Body(new ZodValidationPipe(createTaxFilingSchema))
    body: z.infer<typeof createTaxFilingSchema>,
  ) {
    return this.svc.createFiling(actor(), body);
  }

  @Post('filings/:id/accrue')
  @HttpCode(200)
  @RequirePermission('accounting:payment:approve')
  accrueFiling(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(accrueTaxFilingSchema))
    body: z.infer<typeof accrueTaxFilingSchema>,
  ) {
    return this.svc.accrueFiling(actor(), id, body);
  }

  @Post('filings/:id/file')
  @HttpCode(200)
  @RequirePermission('accounting:payment:approve')
  markFiled(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(markTaxFiledSchema)) body: z.infer<typeof markTaxFiledSchema>,
  ) {
    return this.svc.markFiled(actor(), id, body);
  }

  @Post('deferred-tax')
  @RequirePermission('accounting:journal:approve')
  createDeferredTax(
    @Body(new ZodValidationPipe(createDeferredTaxSchema))
    body: z.infer<typeof createDeferredTaxSchema>,
  ) {
    return this.svc.createDeferredTax(actor(), body);
  }

  @Post('deferred-tax/:id/reverse')
  @HttpCode(200)
  @RequirePermission('accounting:journal:approve')
  reverseDeferredTax(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(cancelSchema)) body: z.infer<typeof cancelSchema>,
  ) {
    return this.svc.reverseDeferredTax(actor(), id, body.reason);
  }

  @Post('e-invoices')
  @RequirePermission('accounting:invoice:approve')
  submitFiscalInvoice(
    @Body(new ZodValidationPipe(submitFiscalInvoiceSchema))
    body: z.infer<typeof submitFiscalInvoiceSchema>,
  ) {
    return this.svc.submitFiscalInvoice(actor(), body);
  }

  @Post('e-invoices/:id/response')
  @HttpCode(200)
  @RequirePermission('accounting:invoice:approve')
  recordFiscalResponse(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(recordFiscalResponseSchema))
    body: z.infer<typeof recordFiscalResponseSchema>,
  ) {
    return this.svc.recordFiscalResponse(actor(), id, body);
  }
}
