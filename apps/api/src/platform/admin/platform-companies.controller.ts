import {
  Body,
  Controller,
  Delete,
  Get,
  Inject,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { NIGERIA_STATES } from '@barakah/contracts';
import type { Response } from 'express';
import { z } from 'zod';
import { Public } from '../../common/public.decorator.js';
import { ZodValidationPipe } from '../../common/zod.pipe.js';
import { companyFilters } from './company-filters.js';
import { FinancierScopeService } from './financier-scope.service.js';
import { PlatformCompaniesService } from './platform-companies.service.js';
import { PlatformGuard, type StaffRequest } from './platform.guard.js';
import { forbidFinancier, isFinancier, need, permissionsOf } from './staff-permissions.js';
import { lagosDate } from '../../accounting/shared.js';

const assignFinancierBody = z
  .object({
    financierStaffId: z.string().uuid(),
    expiresAt: z.string().datetime().optional(),
    notes: z.string().trim().max(400).optional(),
  })
  .strict();

const companyFeaturesBody = z
  .object({
    tillCountEnabled: z.boolean().optional(),
    cooperativeEnabled: z.boolean().optional(),
  })
  .strict();

const coopMemberStatusBody = z
  .object({
    status: z.enum(['pending', 'active', 'suspended']),
    memberNo: z.string().trim().max(40).optional(),
  })
  .strict();

const createAjoGroupBody = z
  .object({
    name: z.string().trim().min(2).max(120),
    amountKobo: z
      .string()
      .regex(/^\d{1,15}$/)
      .refine((v) => BigInt(v) > 0n, 'Amount must be greater than zero'),
    every: z.enum(['week', 'fortnight', 'month']).default('month'),
    startsOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD'),
    tenantIds: z.array(z.string().uuid()).min(2, 'Add at least 2 member organizations').max(50),
  })
  .strict();

const recordAjoPaymentBody = z
  .object({
    tenantId: z.string().uuid(),
    round: z.coerce.number().int().min(1).max(50),
    kind: z.enum(['contribution', 'payout']),
    amountKobo: z
      .string()
      .regex(/^\d{1,15}$/)
      .refine((v) => BigInt(v) > 0n, 'Amount must be greater than zero'),
    paymentDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD'),
    reference: z.string().trim().max(120).optional(),
    notes: z.string().trim().max(400).optional(),
  })
  .strict();

const updateAjoGroupStatusBody = z
  .object({
    status: z.enum(['active', 'completed', 'cancelled']),
  })
  .strict();

const decideWithdrawalBody = z
  .object({
    status: z.enum(['approved', 'paid', 'rejected']),
    decisionNote: z.string().trim().max(400).optional(),
  })
  .strict();

const createDistributionBody = z
  .object({
    title: z.string().trim().min(2).max(150),
    periodLabel: z.string().trim().min(2).max(60),
    totalKobo: z
      .string()
      .regex(/^\d{1,15}$/)
      .refine((v) => BigInt(v) > 0n, 'Total surplus must be greater than zero'),
    basis: z.enum(['equal', 'savings_pro_rata']).default('savings_pro_rata'),
  })
  .strict();

const createGroupOrderBody = z
  .object({
    title: z.string().trim().min(2).max(150),
    supplierName: z.string().trim().min(2).max(150),
    itemDescription: z.string().trim().min(2).max(300),
    unitPriceKobo: z
      .string()
      .regex(/^\d{1,15}$/)
      .refine((v) => BigInt(v) > 0n, 'Unit price must be greater than zero'),
    targetQuantity: z.coerce.number().int().min(1).max(100000),
    closesOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD'),
  })
  .strict();

const updateGroupOrderStatusBody = z
  .object({
    status: z.enum(['open', 'ordered', 'delivered', 'cancelled']),
  })
  .strict();

const paging = {
  limit: z.coerce.number().int().min(1).max(100).default(25),
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
};
const listQuery = companyFilters.extend(paging);
const exportQuery = companyFilters;
const locationsQuery = z.object({ state: z.string().trim().max(60).optional() }).strict();
const uuid = new ParseUUIDPipe();
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const activityQuery = z
  .object({
    section: z.enum(['events', 'emails']),
    search: z.string().trim().max(80).optional(),
    category: z.enum(['security', 'financial', 'data', 'access']).optional(),
    status: z.enum(['queued', 'sent', 'failed', 'dead', 'bounced']).optional(),
    from: date.optional(),
    to: date.optional(),
    limit: z.coerce.number().int().min(1).max(100).default(25),
    offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
  })
  .strict();

@Public()
@UseGuards(PlatformGuard)
@Controller('admin')
export class PlatformCompaniesController {
  constructor(
    @Inject(PlatformCompaniesService) private readonly companies: PlatformCompaniesService,
    @Inject(FinancierScopeService) private readonly financierScope: FinancierScopeService,
  ) {}

  @Get('companies')
  list(
    @Query(new ZodValidationPipe(listQuery)) q: z.infer<typeof listQuery>,
    @Req() req: StaffRequest,
  ) {
    need(req.staff!, 'companies:read');
    const { limit, offset, ...f } = q;
    if (f.assignee === 'me') f.assignee = req.staff!.id;
    const financierId = isFinancier(req.staff) ? req.staff!.id : undefined;
    return this.companies
      .list(f, { limit, offset }, financierId)
      .then((r) => ({ ...r, permissions: permissionsOf(req.staff!.role, req.staff!.permissions) }));
  }

  @Get('companies/facets')
  facets(@Req() req: StaffRequest) {
    need(req.staff!, 'companies:read');
    if (isFinancier(req.staff)) return { plans: [], states: [], tags: [], staff: [] };
    return this.companies.facets();
  }

  /** Nigeria's States with their LGAs, for the console's place pickers: any signed-in staff member may read it. */
  @Get('places')
  places() {
    return { states: NIGERIA_STATES };
  }

  /** How many businesses each State has, or each LGA of one State: for cluster-based financing. */
  @Get('companies/locations')
  locations(
    @Query(new ZodValidationPipe(locationsQuery)) q: z.infer<typeof locationsQuery>,
    @Req() req: StaffRequest,
  ) {
    need(req.staff!, 'companies:read');
    forbidFinancier(req.staff);
    return this.companies.locations(q.state);
  }

  @Get('companies/alerts')
  alerts(@Req() req: StaffRequest) {
    need(req.staff!, 'companies:read');
    forbidFinancier(req.staff);
    return this.companies.alerts();
  }

  @Get('companies/export')
  async export(
    @Query(new ZodValidationPipe(exportQuery)) f: z.infer<typeof exportQuery>,
    @Req() req: StaffRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    need(req.staff!, 'companies:read');
    forbidFinancier(req.staff);
    if (f.assignee === 'me') f.assignee = req.staff!.id;
    const csv = await this.companies.exportCsv(req.staff!, f, req.ip);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="companies-${lagosDate(new Date())}.csv"`,
    );
    res.setHeader('Cache-Control', 'no-store');
    return csv;
  }

  @Get('financiers')
  listFinanciers(@Req() req: StaffRequest) {
    need(req.staff!, 'funding:approve');
    return this.financierScope.listFinanciers();
  }

  @Get('companies/:id/financiers')
  listCompanyFinanciers(@Param('id', uuid) id: string, @Req() req: StaffRequest) {
    need(req.staff!, 'funding:approve');
    return this.financierScope.listForCompany(id);
  }

  @Post('companies/:id/financiers')
  assignFinancier(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(assignFinancierBody)) body: z.infer<typeof assignFinancierBody>,
    @Req() req: StaffRequest,
  ) {
    need(req.staff!, 'funding:approve');
    return this.financierScope.assign(req.staff!, id, body, req.ip);
  }

  @Delete('companies/:id/financiers/:assignmentId')
  revokeFinancier(
    @Param('id', uuid) id: string,
    @Param('assignmentId', uuid) assignmentId: string,
    @Req() req: StaffRequest,
  ) {
    need(req.staff!, 'funding:approve');
    return this.financierScope.revoke(req.staff!, id, assignmentId, req.ip);
  }

  @Get('companies/:id/features')
  companyFeatures(@Param('id', uuid) id: string, @Req() req: StaffRequest) {
    need(req.staff!, 'companies:read');
    forbidFinancier(req.staff);
    return this.companies.getFeatures(id);
  }

  @Patch('companies/:id/features')
  updateCompanyFeatures(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(companyFeaturesBody)) body: z.infer<typeof companyFeaturesBody>,
    @Req() req: StaffRequest,
  ) {
    need(req.staff!, 'companies:status');
    forbidFinancier(req.staff);
    return this.companies.updateFeatures(req.staff!, id, body, req.ip);
  }

  @Get('cooperative/members')
  listCooperativeMembers(@Req() req: StaffRequest) {
    need(req.staff!, 'companies:read');
    forbidFinancier(req.staff);
    return this.companies.listCooperativeMembers();
  }

  @Patch('cooperative/members/:tenantId')
  updateCooperativeMember(
    @Param('tenantId', uuid) tenantId: string,
    @Body(new ZodValidationPipe(coopMemberStatusBody)) body: z.infer<typeof coopMemberStatusBody>,
    @Req() req: StaffRequest,
  ) {
    need(req.staff!, 'companies:status');
    forbidFinancier(req.staff);
    return this.companies.updateCooperativeMember(req.staff!, tenantId, body, req.ip);
  }

  @Get('cooperative/ajo-groups')
  listCentralAjoGroups(@Req() req: StaffRequest) {
    need(req.staff!, 'companies:read');
    forbidFinancier(req.staff);
    return this.companies.listCentralAjoGroups();
  }

  @Post('cooperative/ajo-groups')
  createCentralAjoGroup(
    @Body(new ZodValidationPipe(createAjoGroupBody)) body: z.infer<typeof createAjoGroupBody>,
    @Req() req: StaffRequest,
  ) {
    need(req.staff!, 'companies:status');
    forbidFinancier(req.staff);
    return this.companies.createCentralAjoGroup(req.staff!, body, req.ip);
  }

  @Post('cooperative/ajo-groups/:id/payments')
  recordCentralAjoPayment(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(recordAjoPaymentBody)) body: z.infer<typeof recordAjoPaymentBody>,
    @Req() req: StaffRequest,
  ) {
    need(req.staff!, 'companies:status');
    forbidFinancier(req.staff);
    return this.companies.recordCentralAjoPayment(req.staff!, id, body, req.ip);
  }

  @Patch('cooperative/ajo-groups/:id')
  updateCentralAjoGroupStatus(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(updateAjoGroupStatusBody))
    body: z.infer<typeof updateAjoGroupStatusBody>,
    @Req() req: StaffRequest,
  ) {
    need(req.staff!, 'companies:status');
    forbidFinancier(req.staff);
    return this.companies.updateCentralAjoGroupStatus(req.staff!, id, body.status, req.ip);
  }

  @Get('cooperative/savings')
  listCooperativeSavings(@Req() req: StaffRequest) {
    need(req.staff!, 'companies:read');
    forbidFinancier(req.staff);
    return this.companies.listCooperativeSavings();
  }

  @Patch('cooperative/savings/:id/confirm')
  confirmCooperativeSaving(@Param('id', uuid) id: string, @Req() req: StaffRequest) {
    need(req.staff!, 'companies:status');
    forbidFinancier(req.staff);
    return this.companies.confirmCooperativeSaving(req.staff!, id, req.ip);
  }

  @Get('cooperative/withdrawals')
  listCooperativeWithdrawals(@Req() req: StaffRequest) {
    need(req.staff!, 'companies:read');
    forbidFinancier(req.staff);
    return this.companies.listCooperativeWithdrawals();
  }

  @Patch('cooperative/withdrawals/:id')
  decideCooperativeWithdrawal(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(decideWithdrawalBody)) body: z.infer<typeof decideWithdrawalBody>,
    @Req() req: StaffRequest,
  ) {
    need(req.staff!, 'companies:status');
    forbidFinancier(req.staff);
    return this.companies.decideCooperativeWithdrawal(req.staff!, id, body, req.ip);
  }

  @Get('cooperative/distributions')
  listCooperativeDistributions(@Req() req: StaffRequest) {
    need(req.staff!, 'companies:read');
    forbidFinancier(req.staff);
    return this.companies.listCooperativeDistributions();
  }

  @Post('cooperative/distributions')
  createCooperativeDistribution(
    @Body(new ZodValidationPipe(createDistributionBody))
    body: z.infer<typeof createDistributionBody>,
    @Req() req: StaffRequest,
  ) {
    need(req.staff!, 'companies:status');
    forbidFinancier(req.staff);
    return this.companies.createCooperativeDistribution(req.staff!, body, req.ip);
  }

  @Post('cooperative/distributions/:id/distribute')
  distributeCooperativeSurplus(@Param('id', uuid) id: string, @Req() req: StaffRequest) {
    need(req.staff!, 'companies:status');
    forbidFinancier(req.staff);
    return this.companies.distributeCooperativeSurplus(req.staff!, id, req.ip);
  }

  @Get('cooperative/group-orders')
  listCooperativeGroupOrders(@Req() req: StaffRequest) {
    need(req.staff!, 'companies:read');
    forbidFinancier(req.staff);
    return this.companies.listCooperativeGroupOrders();
  }

  @Post('cooperative/group-orders')
  createCooperativeGroupOrder(
    @Body(new ZodValidationPipe(createGroupOrderBody)) body: z.infer<typeof createGroupOrderBody>,
    @Req() req: StaffRequest,
  ) {
    need(req.staff!, 'companies:status');
    forbidFinancier(req.staff);
    return this.companies.createCooperativeGroupOrder(req.staff!, body, req.ip);
  }

  @Patch('cooperative/group-orders/:id')
  updateCooperativeGroupOrderStatus(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(updateGroupOrderStatusBody))
    body: z.infer<typeof updateGroupOrderStatusBody>,
    @Req() req: StaffRequest,
  ) {
    need(req.staff!, 'companies:status');
    forbidFinancier(req.staff);
    return this.companies.updateCooperativeGroupOrderStatus(req.staff!, id, body.status, req.ip);
  }

  @Get('companies/:id/activity')
  async activity(
    @Param('id', uuid) id: string,
    @Query(new ZodValidationPipe(activityQuery)) q: z.infer<typeof activityQuery>,
    @Req() req: StaffRequest,
  ) {
    await this.financierScope.assertCompanyAccess(req.staff!, id);
    const { section, ...rest } = q;
    return this.companies.activityPage(req.staff!, id, section, rest);
  }

  @Get('companies/:id/financial-records/export.csv')
  async exportFinancialRecordsCsv(
    @Param('id', uuid) id: string,
    @Req() req: StaffRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    need(req.staff!, 'companies:read');
    await this.financierScope.assertCompanyAccess(req.staff!, id);
    const out = await this.companies.exportFinancialRecordsCsv(req.staff!, id, req.ip);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${out.filename}"`);
    res.setHeader('Cache-Control', 'no-store');
    return out.csv;
  }

  @Get('companies/:id/financial-records')
  async financialRecords(@Param('id', uuid) id: string, @Req() req: StaffRequest) {
    need(req.staff!, 'companies:read');
    await this.financierScope.assertCompanyAccess(req.staff!, id);
    return this.companies.financialRecords(req.staff!, id, req.ip);
  }

  @Get('companies/:id')
  async detail(@Param('id', uuid) id: string, @Req() req: StaffRequest) {
    need(req.staff!, 'companies:read');
    await this.financierScope.assertCompanyAccess(req.staff!, id);
    return this.companies.detail(req.staff!, id, req.ip);
  }
}
