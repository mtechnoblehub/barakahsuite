import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  Req,
  Res,
  StreamableFile,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { Public } from '../../common/public.decorator.js';
import { ZodValidationPipe } from '../../common/zod.pipe.js';
import { PlatformGuard, type StaffRequest } from './platform.guard.js';
import {
  PlatformStaffPerformanceService,
  type StaffDepartment,
} from './platform-staff-performance.service.js';
import { need } from './staff-permissions.js';
import { lagosDate } from '../../accounting/shared.js';

const uuid = new ParseUUIDPipe();
const deptEnum = z.enum([
  'sales',
  'implementation',
  'customer_service',
  'finance',
  'compliance',
  'operations',
  'executive',
]);

const updateStaffConfigSchema = z
  .object({
    department: deptEnum.optional(),
    salesCode: z.string().trim().max(40).nullable().optional(),
    commissionBps: z.number().int().min(0).max(5000).optional(),
  })
  .strict();

const kpiTargetSchema = z
  .object({
    staffId: z.string().uuid(),
    periodYear: z.number().int().min(2020).max(2100),
    periodMonth: z.number().int().min(1).max(12),
    department: deptEnum,
    salesTargetKobo: z.string().regex(/^\d+$/).optional(),
    customersTarget: z.number().int().min(0).optional(),
    onboardingTarget: z.number().int().min(0).optional(),
    demosTarget: z.number().int().min(0).optional(),
    ticketsTarget: z.number().int().min(0).optional(),
    slaHoursTarget: z.number().positive().max(720).optional(),
    notes: z.string().max(400).optional(),
  })
  .strict();

const implSchema = z
  .object({
    tenantId: z.string().uuid(),
    staffId: z.string().uuid(),
    status: z.enum(['pending', 'in_progress', 'completed', 'on_hold']),
    sessionsConducted: z.number().int().min(0).max(500),
    notes: z.string().max(500).optional(),
  })
  .strict();

const myImplSchema = z
  .object({
    tenantId: z.string().uuid(),
    status: z.enum(['pending', 'in_progress', 'completed', 'on_hold']),
    sessionsConducted: z.number().int().min(0).max(500),
    notes: z.string().max(500).optional(),
  })
  .strict();

const bonusPolicySchema = z
  .object({
    enabled: z.boolean(),
    defaultRateBps: z.number().int().min(0).max(5000),
    reviewPeriod: z.enum(['monthly', 'quarterly', 'biannual', 'annual']),
    minRevenueKobo: z.string().regex(/^\d+$/),
    autoAccrueOnPayment: z.boolean(),
    notes: z.string().max(500).nullable().optional(),
  })
  .strict();

const customKpiSourceEnum = z.enum([
  'manual',
  'auto_investments',
  'auto_approved_funding',
  'auto_sales_revenue',
  'auto_implementations',
  'auto_demos',
  'auto_tickets_resolved',
]);
const customKpiUnitEnum = z.enum(['currency_kobo', 'count', 'percent', 'hours']);
const customKpiPeriodEnum = z.enum(['monthly', 'quarterly', 'biannual', 'annual']);

const createCustomKpiSchema = z
  .object({
    staffId: z.string().uuid().nullable().optional(),
    department: deptEnum,
    positionLabel: z.string().trim().min(2).max(100),
    kpiName: z.string().trim().min(2).max(160),
    metricSource: customKpiSourceEnum,
    unit: customKpiUnitEnum,
    periodType: customKpiPeriodEnum,
    targetValue: z.string().regex(/^\d+$/),
    actualValue: z.string().regex(/^\d+$/).optional(),
    notes: z.string().max(400).nullable().optional(),
  })
  .strict();

const updateCustomKpiSchema = createCustomKpiSchema.partial().strict();

const payCommSchema = z.object({ paidReference: z.string().trim().min(2).max(120) }).strict();

@Public()
@UseGuards(PlatformGuard)
@Controller('admin/staff-performance')
export class PlatformStaffPerformanceController {
  constructor(
    @Inject(PlatformStaffPerformanceService)
    private readonly svc: PlatformStaffPerformanceService,
  ) {}

  @Get()
  analytics(
    @Req() req: StaffRequest,
    @Query('staffId') staffId?: string,
    @Query('department') department?: StaffDepartment,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    need(req.staff!, 'staff_kpi:manage');
    return this.svc.getAnalytics({ staffId, department, from, to });
  }

  @Get('sales/:staffId/customers')
  salesCustomers(
    @Req() req: StaffRequest,
    @Param('staffId', uuid) staffId: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    need(req.staff!, 'staff_kpi:manage');
    return this.svc.listSalesCustomers(staffId, { from, to });
  }

  @Get('my-implementations')
  myImplementations(@Req() req: StaffRequest) {
    need(req.staff!, 'companies:read');
    return this.svc.listMyImplementations(req.staff!);
  }

  @Post('my-implementations')
  @HttpCode(200)
  upsertMyImpl(
    @Req() req: StaffRequest,
    @Body(new ZodValidationPipe(myImplSchema)) body: z.infer<typeof myImplSchema>,
  ) {
    need(req.staff!, 'companies:read');
    return this.svc.upsertImplementation(req.staff!, { ...body, staffId: req.staff!.id }, req.ip);
  }

  @Put('policy')
  updatePolicy(
    @Req() req: StaffRequest,
    @Body(new ZodValidationPipe(bonusPolicySchema)) body: z.infer<typeof bonusPolicySchema>,
  ) {
    need(req.staff!, 'staff_kpi:manage');
    return this.svc.updateBonusPolicy(req.staff!, body, req.ip);
  }

  @Post('custom-kpis')
  createCustomKpi(
    @Req() req: StaffRequest,
    @Body(new ZodValidationPipe(createCustomKpiSchema)) body: z.infer<typeof createCustomKpiSchema>,
  ) {
    need(req.staff!, 'staff_kpi:manage');
    return this.svc.createCustomKpi(req.staff!, body, req.ip);
  }

  @Patch('custom-kpis/:id')
  updateCustomKpi(
    @Req() req: StaffRequest,
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(updateCustomKpiSchema)) body: z.infer<typeof updateCustomKpiSchema>,
  ) {
    need(req.staff!, 'staff_kpi:manage');
    return this.svc.updateCustomKpi(req.staff!, id, body, req.ip);
  }

  @Delete('custom-kpis/:id')
  deleteCustomKpi(@Req() req: StaffRequest, @Param('id', uuid) id: string) {
    need(req.staff!, 'staff_kpi:manage');
    return this.svc.deleteCustomKpi(req.staff!, id, req.ip);
  }

  @Get('export.xlsx')
  async exportExcel(
    @Req() req: StaffRequest,
    @Res({ passthrough: true }) res: Response,
    @Query('staffId') staffId?: string,
    @Query('department') department?: StaffDepartment,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    need(req.staff!, 'staff_kpi:manage');
    const buf = await this.svc.exportExcel({ staffId, department, from, to });
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="staff-performance-${lagosDate(new Date())}.xlsx"`,
    );
    return new StreamableFile(buf);
  }

  @Get('export.pdf')
  async exportPdf(
    @Req() req: StaffRequest,
    @Res({ passthrough: true }) res: Response,
    @Query('staffId') staffId?: string,
    @Query('department') department?: StaffDepartment,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    need(req.staff!, 'staff_kpi:manage');
    const buf = await this.svc.exportPdf({ staffId, department, from, to });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="staff-performance-${lagosDate(new Date())}.pdf"`,
    );
    return new StreamableFile(buf);
  }

  @Patch('staff/:id')
  updateStaff(
    @Req() req: StaffRequest,
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(updateStaffConfigSchema))
    body: z.infer<typeof updateStaffConfigSchema>,
  ) {
    need(req.staff!, 'staff_kpi:manage');
    return this.svc.updateStaffConfig(req.staff!, id, body, req.ip);
  }

  @Post('targets')
  @HttpCode(200)
  upsertTarget(
    @Req() req: StaffRequest,
    @Body(new ZodValidationPipe(kpiTargetSchema)) body: z.infer<typeof kpiTargetSchema>,
  ) {
    need(req.staff!, 'staff_kpi:manage');
    return this.svc.upsertKpiTarget(req.staff!, body, req.ip);
  }

  @Post('implementations')
  @HttpCode(200)
  upsertImpl(
    @Req() req: StaffRequest,
    @Body(new ZodValidationPipe(implSchema)) body: z.infer<typeof implSchema>,
  ) {
    need(req.staff!, 'companies:read');
    return this.svc.upsertImplementation(req.staff!, body, req.ip);
  }

  @Post('commissions/:id/pay')
  @HttpCode(200)
  payCommission(
    @Req() req: StaffRequest,
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(payCommSchema)) body: z.infer<typeof payCommSchema>,
  ) {
    need(req.staff!, 'finance:read');
    return this.svc.markCommissionPaid(req.staff!, id, body.paidReference, req.ip);
  }
}
