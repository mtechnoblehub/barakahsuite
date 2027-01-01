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
  cancelSchema,
  decisionSchema,
  groupContactSchema,
  groupEliminationSchema,
  groupJoinSchema,
} from '@barakah/contracts';
import type { Response } from 'express';
import { z } from 'zod';
import { RequireModule, RequirePermission } from '../access/require.decorators.js';
import { ZodValidationPipe } from '../common/zod.pipe.js';
import { actor } from '../org/org.guards.js';
import { GroupsService } from './groups.service.js';
import { ReportOutput } from './reports.service.js';

const Id = () => Param('id', new ParseUUIDPipe());
const body = <T extends z.ZodType>(s: T) => Body(new ZodValidationPipe(s));
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const rate = z
  .string()
  .regex(/^\d{1,10}(\.\d{1,8})?$/, 'Enter a rate above zero, with at most 8 decimals');
const query = z
  .object({
    from: day.optional(),
    to: day.optional(),
    statement: z.enum(['profit-and-loss', 'balance-sheet', 'cash-flow']).default('profit-and-loss'),
    format: z.enum(['json', 'xlsx', 'pdf', 'csv']).optional(),
    /** another currency to show them in; the rates are the naira for one unit, from the saved ones when left out */
    currency: z
      .string()
      .regex(/^[A-Z]{3}$/)
      .optional(),
    closing: rate.optional(),
    average: rate.optional(),
    opening: rate.optional(),
  })
  .strict();

/** Statements for a company and the ones it controls. */
@Controller('accounting/group')
@RequireModule('accounting')
export class GroupsController {
  constructor(
    @Inject(GroupsService) private readonly groups: GroupsService,
    @Inject(ReportOutput) private readonly out: ReportOutput,
  ) {}

  @Get()
  @RequirePermission('accounting:period:read')
  overview() {
    return this.groups.overview(actor());
  }
  @Get('statements')
  @RequirePermission('reports:report:read')
  async statements(
    @Query(new ZodValidationPipe(query)) q: z.infer<typeof query>,
    @Res({ passthrough: true }) res: Response,
  ) {
    const a = actor();
    const r = await this.groups.combined(a, q);
    return this.out.respond(res, a, q.format, r.json, async () => r.doc(q.statement));
  }
  @Get('accounts')
  @RequirePermission('accounting:period:approve')
  accounts() {
    return this.groups.accounts(actor());
  }
  @Post('code')
  @RequirePermission('accounting:period:approve')
  code() {
    return this.groups.makeCode(actor());
  }
  @Post('companies')
  @RequirePermission('accounting:period:approve')
  join(@body(groupJoinSchema) b: z.infer<typeof groupJoinSchema>) {
    return this.groups.join(actor(), b);
  }
  @Post('companies/:id/end')
  @HttpCode(200)
  @RequirePermission('accounting:period:approve')
  leave(@Id() id: string) {
    return this.groups.leave(actor(), id);
  }
  @Put('contacts')
  @RequirePermission('accounting:period:approve')
  contact(@body(groupContactSchema) b: z.infer<typeof groupContactSchema>) {
    return this.groups.setContact(actor(), b);
  }
  @Post('eliminations')
  @RequirePermission('accounting:period:approve')
  ask(@body(groupEliminationSchema) b: z.infer<typeof groupEliminationSchema>) {
    return this.groups.ask(actor(), b);
  }
  @Post('eliminations/:id/decide')
  @HttpCode(200)
  @RequirePermission('accounting:period:approve')
  decide(@Id() id: string, @body(decisionSchema) b: z.infer<typeof decisionSchema>) {
    return this.groups.decide(actor(), id, b);
  }
  @Post('eliminations/:id/reverse')
  @HttpCode(200)
  @RequirePermission('accounting:period:approve')
  reverse(@Id() id: string, @body(cancelSchema) b: z.infer<typeof cancelSchema>) {
    return this.groups.reverse(actor(), id, b.reason);
  }
}
