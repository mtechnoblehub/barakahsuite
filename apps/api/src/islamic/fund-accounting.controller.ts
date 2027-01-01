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
import {
  bringIntoBooksSchema,
  decideFundMovementSchema,
  fundSettingsSchema,
  qardAllowanceSchema,
  receiveQardSchema,
  recordCharitySchema,
  requestFundMovementSchema,
  rescheduleQardSchema,
  setUpFundAccountsSchema,
  settleQardReceivedSchema,
  updateIslamicFundSchema,
  waiveQardSchema,
} from '@barakah/contracts';
import { z } from 'zod';
import { RequirePermission } from '../access/require.decorators.js';
import { DomainError } from '../common/domain-error.js';
import { actor } from '../org/org.guards.js';
import { FundAccountingService } from './fund-accounting.service.js';

const uuid = new ParseUUIDPipe();
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const range = z.object({ from: day, to: day });

function check<T extends z.ZodTypeAny>(schema: T, body: unknown): z.infer<T> {
  const r = schema.safeParse(body ?? {});
  if (!r.success)
    throw new DomainError(
      'VALIDATION_ERROR',
      400,
      r.error.issues[0]?.message ?? 'Check the details and try again.',
    );
  return r.data;
}

@Controller('islamic')
export class FundAccountingController {
  constructor(@Inject(FundAccountingService) private readonly funds: FundAccountingService) {}

  @Patch('fund-settings')
  @RequirePermission('islamic:fund:edit')
  settings(@Body() body: unknown) {
    return this.funds.saveSettings(actor().tenantId, check(fundSettingsSchema, body));
  }

  @Get('funds/:id/statement')
  @RequirePermission('islamic:fund:read')
  statement(@Param('id', uuid) id: string, @Query() q: unknown) {
    const { from, to } = check(range, q);
    return this.funds.statement(actor().tenantId, id, from, to);
  }

  @Post('funds/:id/set-up')
  @HttpCode(200)
  @RequirePermission('islamic:fund:edit')
  setUp(@Param('id', uuid) id: string, @Body() body: unknown) {
    const a = actor();
    return this.funds.setUp(a.tenantId, a.userId, id, check(setUpFundAccountsSchema, body));
  }

  @Get('fund-movements')
  @RequirePermission('islamic:fund:read')
  movements() {
    return this.funds.listMovements(actor().tenantId);
  }

  @Post('fund-movements')
  @RequirePermission('islamic:disbursement:create')
  requestMovement(@Body() body: unknown) {
    const a = actor();
    return this.funds.requestMovement(a.tenantId, a.userId, check(requestFundMovementSchema, body));
  }

  @Post('fund-movements/:id/decide')
  @HttpCode(200)
  @RequirePermission('islamic:disbursement:approve')
  decideMovement(@Param('id', uuid) id: string, @Body() body: unknown) {
    const a = actor();
    return this.funds.decideMovement(
      a.tenantId,
      a.userId,
      id,
      check(decideFundMovementSchema, body),
    );
  }

  @Get('charity')
  @RequirePermission('islamic:donation:read')
  charity() {
    return this.funds.listCharity(actor().tenantId);
  }

  @Post('charity')
  @RequirePermission('islamic:disbursement:approve')
  recordCharity(@Body() body: unknown) {
    const a = actor();
    return this.funds.recordCharity(a.tenantId, a.userId, check(recordCharitySchema, body));
  }

  @Post('waqf/assets/:id/into-books')
  @HttpCode(200)
  @RequirePermission('islamic:waqf:edit')
  waqfIntoBooks(@Param('id', uuid) id: string, @Body() body: unknown) {
    const a = actor();
    return this.funds.waqfIntoBooks(a.tenantId, a.userId, id, check(bringIntoBooksSchema, body));
  }

  @Get('qard-hasan/:id/history')
  @RequirePermission('islamic:qard_hasan:read')
  loanHistory(@Param('id', uuid) id: string) {
    return this.funds.loanHistory(actor().tenantId, id);
  }

  @Post('qard-hasan/:id/waive')
  @HttpCode(200)
  @RequirePermission('islamic:qard_hasan:approve')
  waive(@Param('id', uuid) id: string, @Body() body: unknown) {
    const a = actor();
    return this.funds.waive(a.tenantId, a.userId, id, check(waiveQardSchema, body));
  }

  @Post('qard-hasan/:id/allowance')
  @HttpCode(200)
  @RequirePermission('islamic:qard_hasan:approve')
  allowance(@Param('id', uuid) id: string, @Body() body: unknown) {
    const a = actor();
    return this.funds.setAllowance(a.tenantId, a.userId, id, check(qardAllowanceSchema, body));
  }

  @Post('qard-hasan/:id/reschedule')
  @HttpCode(200)
  @RequirePermission('islamic:qard_hasan:approve')
  reschedule(@Param('id', uuid) id: string, @Body() body: unknown) {
    const a = actor();
    return this.funds.reschedule(a.tenantId, a.userId, id, check(rescheduleQardSchema, body));
  }

  @Post('qard-hasan/:id/into-books')
  @HttpCode(200)
  @RequirePermission('islamic:qard_hasan:approve')
  loanIntoBooks(@Param('id', uuid) id: string, @Body() body: unknown) {
    const a = actor();
    return this.funds.loanIntoBooks(
      a.tenantId,
      a.userId,
      id,
      check(bringIntoBooksSchema, body).date,
    );
  }

  @Patch('funds/:id')
  @RequirePermission('islamic:fund:edit')
  updateFund(@Param('id', uuid) id: string, @Body() body: unknown) {
    return this.funds.updateFund(actor().tenantId, id, check(updateIslamicFundSchema, body));
  }

  @Get('qard-received')
  @RequirePermission('islamic:qard_hasan:read')
  received() {
    return this.funds.listReceived(actor().tenantId);
  }

  @Post('qard-received')
  @RequirePermission('islamic:qard_hasan:create')
  receive(@Body() body: unknown) {
    const a = actor();
    return this.funds.receive(a.tenantId, a.userId, check(receiveQardSchema, body));
  }

  @Post('qard-received/:id/settle')
  @HttpCode(200)
  @RequirePermission('islamic:qard_hasan:approve')
  settle(@Param('id', uuid) id: string, @Body() body: unknown) {
    const a = actor();
    return this.funds.settleReceived(
      a.tenantId,
      a.userId,
      id,
      check(settleQardReceivedSchema, body),
    );
  }
}
