import { Inject, Injectable, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { Clock } from '../common/clock.js';
import { type Env, ENV } from '../config/env.js';
import { Logger } from '../logger/logger.js';
import { PartnerCommissionService } from './partner-commission.service.js';

const DAY = 86_400_000;

/**
 * Once a day, brings every partner's tier up to date with their paying businesses, so a tier moves (up or down)
 * even when no new payment comes in. Tiers also update after each commission and when a partner opens their
 * dashboard.
 */
@Injectable()
export class PartnerTierJobs implements OnApplicationBootstrap, OnModuleDestroy {
  private timer?: NodeJS.Timeout;
  private running = false;
  private lastRun = 0;

  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(PartnerCommissionService) private readonly commissions: PartnerCommissionService,
    @Inject(Clock) private readonly clock: Clock,
    @Inject(Logger) private readonly log: Logger,
  ) {}

  onApplicationBootstrap(): void {
    if (this.env.JOBS_ENABLED !== 'true') return;
    this.timer = setInterval(
      () => void this.tick().catch((err) => this.log.error({ err }, 'partner tier job failed')),
      60 * 60_000,
    );
  }
  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** Runs the pass if a day has gone by since the last one; `force` runs it now. */
  async tick(force = false): Promise<{ changed: number } | { skipped: true }> {
    const now = this.clock.now().getTime();
    if (this.running || (!force && now - this.lastRun < DAY)) return { skipped: true };
    this.running = true;
    try {
      const changed = await this.commissions.refreshAllTiers();
      this.lastRun = now;
      if (changed) this.log.info({ changed }, 'partner tiers updated');
      return { changed };
    } finally {
      this.running = false;
    }
  }
}
