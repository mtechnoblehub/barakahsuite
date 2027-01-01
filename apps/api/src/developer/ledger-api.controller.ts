import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Inject,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
} from '@nestjs/common';
import { journalSchema } from '@barakah/contracts';
import { z } from 'zod';
import { ApiKeyScope, RequireModule, RequirePermission } from '../access/require.decorators.js';
import { JournalsService } from '../accounting/journals.service.js';
import { fail } from '../accounting/shared.js';
import { idemKey } from '../common/idempotency.js';
import { ZodValidationPipe } from '../common/zod.pipe.js';
import { actor } from '../org/org.guards.js';
import { StatementsService } from '../reports/statements.service.js';

const uuid = new ParseUUIDPipe();
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const branchId = z.string().uuid().optional();
const entryQuery = z
  .object({
    from: date.optional(),
    to: date.optional(),
    status: z.enum(['posted', 'reversed', 'reversal']).optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
    offset: z.coerce.number().int().min(0).optional(),
  })
  .strict();
const balanceQuery = z
  .object({
    asOf: date.optional(),
    branchId,
    limit: z.coerce.number().int().min(1).max(200).optional(),
    offset: z.coerce.number().int().min(0).optional(),
  })
  .strict();
const dayQuery = z.object({ asOf: date.optional(), branchId }).strict();
const rangeQuery = z.object({ from: date.optional(), to: date.optional(), branchId }).strict();
const equityQuery = z.object({ from: date.optional(), to: date.optional() }).strict();
const reverseSchema = z
  .object({ reason: z.string().trim().min(3).max(200), date: date.optional() })
  .strict();

/**
 * The books through the public API: journals in, and entries, balances and statements out. A journal sent here goes
 * through the same checks and the same approval as one typed in the app; a key can never approve.
 */
@Controller('v1')
@RequireModule('accounting')
export class LedgerApiController {
  constructor(
    @Inject(JournalsService) private readonly journals: JournalsService,
    @Inject(StatementsService) private readonly statements: StatementsService,
  ) {}

  @Get('journal-entries')
  @RequirePermission('accounting:journal:read')
  @ApiKeyScope('ledger:read')
  entries(@Query(new ZodValidationPipe(entryQuery)) q: z.infer<typeof entryQuery>) {
    return this.journals.list(actor().tenantId, q);
  }

  @Get('journal-entries/:id')
  @RequirePermission('accounting:journal:read')
  @ApiKeyScope('ledger:read')
  entry(@Param('id', uuid) id: string) {
    return this.journals.get(actor().tenantId, id);
  }

  /** Reversed at once, or sent for approval, as in the app. */
  @Post('journal-entries/:id/reverse')
  @RequirePermission('accounting:journal:create')
  @ApiKeyScope('journals:write')
  reverse(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(reverseSchema)) b: z.infer<typeof reverseSchema>,
  ) {
    return this.journals.reverse(actor(), id, b);
  }

  /** Creates a draft. The same Idempotency-Key always answers with the first journal it made. */
  @Post('journals')
  @RequirePermission('accounting:journal:create')
  @ApiKeyScope('journals:write')
  create(
    @Body(new ZodValidationPipe(journalSchema)) b: z.infer<typeof journalSchema>,
    @Headers('idempotency-key') key?: string,
  ) {
    const k = idemKey(key);
    if (!k)
      throw fail(
        'IDEMPOTENCY_KEY_REQUIRED',
        400,
        'Send an Idempotency-Key header, so a journal sent twice is recorded once',
      );
    return this.journals.createOnce(actor(), b, k);
  }

  @Get('journals/:id')
  @RequirePermission('accounting:journal:read')
  @ApiKeyScope('ledger:read')
  journal(@Param('id', uuid) id: string) {
    return this.journals.getDoc(actor().tenantId, id);
  }

  @Post('journals/:id/submit')
  @HttpCode(200)
  @RequirePermission('accounting:journal:create')
  @ApiKeyScope('journals:write')
  submit(@Param('id', uuid) id: string) {
    return this.journals.submit(actor(), id);
  }

  @Post('journals/:id/post')
  @HttpCode(200)
  @RequirePermission('accounting:journal:create')
  @ApiKeyScope('journals:write')
  post(@Param('id', uuid) id: string) {
    return this.journals.post(actor(), id);
  }

  @Get('balances')
  @RequirePermission('reports:report:read')
  @ApiKeyScope('reports:read')
  balances(@Query(new ZodValidationPipe(balanceQuery)) q: z.infer<typeof balanceQuery>) {
    return this.statements.accountBalances(actor().tenantId, q);
  }

  @Get('statements/trial-balance')
  @RequirePermission('reports:report:read')
  @ApiKeyScope('reports:read')
  async trialBalance(@Query(new ZodValidationPipe(dayQuery)) q: z.infer<typeof dayQuery>) {
    return (await this.statements.trialBalance(actor().tenantId, q)).json;
  }

  @Get('statements/profit-and-loss')
  @RequirePermission('reports:report:read')
  @ApiKeyScope('reports:read')
  async profitAndLoss(@Query(new ZodValidationPipe(rangeQuery)) q: z.infer<typeof rangeQuery>) {
    return (await this.statements.profitAndLoss(actor().tenantId, q)).json;
  }

  @Get('statements/balance-sheet')
  @RequirePermission('reports:report:read')
  @ApiKeyScope('reports:read')
  async balanceSheet(@Query(new ZodValidationPipe(dayQuery)) q: z.infer<typeof dayQuery>) {
    return (await this.statements.balanceSheet(actor().tenantId, q)).json;
  }

  @Get('statements/cash-flow')
  @RequirePermission('reports:report:read')
  @ApiKeyScope('reports:read')
  async cashFlow(@Query(new ZodValidationPipe(rangeQuery)) q: z.infer<typeof rangeQuery>) {
    return (await this.statements.cashFlow(actor().tenantId, q)).json;
  }

  @Get('statements/changes-in-equity')
  @RequirePermission('reports:report:read')
  @ApiKeyScope('reports:read')
  async changesInEquity(@Query(new ZodValidationPipe(equityQuery)) q: z.infer<typeof equityQuery>) {
    return (await this.statements.changesInEquity(actor().tenantId, q)).json;
  }
}
