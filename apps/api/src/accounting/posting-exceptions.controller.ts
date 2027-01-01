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
import { assignExceptionSchema, dismissExceptionSchema } from '@barakah/contracts';
import type { z } from 'zod';
import { RequireModule, RequirePermission } from '../access/require.decorators.js';
import { ZodValidationPipe } from '../common/zod.pipe.js';
import { actor } from '../org/org.guards.js';
import { PostingExceptionsService } from './posting-exceptions.service.js';

const uuid = new ParseUUIDPipe();

/** What the system could not post by itself, waiting for someone to put it right. */
@Controller('accounting/posting-exceptions')
@RequireModule('accounting')
export class PostingExceptionsController {
  constructor(@Inject(PostingExceptionsService) private readonly svc: PostingExceptionsService) {}

  @Get()
  @RequirePermission('accounting:journal:read')
  list() {
    return this.svc.list(actor().tenantId);
  }

  @Post(':id/retry')
  @HttpCode(200)
  @RequirePermission('accounting:journal:approve')
  retry(@Param('id', uuid) id: string) {
    return this.svc.retry(actor(), id);
  }

  @Post(':id/assign')
  @HttpCode(200)
  @RequirePermission('accounting:journal:edit')
  assign(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(assignExceptionSchema)) b: z.infer<typeof assignExceptionSchema>,
  ) {
    return this.svc.assign(actor(), id, b.ownerId);
  }

  @Post(':id/dismiss')
  @HttpCode(200)
  @RequirePermission('accounting:journal:approve')
  dismiss(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(dismissExceptionSchema)) b: z.infer<typeof dismissExceptionSchema>,
  ) {
    return this.svc.dismiss(actor(), id, b.note);
  }
}
