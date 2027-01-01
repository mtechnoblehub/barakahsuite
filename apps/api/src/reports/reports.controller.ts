import {
  Body,
  Controller,
  Get,
  Inject,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  Res,
  StreamableFile,
} from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import {
  createRelatedPartySchema,
  JOURNAL_CURRENCIES,
  STATEMENT_NOTE_KEYS,
  statementNoteSchema,
  updateRelatedPartySchema,
} from '@barakah/contracts';
import { RequireModule, RequirePermission } from '../access/require.decorators.js';
import { ZodValidationPipe } from '../common/zod.pipe.js';
import { actor } from '../org/org.guards.js';
import { RateLimit } from '../security/rate-limit.decorator.js';
import { ReportOutput, ReportsService } from './reports.service.js';
import { StatementsService } from './statements.service.js';

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const format = z.enum(['json', 'xlsx', 'pdf', 'csv']).optional();
const id = z.string().uuid().optional();
const narrow = {
  branchId: id,
  projectId: id,
  fundId: id,
  departmentId: id,
  contactId: id,
  currency: z.enum(JOURNAL_CURRENCIES).optional(),
};
const compare = z.enum(['previous_period', 'previous_year']).optional();
const rangeQuery = z.object({ from: date.optional(), to: date.optional(), format }).strict();
const ledgerQuery = rangeQuery.extend(narrow);

const trialQuery = z
  .object({
    asOf: date.optional(),
    from: date.optional(),
    view: z.enum(['opening', 'unadjusted', 'adjusted', 'closing', 'post_closing']).optional(),
    category: z.enum(['asset', 'liability', 'equity', 'income', 'expense']).optional(),
    compare,
    ...narrow,
    format,
  })
  .strict();
const plQuery = rangeQuery.extend({
  basis: z.enum(['accrual', 'cash']).optional(),
  by: z.enum(['month', 'quarter']).optional(),
  compare,
  ...narrow,
});
const balanceQuery = z
  .object({
    asOf: date.optional(),
    compare: z.enum(['year_start', 'previous_year']).optional(),
    branchId: id,
    format,
  })
  .strict();
const cashQuery = rangeQuery.extend({
  method: z.enum(['direct', 'indirect']).optional(),
  compare,
  branchId: id,
});
const noteKey = z.enum(STATEMENT_NOTE_KEYS);
const uuid = new ParseUUIDPipe();

const EXPORT_LIMIT = { name: 'report-export', limit: 120, windowSeconds: 3600, by: 'ip' as const };

@Controller('accounting/reports')
@RequireModule('accounting')
export class ReportsController {
  constructor(
    @Inject(ReportsService) private readonly reports: ReportsService,
    @Inject(StatementsService) private readonly statements: StatementsService,
    @Inject(ReportOutput) private readonly out: ReportOutput,
  ) {}

  @Get('trial-balance')
  @RequirePermission('reports:report:read')
  @RateLimit(EXPORT_LIMIT)
  async trialBalance(
    @Query(new ZodValidationPipe(trialQuery)) q: z.infer<typeof trialQuery>,
    @Res({ passthrough: true }) res: Response,
  ) {
    const a = actor();
    const r = await this.statements.trialBalance(a.tenantId, q);
    return this.out.respond(res, a, q.format, r.json, async () => r.doc);
  }

  @Get('profit-and-loss')
  @RequirePermission('reports:report:read')
  @RateLimit(EXPORT_LIMIT)
  async profitAndLoss(
    @Query(new ZodValidationPipe(plQuery)) q: z.infer<typeof plQuery>,
    @Res({ passthrough: true }) res: Response,
  ) {
    const a = actor();
    const r = await this.statements.profitAndLoss(a.tenantId, q);
    return this.out.respond(res, a, q.format, r.json, async () => r.doc);
  }

  @Get('balance-sheet')
  @RequirePermission('reports:report:read')
  @RateLimit(EXPORT_LIMIT)
  async balanceSheet(
    @Query(new ZodValidationPipe(balanceQuery)) q: z.infer<typeof balanceQuery>,
    @Res({ passthrough: true }) res: Response,
  ) {
    const a = actor();
    const r = await this.statements.balanceSheet(a.tenantId, q);
    return this.out.respond(res, a, q.format, r.json, async () => r.doc);
  }

  @Get('vat-summary')
  @RequirePermission('reports:report:read')
  @RateLimit(EXPORT_LIMIT)
  async vatSummary(
    @Query(new ZodValidationPipe(rangeQuery)) q: z.infer<typeof rangeQuery>,
    @Res({ passthrough: true }) res: Response,
  ) {
    const a = actor();
    const r = await this.reports.vatSummary(a.tenantId, q);
    return this.out.respond(res, a, q.format, r.json, async () => r.doc);
  }

  @Get('sales-analytics')
  @RequirePermission('reports:report:read')
  @RateLimit(EXPORT_LIMIT)
  async salesAnalytics(
    @Query(new ZodValidationPipe(rangeQuery)) q: z.infer<typeof rangeQuery>,
    @Res({ passthrough: true }) res: Response,
  ) {
    const a = actor();
    const r = await this.reports.salesAnalytics(a.tenantId, q);
    return this.out.respond(res, a, q.format, r.json, async () => r.doc);
  }

  @Get('sales-by-person')
  @RequirePermission('reports:report:read')
  @RateLimit(EXPORT_LIMIT)
  async salesByPerson(
    @Query(new ZodValidationPipe(rangeQuery)) q: z.infer<typeof rangeQuery>,
    @Res({ passthrough: true }) res: Response,
  ) {
    const a = actor();
    const r = await this.reports.salesByPerson(a.tenantId, q);
    return this.out.respond(res, a, q.format, r.json, async () => r.doc);
  }

  @Get('cash-flow')
  @RequirePermission('reports:report:read')
  @RateLimit(EXPORT_LIMIT)
  async cashFlow(
    @Query(new ZodValidationPipe(cashQuery)) q: z.infer<typeof cashQuery>,
    @Res({ passthrough: true }) res: Response,
  ) {
    const a = actor();
    const r = await this.statements.cashFlow(a.tenantId, q);
    return this.out.respond(res, a, q.format, r.json, async () => r.doc);
  }

  @Get('changes-in-equity')
  @RequirePermission('reports:report:read')
  @RateLimit(EXPORT_LIMIT)
  async changesInEquity(
    @Query(new ZodValidationPipe(rangeQuery)) q: z.infer<typeof rangeQuery>,
    @Res({ passthrough: true }) res: Response,
  ) {
    const a = actor();
    const r = await this.statements.changesInEquity(a.tenantId, q);
    return this.out.respond(res, a, q.format, r.json, async () => r.doc);
  }

  @Get('notes')
  @RequirePermission('reports:report:read')
  @RateLimit(EXPORT_LIMIT)
  async notes(
    @Query(new ZodValidationPipe(rangeQuery)) q: z.infer<typeof rangeQuery>,
    @Res({ passthrough: true }) res: Response,
  ) {
    const a = actor();
    const r = await this.statements.notes(a.tenantId, q);
    return this.out.respond(res, a, q.format, r.json, async () => r.doc);
  }

  @Put('notes/:key')
  @RequirePermission('accounting:period:approve')
  saveNote(
    @Param('key', new ZodValidationPipe(noteKey)) key: z.infer<typeof noteKey>,
    @Body(new ZodValidationPipe(statementNoteSchema)) b: z.infer<typeof statementNoteSchema>,
  ) {
    return this.statements.saveNote(actor(), key, b.body, b.to);
  }

  @Get('filters')
  @RequirePermission('reports:report:read')
  filterOptions() {
    return this.statements.filterOptions(actor().tenantId);
  }

  @Get('ledger-accounts')
  @RequirePermission('reports:report:read')
  ledgerAccounts() {
    return this.reports.ledgerAccounts(actor().tenantId);
  }

  @Get('gl-health')
  @RequirePermission('reports:report:read')
  glHealth() {
    return this.reports.glHealth(actor().tenantId);
  }

  @Get('grni')
  @RequirePermission('accounting:bill:read')
  grniSchedule() {
    return this.reports.grniSchedule(actor().tenantId);
  }

  @Get('accounting-dashboard')
  @RequirePermission('accounting:journal:read')
  accountingDashboard(@Query('from') from?: string, @Query('to') to?: string) {
    return this.reports.accountingDashboard(actor().tenantId, from, to);
  }

  @Get('tie-out')
  @RequirePermission('reports:report:read')
  tieOut(@Query('from') from?: string, @Query('to') to?: string) {
    return this.statements.tieOut(actor().tenantId, { from, to });
  }

  @Get('related-parties')
  @RequirePermission('reports:report:read')
  listRelatedParties() {
    return this.reports.listRelatedParties(actor().tenantId);
  }

  @Post('related-parties')
  @RequirePermission('accounting:period:approve')
  createRelatedParty(
    @Body(new ZodValidationPipe(createRelatedPartySchema))
    b: z.infer<typeof createRelatedPartySchema>,
  ) {
    return this.reports.createRelatedParty(actor(), b);
  }

  @Put('related-parties/:id')
  @RequirePermission('accounting:period:approve')
  updateRelatedParty(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(updateRelatedPartySchema))
    b: z.infer<typeof updateRelatedPartySchema>,
  ) {
    return this.reports.updateRelatedParty(actor(), id, b);
  }

  @Get('financial-readiness')
  @RequirePermission('reports:report:read')
  financialReadiness(@Query('from') from?: string, @Query('to') to?: string) {
    return this.reports.financialReadiness(actor().tenantId, from, to);
  }

  @Get('evidence-package')
  @RequirePermission('reports:report:export')
  @RateLimit(EXPORT_LIMIT)
  async evidencePackage(
    @Query('from') from: string | undefined,
    @Query('to') to: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    const out = await this.reports.evidencePackagePdf(actor().tenantId, from, to);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${out.filename}"`);
    return new StreamableFile(out.buffer);
  }

  @Get('general-ledger')
  @RequirePermission('reports:report:read')
  @RateLimit(EXPORT_LIMIT)
  async generalLedgerAll(
    @Query(new ZodValidationPipe(ledgerQuery)) q: z.infer<typeof ledgerQuery>,
    @Res({ passthrough: true }) res: Response,
  ) {
    const a = actor();
    const r = await this.reports.generalLedgerAll(a.tenantId, q);
    return this.out.respond(res, a, q.format, r.json, async () => r.doc);
  }

  @Get('general-ledger/:accountId')
  @RequirePermission('reports:report:read')
  @RateLimit(EXPORT_LIMIT)
  async generalLedger(
    @Param('accountId', uuid) accountId: string,
    @Query(new ZodValidationPipe(ledgerQuery)) q: z.infer<typeof ledgerQuery>,
    @Res({ passthrough: true }) res: Response,
  ) {
    const a = actor();
    const r = await this.reports.generalLedger(a.tenantId, accountId, q);
    return this.out.respond(res, a, q.format, r.json, async () => r.doc);
  }

  @Get('ias34-interim')
  @RequirePermission('reports:report:read')
  ias34Interim(
    @Query('from') from: string,
    @Query('to') to: string,
    @Query('comparativeFrom') comparativeFrom?: string,
    @Query('comparativeTo') comparativeTo?: string,
  ) {
    return this.reports.ias34Interim(actor().tenantId, from, to, comparativeFrom, comparativeTo);
  }

  @Get('ifrs7-risk')
  @RequirePermission('reports:report:read')
  ifrs7Risk(@Query('asOf') asOf?: string) {
    return this.reports.ifrs7RiskDisclosures(actor().tenantId, asOf);
  }

  @Get('ifrs19-reduced')
  @RequirePermission('reports:report:read')
  ifrs19Reduced(@Query('from') from: string, @Query('to') to: string) {
    return this.reports.ifrs19ReducedDisclosures(actor().tenantId, from, to);
  }
}
