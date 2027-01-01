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
  amendFinancingContractSchema,
  approveFinancingContractSchema,
  closeFinancingContractSchema,
  createFinancingContractSchema,
  decideProfitBasisSchema,
  financingPartySchema,
  generateFinancingScheduleSchema,
  payFinancingInstalmentSchema,
  profitBasisSchema,
  recordFinancingEventSchema,
  restructureFinancingSchema,
  reverseFinancingEventSchema,
} from '@barakah/contracts';
import { z } from 'zod';
import { RequirePermission } from '../access/require.decorators.js';
import { DomainError } from '../common/domain-error.js';
import { actor } from '../org/org.guards.js';
import { FinancingService } from './financing.service.js';

const uuid = new ParseUUIDPipe();
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const booksQuery = z.object({ from: day, to: day, projectId: z.string().uuid().optional() });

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

@Controller('islamic/financing')
export class FinancingController {
  constructor(@Inject(FinancingService) private readonly financing: FinancingService) {}

  @Get('parties')
  @RequirePermission('islamic:financing:read')
  parties() {
    return this.financing.parties(actor().tenantId);
  }

  @Post('parties')
  @RequirePermission('islamic:financing:create')
  addParty(@Body() body: unknown) {
    const a = actor();
    return this.financing.saveParty(a.tenantId, a.userId, null, check(financingPartySchema, body));
  }

  @Patch('parties/:id')
  @RequirePermission('islamic:financing:edit')
  editParty(@Param('id', uuid) id: string, @Body() body: unknown) {
    const a = actor();
    return this.financing.saveParty(a.tenantId, a.userId, id, check(financingPartySchema, body));
  }

  @Get('parties/:id/statement')
  @RequirePermission('islamic:financing:read')
  statement(@Param('id', uuid) id: string) {
    return this.financing.partyStatement(actor().tenantId, id);
  }

  @Get('contracts')
  @RequirePermission('islamic:financing:read')
  contracts() {
    return this.financing.contracts(actor().tenantId);
  }

  @Post('contracts')
  @RequirePermission('islamic:financing:create')
  create(@Body() body: unknown) {
    const a = actor();
    return this.financing.create(a.tenantId, a.userId, check(createFinancingContractSchema, body));
  }

  @Get('contracts/:id')
  @RequirePermission('islamic:financing:read')
  contract(@Param('id', uuid) id: string) {
    return this.financing.contract(actor().tenantId, id);
  }

  @Post('contracts/:id/approve')
  @HttpCode(200)
  @RequirePermission('islamic:financing:approve')
  approve(@Param('id', uuid) id: string, @Body() body: unknown) {
    const a = actor();
    return this.financing.approve(
      a.tenantId,
      a.userId,
      id,
      check(approveFinancingContractSchema, body),
    );
  }

  @Post('contracts/:id/amend')
  @HttpCode(200)
  @RequirePermission('islamic:financing:approve')
  amend(@Param('id', uuid) id: string, @Body() body: unknown) {
    const a = actor();
    return this.financing.amend(
      a.tenantId,
      a.userId,
      id,
      check(amendFinancingContractSchema, body),
    );
  }

  @Post('contracts/:id/close')
  @HttpCode(200)
  @RequirePermission('islamic:financing:approve')
  close(@Param('id', uuid) id: string, @Body() body: unknown) {
    const a = actor();
    return this.financing.close(
      a.tenantId,
      a.userId,
      id,
      check(closeFinancingContractSchema, body).reason,
    );
  }

  @Post('contracts/:id/events')
  @RequirePermission('islamic:financing:create')
  record(@Param('id', uuid) id: string, @Body() body: unknown) {
    const a = actor();
    return this.financing.record(a.tenantId, a.userId, id, check(recordFinancingEventSchema, body));
  }

  @Post('events/:id/reverse')
  @HttpCode(200)
  @RequirePermission('islamic:financing:approve')
  reverse(@Param('id', uuid) id: string, @Body() body: unknown) {
    const a = actor();
    return this.financing.reverse(
      a.tenantId,
      a.userId,
      id,
      check(reverseFinancingEventSchema, body),
    );
  }

  @Get('books-profit')
  @RequirePermission('islamic:financing:read')
  booksProfit(@Query() q: unknown) {
    const { from, to, projectId } = check(booksQuery, q);
    return this.financing.booksProfit(actor().tenantId, from, to, projectId);
  }

  @Get('profit-bases')
  @RequirePermission('islamic:financing:read')
  bases() {
    return this.financing.bases(actor().tenantId);
  }

  @Post('profit-bases/preview')
  @HttpCode(200)
  @RequirePermission('islamic:financing:read')
  preview(@Body() body: unknown) {
    return this.financing.preview(actor().tenantId, check(profitBasisSchema, body));
  }

  @Post('profit-bases')
  @RequirePermission('islamic:financing:create')
  requestBasis(@Body() body: unknown) {
    const a = actor();
    return this.financing.requestBasis(a.tenantId, a.userId, check(profitBasisSchema, body));
  }

  @Post('profit-bases/:id/decide')
  @HttpCode(200)
  @RequirePermission('islamic:financing:approve')
  decide(@Param('id', uuid) id: string, @Body() body: unknown) {
    const a = actor();
    return this.financing.decideBasis(
      a.tenantId,
      a.userId,
      id,
      check(decideProfitBasisSchema, body),
    );
  }

  @Post('profit-bases/:id/reverse')
  @HttpCode(200)
  @RequirePermission('islamic:financing:approve')
  reverseBasis(@Param('id', uuid) id: string, @Body() body: unknown) {
    const a = actor();
    return this.financing.reverseBasis(
      a.tenantId,
      a.userId,
      id,
      check(reverseFinancingEventSchema, body),
    );
  }

  @Post('contracts/:id/schedule')
  @RequirePermission('islamic:financing:edit')
  generateSchedule(@Param('id', uuid) id: string, @Body() body: unknown) {
    const a = actor();
    return this.financing.generateSchedule(
      a.tenantId,
      a.userId,
      id,
      check(generateFinancingScheduleSchema, body),
    );
  }

  @Get('contracts/:id/schedule')
  @RequirePermission('islamic:financing:read')
  getSchedule(@Param('id', uuid) id: string, @Query('asOf') asOf?: string) {
    return this.financing.getSchedule(actor().tenantId, id, asOf);
  }

  @Post('contracts/:id/instalments/:instId/pay')
  @HttpCode(200)
  @RequirePermission('islamic:financing:create')
  payInstalment(
    @Param('id', uuid) id: string,
    @Param('instId', uuid) instId: string,
    @Body() body: unknown,
  ) {
    const a = actor();
    return this.financing.payInstalment(
      a.tenantId,
      a.userId,
      id,
      instId,
      check(payFinancingInstalmentSchema, body),
    );
  }

  @Post('contracts/:id/restructure')
  @HttpCode(200)
  @RequirePermission('islamic:financing:approve')
  restructure(@Param('id', uuid) id: string, @Body() body: unknown) {
    const a = actor();
    return this.financing.restructureContract(
      a.tenantId,
      a.userId,
      id,
      check(restructureFinancingSchema, body),
    );
  }

  @Post('contracts/:id/sync-memo')
  @HttpCode(200)
  @RequirePermission('islamic:financing:edit')
  syncMemo(@Param('id', uuid) id: string) {
    const a = actor();
    return this.financing.syncMemo(a.tenantId, a.userId, id);
  }
}
