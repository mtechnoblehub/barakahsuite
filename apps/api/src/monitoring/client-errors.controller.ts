import { Body, Controller, HttpCode, Inject, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { Public } from '../common/public.decorator.js';
import { ZodValidationPipe } from '../common/zod.pipe.js';
import { RateLimit } from '../security/rate-limit.decorator.js';
import { type Env, ENV } from '../config/env.js';
import { ErrorReporter } from './error-reporter.js';
import { resolveStack } from './source-maps.js';

const clientError = z
  .object({
    app: z.enum(['web', 'admin']),
    name: z.string().max(100).optional(),
    message: z.string().min(1).max(1000),
    stack: z.string().max(8000).optional(),
    url: z.string().max(500).optional(),
    digest: z.string().max(100).optional(),
  })
  .strict();

/** Where the two web apps report a crash in the browser (OPS-02). Open to anyone, so small, strict and throttled. */
@Controller('monitoring')
export class ClientErrorsController {
  constructor(
    @Inject(ErrorReporter) private readonly reporter: ErrorReporter,
    @Inject(ENV) private readonly env: Env,
  ) {}

  @Post('client-errors')
  @HttpCode(204)
  @Public()
  @RateLimit({ name: 'client-errors', limit: 30, windowSeconds: 600, by: 'ip' })
  async report(
    @Body(new ZodValidationPipe(clientError)) b: z.infer<typeof clientError>,
    @Req() req: Request,
  ) {
    // what a browser reports when a script from another site fails: no detail to act on, so no alert
    // (pages still running an older app that sent them anyway)
    if (/^Script error\.?$/i.test(b.message.trim())) return;
    let path: string | undefined;
    try {
      path = b.url ? new URL(b.url).pathname : undefined;
    } catch {
      path = undefined;
    }
    // the real file and line, when the app's source maps are here
    let stack = b.stack;
    if (stack && this.env.SOURCE_MAPS_DIR) {
      try {
        stack = await resolveStack(stack, b.app, this.env.SOURCE_MAPS_DIR);
      } catch {
        stack = b.stack;
      }
    }
    this.reporter.capture({
      source: b.app,
      name: b.name,
      message: b.message,
      stack,
      path,
      context: {
        userAgent: req.header('user-agent')?.slice(0, 200) ?? null,
        ...(b.digest ? { digest: b.digest } : {}),
      },
    });
  }
}
