import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
} from '@nestjs/common';
import {
  MEMORANDUM_REGISTER_CODES,
  MEMORANDUM_STATUSES,
  createMemorandumSchema,
  updateMemorandumStatusSchema,
} from '@barakah/contracts';
import { z } from 'zod';
import { RequireModule, RequirePermission } from '../access/require.decorators.js';
import { ZodValidationPipe } from '../common/zod.pipe.js';
import { actor } from '../org/org.guards.js';
import { MemorandumService } from './memorandum.service.js';

const uuid = new ParseUUIDPipe();
const listQuery = z
  .object({
    registerCode: z.enum(MEMORANDUM_REGISTER_CODES).optional(),
    status: z.enum(MEMORANDUM_STATUSES).optional(),
  })
  .strict();

/** Off-ledger memorandum registers (M01-M09, Accounting Module v2.0 Appendix A9). */
@Controller('accounting/memorandum')
@RequireModule('accounting')
export class MemorandumController {
  constructor(@Inject(MemorandumService) private readonly svc: MemorandumService) {}

  @Get()
  @RequirePermission('accounting:journal:read')
  list(@Query(new ZodValidationPipe(listQuery)) q: z.infer<typeof listQuery>) {
    return this.svc.list(actor().tenantId, q);
  }

  @Post()
  @RequirePermission('accounting:journal:create')
  create(
    @Body(new ZodValidationPipe(createMemorandumSchema))
    body: z.infer<typeof createMemorandumSchema>,
  ) {
    return this.svc.create(actor(), body);
  }

  @Post(':id/status')
  @HttpCode(200)
  @RequirePermission('accounting:journal:approve')
  updateStatus(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(updateMemorandumStatusSchema))
    body: z.infer<typeof updateMemorandumStatusSchema>,
  ) {
    return this.svc.updateStatus(actor(), id, body);
  }
}
