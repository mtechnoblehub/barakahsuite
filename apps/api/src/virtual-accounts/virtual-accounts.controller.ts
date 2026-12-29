import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import {
  assignVirtualPaymentSchema,
  openVirtualAccountSchema,
  simulateVirtualPaymentSchema,
} from '@barakah/contracts';
import { z } from 'zod';
import { RequirePermission, TenantMember } from '../access/require.decorators.js';
import { Public } from '../common/public.decorator.js';
import { ZodValidationPipe } from '../common/zod.pipe.js';
import { type Env, ENV } from '../config/env.js';
import { actor } from '../org/org.guards.js';
import { RateLimit } from '../security/rate-limit.decorator.js';
import { FakeVirtualAccountProvider } from './fake.provider.js';
import { VirtualAccountsService } from './virtual-accounts.service.js';

@Controller('virtual-account')
export class VirtualAccountsController {
  constructor(@Inject(VirtualAccountsService) private readonly va: VirtualAccountsService) {}

  /** The partner banks a new business can choose from. Empty when none is live yet. */
  @Get('banks')
  @Public()
  @RateLimit({ name: 'va-banks', limit: 120, windowSeconds: 60, by: 'ip' })
  async banks() {
    return { banks: await this.va.banks() };
  }

  @Get()
  @TenantMember()
  get() {
    return this.va.get(actor().tenantId);
  }

  @Post()
  @HttpCode(200)
  @RequirePermission('accounting:account:create')
  @RateLimit({ name: 'va-open', limit: 10, windowSeconds: 3600, by: 'ip' })
  open(
    @Body(new ZodValidationPipe(openVirtualAccountSchema))
    body: z.infer<typeof openVirtualAccountSchema>,
  ) {
    const a = actor();
    return this.va.open(a, body.bankKey);
  }

  @Post('payments/:id/assign')
  @HttpCode(200)
  @RequirePermission('accounting:payment:create')
  assign(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodValidationPipe(assignVirtualPaymentSchema))
    body: z.infer<typeof assignVirtualPaymentSchema>,
  ) {
    return this.va.assign(actor(), id, body);
  }
}

@Controller('webhooks')
export class VirtualAccountWebhooksController {
  constructor(@Inject(VirtualAccountsService) private readonly va: VirtualAccountsService) {}

  @Post('mtech')
  @HttpCode(200)
  @Public()
  @RateLimit({ name: 'webhook-mtech', limit: 600, windowSeconds: 60, by: 'ip' })
  mtech(@Req() req: Request & { rawBody?: Buffer }) {
    return this.va.handleWebhook(req.rawBody ?? Buffer.alloc(0), req.headers);
  }
}

/** Development only: pretend someone paid into a virtual account. */
@Controller('dev/virtual-account')
export class DevVirtualAccountController {
  constructor(
    @Inject(VirtualAccountsService) private readonly va: VirtualAccountsService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  @Post('simulate-payment')
  @HttpCode(200)
  @TenantMember()
  async simulate(
    @Body(new ZodValidationPipe(simulateVirtualPaymentSchema))
    body: z.infer<typeof simulateVirtualPaymentSchema>,
  ) {
    const fake = this.va.provider;
    if (this.env.NODE_ENV === 'production' || !(fake instanceof FakeVirtualAccountProvider))
      throw new NotFoundException();
    const mine = await this.va.get(actor().tenantId);
    if (mine.account?.status !== 'active' || !mine.account.accountNumber)
      throw new NotFoundException();
    fake.payments.push({
      providerPaymentId: `fakepay_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      accountNumber: mine.account.accountNumber,
      payerName: body.payerName ?? 'Test customer',
      reference: body.reference ?? null,
      amountKobo: BigInt(body.amount) * 100n,
      status: 'received',
      receivedAt: new Date(),
    });
    return { added: await this.va.sync() };
  }
}
