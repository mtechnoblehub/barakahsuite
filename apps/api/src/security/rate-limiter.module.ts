import { Global, Module } from '@nestjs/common';
import { RateLimiter } from './rate-limiter.js';

/** One limiter for the whole app: the guards use it on every request, and sign-up counts per inbox with it. */
@Global()
@Module({ providers: [RateLimiter], exports: [RateLimiter] })
export class RateLimiterModule {}
