import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  Inject,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { z } from 'zod';
import { expenseSchema, reimburseExpenseSchema } from '@barakah/contracts';
import { RequireModule, RequirePermission } from '../access/require.decorators.js';
import { DomainError } from '../common/domain-error.js';
import { idemKey } from '../common/idempotency.js';
import { currentContext } from '../common/request-context.js';
import { ZodValidationPipe } from '../common/zod.pipe.js';
import { actor } from '../org/org.guards.js';
import type { WorkflowActor } from '../workflow/workflow.service.js';
import { type ExpenseActor, ExpensesService } from './expenses.service.js';

const uuid = new ParseUUIDPipe();
const listQuery = z
  .object({
    state: z
      .string()
      .regex(/^[a-z_]{2,30}$/)
      .optional(),
    limit: z.coerce.number().int().min(1).max(200).optional(),
    offset: z.coerce.number().int().min(0).optional(),
  })
  .strict();

const bulkApproveSchema = z
  .object({
    ids: z.array(z.string().uuid()).max(200).optional(),
    allPending: z.boolean().optional(),
    state: z.enum(['draft', 'changes_requested', 'pending_approval', 'under_review']).optional(),
    excludeIds: z.array(z.string().uuid()).max(500).optional(),
    limit: z.coerce.number().int().min(1).max(200).optional(),
  })
  .strict()
  .refine((v) => (v.ids && v.ids.length > 0) || v.allPending, {
    message: 'Select expenses to approve or choose approve all',
  });

function who(): ExpenseActor {
  const a = actor();
  return {
    tenantId: a.tenantId,
    userId: a.userId,
    seeAll: a.permissions.has('accounting:expense:approve'),
  };
}

function wfActor(): WorkflowActor {
  const c = currentContext();
  if (!c?.userId || !c.tenantId || !c.permissions)
    throw new DomainError('UNAUTHENTICATED', 401, 'Sign in to continue');
  return {
    userId: c.userId,
    tenantId: c.tenantId,
    permissions: c.permissions,
    branchScope: c.branchScope,
    roleId: c.roleId,
    roleKey: c.roleKey,
  };
}

@Controller('accounting')
@RequireModule('accounting')
export class ExpensesController {
  constructor(@Inject(ExpensesService) private readonly expenses: ExpensesService) {}

  @Get('expenses')
  @RequirePermission('accounting:expense:read')
  list(@Query(new ZodValidationPipe(listQuery)) q: z.infer<typeof listQuery>) {
    return this.expenses.list(who(), q);
  }
  @Get('expense-categories')
  @RequirePermission('accounting:expense:create')
  categories() {
    return this.expenses.categories(actor().tenantId);
  }
  @Post('expenses/bulk-approve')
  @HttpCode(200)
  @RequirePermission('accounting:expense:approve')
  bulkApprove(
    @Body(new ZodValidationPipe(bulkApproveSchema)) b: z.infer<typeof bulkApproveSchema>,
  ) {
    return this.expenses.bulkApprove(wfActor(), b);
  }
  @Post('expenses')
  @RequirePermission('accounting:expense:create')
  create(
    @Body(new ZodValidationPipe(expenseSchema)) b: z.infer<typeof expenseSchema>,
    @Headers('idempotency-key') key?: string,
  ) {
    return this.expenses.create(who(), b, idemKey(key));
  }
  @Get('expenses/:id')
  @RequirePermission('accounting:expense:read')
  get(@Param('id', uuid) id: string) {
    return this.expenses.get(who(), id);
  }
  @Patch('expenses/:id')
  @HttpCode(200)
  @RequirePermission('accounting:expense:create')
  update(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(expenseSchema)) b: z.infer<typeof expenseSchema>,
  ) {
    return this.expenses.update(who(), id, b);
  }
  @Delete('expenses/:id')
  @HttpCode(204)
  @RequirePermission('accounting:expense:create')
  async remove(@Param('id', uuid) id: string) {
    await this.expenses.remove(who(), id);
  }
  @Post('expenses/:id/reimburse')
  @HttpCode(200)
  @RequirePermission('accounting:payment:create')
  reimburse(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(reimburseExpenseSchema)) b: z.infer<typeof reimburseExpenseSchema>,
  ) {
    return this.expenses.reimburse(who(), id, b);
  }
}
