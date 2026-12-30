import { Body, Controller, Get, HttpCode, Inject, Module, Post } from '@nestjs/common';
import { aiReadSchema } from '@barakah/contracts';
import type { z } from 'zod';
import { RequireModule, RequirePermission } from '../access/require.decorators.js';
import { ZodValidationPipe } from '../common/zod.pipe.js';
import { type Env, ENV } from '../config/env.js';
import { actor } from '../org/org.guards.js';
import { AiService } from './ai.service.js';
import { BillReader, FakeBillReader } from './bill-reader.js';
import { ClaudeBillReader } from './claude.reader.js';

/** Chosen by configuration. Null when switched off, and in production when set to 'fake'. */
export const billReaderFor = (env: Env): BillReader | null => {
  if (env.AI_PROVIDER === 'claude') return new ClaudeBillReader(env.ANTHROPIC_API_KEY!);
  if (env.AI_PROVIDER === 'fake' && env.NODE_ENV !== 'production') return new FakeBillReader();
  return null;
};

@Controller('accounting/ai')
@RequireModule('accounting')
export class AiController {
  constructor(@Inject(AiService) private readonly ai: AiService) {}

  @Get()
  @RequirePermission('accounting:bill:create')
  status() {
    return this.ai.status(actor());
  }
  @Post('bill')
  @HttpCode(200)
  @RequirePermission('accounting:bill:create')
  bill(@Body(new ZodValidationPipe(aiReadSchema)) b: z.infer<typeof aiReadSchema>) {
    return this.ai.readBill(actor(), b);
  }
}

@Module({
  controllers: [AiController],
  providers: [AiService, { provide: BillReader, useFactory: billReaderFor, inject: [ENV] }],
})
export class AiModule {}
