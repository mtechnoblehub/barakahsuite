import { Inject, Injectable, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { Clock } from '../common/clock.js';
import { type Env, ENV } from '../config/env.js';
import { Logger } from '../logger/logger.js';
import { WorkerDbService } from '../notifications/worker-db.service.js';
import { VirtualAccountsService } from './virtual-accounts.service.js';

/** How often recent payments are read from the provider, in case a webhook was missed. */
const SYNC_EVERY_MS = 5 * 60_000;

/**
 * Background work: retries virtual accounts the provider could not open at sign-up, and reads recent payments
 * every few minutes so one whose webhook never arrived is still recorded.
 */
@Injectable()
export class VirtualAccountJobs implements OnApplicationBootstrap, OnModuleDestroy {
  private timer?: NodeJS.Timeout;
  private running = false;
  private lastSync = 0;

  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(WorkerDbService) private readonly worker: WorkerDbService,
    @Inject(VirtualAccountsService) private readonly va: VirtualAccountsService,
    @Inject(Clock) private readonly clock: Clock,
    @Inject(Logger) private readonly log: Logger,
  ) {}

  onApplicationBootstrap(): void {
    if (this.env.JOBS_ENABLED !== 'true' || !this.worker.enabled || !this.va.provider) return;
    this.timer = setInterval(
      () => void this.tick().catch((err) => this.log.error({ err }, 'virtual account job failed')),
      60_000,
    );
  }
  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async tick(): Promise<{ provisioned: number; synced: number }> {
    const out = { provisioned: 0, synced: 0 };
    if (this.running || !this.va.provider) return out;
    this.running = true;
    try {
      const now = this.clock.now();
      const due = (
        await this.worker.run((tx) =>
          tx.query<{ tenant_id: string }>(
            `SELECT tenant_id FROM virtual_accounts
              WHERE status = 'pending' AND next_attempt_at <= $1
              ORDER BY next_attempt_at LIMIT 50`,
            [now.toISOString()],
          ),
        )
      ).rows;
      for (const d of due) {
        if ((await this.va.provision(d.tenant_id)) === 'active') out.provisioned++;
      }
      if (now.getTime() - this.lastSync >= SYNC_EVERY_MS) {
        this.lastSync = now.getTime();
        out.synced = await this.va.sync();
      }
      return out;
    } finally {
      this.running = false;
    }
  }
}
