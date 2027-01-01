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
  Res,
} from '@nestjs/common';
import {
  closePeriodSchema,
  closeYearSchema,
  journalTemplateSchema,
  reopenPeriodSchema,
  reopenYearSchema,
} from '@barakah/contracts';
import type { Response } from 'express';
import { z } from 'zod';
import { RequireModule, RequirePermission } from '../access/require.decorators.js';
import { ZodValidationPipe } from '../common/zod.pipe.js';
import { actor } from '../org/org.guards.js';
import { ReportOutput, ReportsService } from '../reports/reports.service.js';
import { ControlChecksService } from './control-checks.service.js';
import { EntryReviewService } from './entry-review.service.js';
import { OldGapsService } from './old-gaps.service.js';
import { JournalTemplatesService } from './journal-templates.service.js';
import { JournalTemplateJobs } from './journal-templates.jobs.js';
import { PeriodsService } from './periods.service.js';
import { lagosDate } from './shared.js';

const uuid = new ParseUUIDPipe();
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const formatQuery = z.object({ format: z.enum(['json', 'xlsx', 'pdf']).optional() }).strict();
const useSchema = z.object({ date: date.optional() }).strict();
const reviewSchema = z.object({ note: z.string().trim().max(300).optional() }).strict();
const activeSchema = z.object({ active: z.boolean() }).strict();
const allowSchema = z.object({ allow: z.boolean() }).strict();
/** closing without anything to explain sends no body at all */
const closeBody = z.preprocess((v) => v ?? {}, closePeriodSchema);

/** Closing the books, the checks before it, and journals that repeat. */
@Controller('accounting')
@RequireModule('accounting')
export class CloseController {
  constructor(
    @Inject(PeriodsService) private readonly periods: PeriodsService,
    @Inject(ControlChecksService) private readonly controls: ControlChecksService,
    @Inject(EntryReviewService) private readonly reviews: EntryReviewService,
    @Inject(OldGapsService) private readonly oldGaps: OldGapsService,
    @Inject(JournalTemplatesService) private readonly templates: JournalTemplatesService,
    @Inject(JournalTemplateJobs) private readonly jobs: JournalTemplateJobs,
    @Inject(ReportsService) private readonly reports: ReportsService,
    @Inject(ReportOutput) private readonly out: ReportOutput,
  ) {}

  @Get('fiscal-years')
  @RequirePermission('accounting:period:read')
  list() {
    return this.periods.list(actor().tenantId);
  }
  @Get('fiscal-years/:id/checklist')
  @RequirePermission('accounting:period:read')
  checklist(@Param('id', uuid) id: string) {
    return this.periods.checklist(actor().tenantId, id);
  }
  @Get('fiscal-years/:id/history')
  @RequirePermission('accounting:period:read')
  history(@Param('id', uuid) id: string) {
    return this.periods.history(actor().tenantId, id);
  }
  @Post('fiscal-years/:id/close')
  @RequirePermission('accounting:period:approve')
  close(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(closeBody)) b: z.infer<typeof closePeriodSchema>,
  ) {
    return this.periods.close(actor(), id, b);
  }
  @Post('fiscal-years/:id/reopen')
  @RequirePermission('accounting:period:approve')
  reopen(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(reopenPeriodSchema)) b: z.infer<typeof reopenPeriodSchema>,
  ) {
    return this.periods.reopen(actor(), id, b.reason);
  }
  @Post('year-end/close')
  @RequirePermission('accounting:period:approve')
  closeYear(@Body(new ZodValidationPipe(closeYearSchema)) b: z.infer<typeof closeYearSchema>) {
    return this.periods.closeYear(actor(), b);
  }
  @Post('year-end/reopen')
  @RequirePermission('accounting:period:approve')
  reopenYear(@Body(new ZodValidationPipe(reopenYearSchema)) b: z.infer<typeof reopenYearSchema>) {
    return this.periods.reopenYear(actor(), b);
  }

  // ---- registers against the books
  @Get('control-checks')
  @RequirePermission('reports:report:read')
  async control(
    @Query(new ZodValidationPipe(formatQuery)) q: z.infer<typeof formatQuery>,
    @Res({ passthrough: true }) res: Response,
  ) {
    const a = actor();
    const r = await this.controls.run(a.tenantId);
    const today = lagosDate(new Date());
    return this.out.respond(res, a, q.format, { asOf: today, ...r }, async () => ({
      company: await this.reports.companyName(a.tenantId),
      title: 'Registers against the books',
      subtitle: `Everything recorded up to ${today}. Amounts in naira`,
      slug: `registers-against-the-books-${today}`,
      columns: [
        { key: 'label', label: 'Register', weight: 5 },
        { key: 'source', label: 'Added up from', weight: 4 },
        { key: 'ledger', label: 'In the books', kind: 'money', weight: 3 },
        { key: 'records', label: 'In the register', kind: 'money', weight: 3 },
        { key: 'difference', label: 'Difference', kind: 'money', weight: 3 },
      ],
      rows: r.checks.map((c) => ({
        cells: {
          label: c.label,
          source: c.source,
          ledger: BigInt(c.ledger),
          records: BigInt(c.records),
          difference: BigInt(c.difference),
        },
      })),
    }));
  }

  // ---- money sorted by hand, for a person to look at once
  @Get('entry-reviews')
  @RequirePermission('accounting:journal:read')
  toReview() {
    return this.reviews.waiting(actor().tenantId);
  }
  /** old records the books missed: listed, never changed */
  @Get('old-gaps')
  @RequirePermission('accounting:journal:read')
  gaps() {
    return this.oldGaps.list(actor().tenantId);
  }
  @Post('entry-reviews/:entryId')
  @HttpCode(200)
  @RequirePermission('accounting:journal:approve')
  confirmEntry(
    @Param('entryId', uuid) entryId: string,
    @Body(new ZodValidationPipe(reviewSchema)) b: z.infer<typeof reviewSchema>,
  ) {
    return this.reviews.confirm(actor(), entryId, b.note);
  }

  // ---- journals used again
  @Get('journal-templates')
  @RequirePermission('accounting:journal:read')
  listTemplates() {
    return this.templates.list(actor().tenantId);
  }
  @Post('journal-templates')
  @RequirePermission('accounting:journal:create')
  createTemplate(
    @Body(new ZodValidationPipe(journalTemplateSchema)) b: z.infer<typeof journalTemplateSchema>,
  ) {
    return this.templates.save(actor(), b);
  }
  @Post('journal-templates/run-due')
  @HttpCode(200)
  @RequirePermission('accounting:journal:create')
  runDue() {
    return this.templates.runDue(actor().tenantId);
  }
  @Put('journal-templates/:id')
  @RequirePermission('accounting:journal:create')
  updateTemplate(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(journalTemplateSchema)) b: z.infer<typeof journalTemplateSchema>,
  ) {
    return this.templates.save(actor(), b, id);
  }
  @Post('journal-templates/:id/active')
  @HttpCode(200)
  @RequirePermission('accounting:journal:create')
  setActive(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(activeSchema)) b: z.infer<typeof activeSchema>,
  ) {
    return this.templates.setActive(actor(), id, b.active);
  }
  @Post('journal-templates/:id/allow-posting')
  @HttpCode(200)
  @RequirePermission('accounting:journal:approve')
  allow(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(allowSchema)) b: z.infer<typeof allowSchema>,
  ) {
    return this.templates.allowPosting(actor(), id, b.allow);
  }
  @Post('journal-templates/:id/use')
  @RequirePermission('accounting:journal:create')
  use(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(useSchema)) b: z.infer<typeof useSchema>,
  ) {
    return this.templates.use(actor(), id, b.date);
  }

  @Get('periods/migration-check')
  @RequirePermission('accounting:period:read')
  migrationCheck() {
    return this.periods.migrationCheck(actor().tenantId);
  }

  @Post('automation/run-due')
  @HttpCode(200)
  @RequirePermission('accounting:journal:approve')
  runDueAutomation() {
    return this.jobs.runDueForTenant(actor());
  }
}
