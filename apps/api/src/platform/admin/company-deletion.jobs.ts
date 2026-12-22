import { Inject, Injectable, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { type Env, ENV } from '../../config/env.js';
import { Logger } from '../../logger/logger.js';
import { CompanyOperations } from './company-operations.js';
import { PlatformDbService } from './platform-db.service.js';

/**
 * Every hour, closes for good each deleted business whose 30 days to be restored have run out. Its records stay;
 * it just can no longer be restored.
 */
@Injectable()
export class CompanyDeletionJobs implements OnApplicationBootstrap, OnModuleDestroy {
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(PlatformDbService) private readonly db: PlatformDbService,
    @Inject(CompanyOperations) private readonly ops: CompanyOperations,
    @Inject(Logger) private readonly log: Logger,
  ) {}

  onApplicationBootstrap(): void {
    if (this.env.JOBS_ENABLED !== 'true' || !this.db.enabled) return;
    const run = () =>
      void this.tick().catch((err) => this.log.error({ err }, 'company deletion job failed'));
    this.timer = setInterval(run, 60 * 60_000);
    setTimeout(run, 60_000).unref(); // and once shortly after start, so a restart does not delay it an hour
  }
  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async tick(): Promise<{ closed: number } | { skipped: true }> {
    if (this.running) return { skipped: true };
    this.running = true;
    try {
      const closed = await this.db.tx((tx) => this.ops.closeExpiredDeletions(tx));
      if (closed) this.log.info({ closed }, 'deleted businesses closed for good');
      return { closed };
    } finally {
      this.running = false;
    }
  }
}
