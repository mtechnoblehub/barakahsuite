import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  ParseUUIDPipe,
  Post,
} from '@nestjs/common';
import { decisionSchema } from '@barakah/contracts';
import type { z } from 'zod';
import { RequireModule, RequirePermission } from '../access/require.decorators.js';
import { ZodValidationPipe } from '../common/zod.pipe.js';
import { actor } from '../org/org.guards.js';
import { PostingRequestsService } from './posting-requests.service.js';

/** Entries that wait for a second person. Deciding also checks the permission of the kind asked for. */
@Controller('accounting/posting-requests')
@RequireModule('accounting')
export class PostingRequestsController {
  constructor(@Inject(PostingRequestsService) private readonly svc: PostingRequestsService) {}

  @Get()
  @RequirePermission('accounting:journal:read')
  list() {
    return this.svc.list(actor());
  }

  @Post(':id/decide')
  @HttpCode(200)
  @RequirePermission('accounting:journal:read')
  decide(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodValidationPipe(decisionSchema)) body: z.infer<typeof decisionSchema>,
  ) {
    return this.svc.decide(actor(), id, body);
  }
}
