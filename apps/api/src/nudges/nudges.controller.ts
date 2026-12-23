import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Put,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { AuthenticatedOnly } from '../access/require.decorators.js';
import { DomainError } from '../common/domain-error.js';
import { Public } from '../common/public.decorator.js';
import { currentContext } from '../common/request-context.js';
import { ZodValidationPipe } from '../common/zod.pipe.js';
import { PlatformGuard, type StaffRequest } from '../platform/admin/platform.guard.js';
import { need } from '../platform/admin/staff-permissions.js';
import { NUDGE_KEYS, type NudgeKey, NudgesService } from './nudges.service.js';

const deviceSchema = z
  .object({
    endpoint: z.string().url().startsWith('https://').max(1000),
    keys: z.object({ p256dh: z.string().min(20).max(200), auth: z.string().min(8).max(100) }),
  })
  .strip();
const endpointSchema = z.object({ endpoint: z.string().max(1000) }).strict();
const onSchema = z.object({ on: z.boolean() }).strict();

/** The person signed in, never staff looking at a business in a support session: devices are personal. */
function person(): string {
  const c = currentContext();
  if (!c?.userId) throw new DomainError('UNAUTHENTICATED', 401, 'Sign in to continue');
  if (c.support) throw new DomainError('FORBIDDEN', 403, 'Not available in a support session');
  return c.userId;
}

/** A person's own nudges and the devices they get them on. */
@AuthenticatedOnly()
@Controller('me')
export class MyNudgesController {
  constructor(@Inject(NudgesService) private readonly nudges: NudgesService) {}

  @Get('nudges')
  mine() {
    return this.nudges.mine(person());
  }

  @Put('nudges')
  @HttpCode(204)
  async setOn(@Body(new ZodValidationPipe(onSchema)) b: z.infer<typeof onSchema>) {
    await this.nudges.setNudgesOn(person(), b.on);
  }

  @Post('push-devices')
  @HttpCode(204)
  async add(
    @Body(new ZodValidationPipe(deviceSchema)) b: z.infer<typeof deviceSchema>,
    @Req() req: Request,
  ) {
    await this.nudges.addDevice(person(), b, req.header('user-agent'));
  }

  @Delete('push-devices')
  @HttpCode(204)
  async remove(@Body(new ZodValidationPipe(endpointSchema)) b: z.infer<typeof endpointSchema>) {
    await this.nudges.removeDevice(person(), b.endpoint);
  }
}

const ruleSchema = z
  .object({
    enabled: z.boolean().optional(),
    title: z.string().trim().min(3).max(80).optional(),
    body: z.string().trim().min(3).max(240).optional(),
    link: z.string().trim().max(200).optional(),
    quietDays: z.number().int().min(1).max(60).optional(),
    repeatDays: z.number().int().min(1).max(90).optional(),
    sendHour: z.number().int().min(0).max(23).optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to change');
const settingsSchema = z
  .object({
    paused: z.boolean().optional(),
    dailyLimit: z.number().int().min(1).max(5).optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to change');

function nudgeKey(k: string): NudgeKey {
  if (!(NUDGE_KEYS as readonly string[]).includes(k))
    throw new DomainError('NOT_FOUND', 404, 'No such nudge');
  return k as NudgeKey;
}

/** Staff set what each nudge says, when it is due, how often and at what hour. */
@Public()
@UseGuards(PlatformGuard)
@Controller('admin/nudges')
export class AdminNudgesController {
  constructor(@Inject(NudgesService) private readonly nudges: NudgesService) {}

  @Get()
  overview(@Req() req: StaffRequest) {
    need(req.staff!, 'broadcasts:send');
    return this.nudges.overview();
  }

  @Patch('settings')
  @HttpCode(204)
  async settings(
    @Req() req: StaffRequest,
    @Body(new ZodValidationPipe(settingsSchema)) b: z.infer<typeof settingsSchema>,
  ) {
    need(req.staff!, 'broadcasts:send');
    await this.nudges.updateSettings(req.staff!, b, req.ip);
  }

  @Patch(':key')
  @HttpCode(204)
  async update(
    @Req() req: StaffRequest,
    @Param('key') key: string,
    @Body(new ZodValidationPipe(ruleSchema)) b: z.infer<typeof ruleSchema>,
  ) {
    need(req.staff!, 'broadcasts:send');
    await this.nudges.updateRule(req.staff!, nudgeKey(key), b, req.ip);
  }

  @Post(':key/send-now')
  @HttpCode(200)
  sendNow(@Req() req: StaffRequest, @Param('key') key: string) {
    need(req.staff!, 'broadcasts:send');
    return this.nudges.sendNow(req.staff!, nudgeKey(key), req.ip);
  }
}
