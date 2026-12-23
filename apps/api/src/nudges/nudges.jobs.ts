import { Inject, Injectable, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { type Env, ENV } from '../config/env.js';
import { Logger } from '../logger/logger.js';
import { PlatformDbService } from '../platform/admin/platform-db.service.js';
import { NudgesService } from './nudges.service.js';

/** Every five minutes, sends the nudges whose hour has come (each goes out once a day at most). */
@Injectable()
export class NudgesJobs implements OnApplicationBootstrap, OnModuleDestroy {
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(PlatformDbService) private readonly db: PlatformDbService,
    @Inject(NudgesService) private readonly nudges: NudgesService,
    @Inject(Logger) private readonly log: Logger,
  ) {}

  onApplicationBootstrap(): void {
    if (this.env.JOBS_ENABLED !== 'true' || !this.db.enabled) return;
    this.timer = setInterval(
      () => void this.tick().catch((err) => this.log.error({ err }, 'nudge job failed')),
      5 * 60_000,
    );
  }
  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async tick(): Promise<{ sent: number; rules: string[] } | { skipped: true }> {
    if (this.running) return { skipped: true };
    this.running = true;
    try {
      return await this.nudges.runDue();
    } finally {
      this.running = false;
    }
  }
}
