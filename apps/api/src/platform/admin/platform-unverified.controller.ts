import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { z } from 'zod';
import { Public } from '../../common/public.decorator.js';
import { ZodValidationPipe } from '../../common/zod.pipe.js';
import { RateLimit } from '../../security/rate-limit.decorator.js';
import { readPage } from './paging.js';
import { PlatformUnverifiedService } from './platform-unverified.service.js';
import { PlatformGuard, type StaffRequest } from './platform.guard.js';
import { need } from './staff-permissions.js';

const removeBody = z
  .object({
    userIds: z
      .array(z.string().uuid())
      .min(1)
      .max(50)
      .transform((x) => [...new Set(x)]),
    code: z.string().trim().min(6).max(10),
    reason: z.string().trim().min(3).max(500),
  })
  .strict();

@Public()
@UseGuards(PlatformGuard)
@Controller('admin/unverified-accounts')
export class PlatformUnverifiedController {
  constructor(
    @Inject(PlatformUnverifiedService) private readonly unverified: PlatformUnverifiedService,
  ) {}

  @Get()
  list(
    @Req() req: StaffRequest,
    @Query('search') search?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    need(req.staff!, 'companies:close');
    return this.unverified.list(
      String(search ?? '')
        .trim()
        .slice(0, 100),
      readPage(limit, offset),
    );
  }

  @Post('remove')
  @HttpCode(200)
  @RateLimit({ name: 'admin-remove-unverified', limit: 20, windowSeconds: 3600, by: 'ip' })
  remove(
    @Body(new ZodValidationPipe(removeBody)) b: z.infer<typeof removeBody>,
    @Req() req: StaffRequest,
  ) {
    need(req.staff!, 'companies:close');
    return this.unverified.remove(req.staff!, b.userIds, b.code, b.reason, req.ip);
  }
}
