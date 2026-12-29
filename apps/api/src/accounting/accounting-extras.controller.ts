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
  Query,
} from '@nestjs/common';
import { z } from 'zod';
import { RequireModule, RequirePermission, TenantMember } from '../access/require.decorators.js';
import { ZodValidationPipe } from '../common/zod.pipe.js';
import { actor } from '../org/org.guards.js';
import { AccountingExtrasService } from './accounting-extras.service.js';

const uuid = new ParseUUIDPipe();
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD');

const createSupplierBankSchema = z
  .object({
    contactId: z.string().uuid(),
    bankName: z.string().trim().min(2).max(120),
    accountName: z.string().trim().min(2).max(150),
    accountNumber: z
      .string()
      .trim()
      .regex(/^[0-9]{6,20}$/, 'Account number must be 6-20 digits'),
    bankCode: z.string().trim().max(20).optional(),
    isPreferred: z.boolean().optional(),
  })
  .strict();

const updateSupplierBankSchema = z
  .object({
    isVerified: z.boolean().optional(),
    isPreferred: z.boolean().optional(),
    status: z.enum(['active', 'inactive']).optional(),
  })
  .strict();

const createFiscalPeriodSchema = z
  .object({
    name: z.string().trim().min(2).max(80),
    startDate: isoDate,
    endDate: isoDate,
  })
  .strict();

const createTaxRateSchema = z
  .object({
    code: z.string().trim().min(2).max(30),
    name: z.string().trim().min(2).max(120),
    taxType: z.enum(['vat', 'wht', 'wht_vat', 'cit', 'edt', 'other']),
    rateBps: z.coerce.number().int().min(0).max(10000),
    isDefault: z.boolean().optional(),
  })
  .strict();

const updateTaxRateSchema = z
  .object({
    name: z.string().trim().min(2).max(120).optional(),
    rateBps: z.coerce.number().int().min(0).max(10000).optional(),
    isDefault: z.boolean().optional(),
    isActive: z.boolean().optional(),
  })
  .strict();

@Controller('accounting')
@RequireModule('accounting')
@TenantMember()
export class AccountingExtrasController {
  constructor(@Inject(AccountingExtrasService) private readonly svc: AccountingExtrasService) {}

  @Get('suppliers-bank')
  @RequirePermission('accounting:payment:read')
  listSupplierBanks(@Query('contactId') contactId?: string) {
    return this.svc.listSupplierBankAccounts(actor().tenantId, contactId || undefined);
  }

  @Post('suppliers-bank')
  @RequirePermission('accounting:payment:create')
  createSupplierBank(
    @Body(new ZodValidationPipe(createSupplierBankSchema))
    body: z.infer<typeof createSupplierBankSchema>,
  ) {
    const a = actor();
    return this.svc.createSupplierBankAccount(a.tenantId, a.userId, body);
  }

  @Post('suppliers-bank/import')
  @RequirePermission('accounting:payment:create')
  @HttpCode(200)
  importSupplierBanks(
    @Body(
      new ZodValidationPipe(
        z.object({ csv: z.string().min(1).max(500_000), commit: z.boolean() }).strict(),
      ),
    )
    body: {
      csv: string;
      commit: boolean;
    },
  ) {
    const a = actor();
    return this.svc.importSupplierBankAccounts(a.tenantId, a.userId, body.csv, body.commit);
  }

  // marking an account as verified decides where money may be sent, so it takes an approver
  @Patch('suppliers-bank/:id')
  @RequirePermission('accounting:payment:approve')
  updateSupplierBank(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(updateSupplierBankSchema))
    body: z.infer<typeof updateSupplierBankSchema>,
  ) {
    return this.svc.updateSupplierBankAccount(actor().tenantId, id, body);
  }

  @Get('fiscal-years')
  @RequirePermission('accounting:period:read')
  listFiscalPeriods() {
    return this.svc.listFiscalPeriods(actor().tenantId);
  }

  @Post('fiscal-years')
  @RequirePermission('accounting:period:create')
  createFiscalPeriod(
    @Body(new ZodValidationPipe(createFiscalPeriodSchema))
    body: z.infer<typeof createFiscalPeriodSchema>,
  ) {
    return this.svc.createFiscalPeriod(actor().tenantId, body);
  }

  @Post('fiscal-years/:id/close')
  @RequirePermission('accounting:period:approve')
  closeFiscalPeriod(@Param('id', uuid) id: string) {
    const a = actor();
    return this.svc.setFiscalPeriodStatus(a.tenantId, a.userId, id, 'closed');
  }

  @Post('fiscal-years/:id/reopen')
  @RequirePermission('accounting:period:approve')
  reopenFiscalPeriod(@Param('id', uuid) id: string) {
    const a = actor();
    return this.svc.setFiscalPeriodStatus(a.tenantId, a.userId, id, 'open');
  }

  // open to every member: anyone writing an invoice or a bill picks from these
  @Get('tax-rates')
  listTaxRates() {
    return this.svc.listTaxRates(actor().tenantId);
  }

  @Post('tax-rates')
  @RequirePermission('accounting:account:create')
  createTaxRate(
    @Body(new ZodValidationPipe(createTaxRateSchema))
    body: z.infer<typeof createTaxRateSchema>,
  ) {
    return this.svc.createTaxRate(actor().tenantId, body);
  }

  @Patch('tax-rates/:id')
  @RequirePermission('accounting:account:edit')
  updateTaxRate(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(updateTaxRateSchema))
    body: z.infer<typeof updateTaxRateSchema>,
  ) {
    return this.svc.updateTaxRate(actor().tenantId, id, body);
  }
}
