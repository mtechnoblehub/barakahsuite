import { Module } from '@nestjs/common';
import { PlatformModule } from '../platform/admin/platform.module.js';
import { AdminNudgesController, MyNudgesController } from './nudges.controller.js';
import { NudgesJobs } from './nudges.jobs.js';
import { NudgesService } from './nudges.service.js';
import { PushService } from './push.service.js';

/** Activity-based nudges: browser push and the in-app bell, set up by staff. */
@Module({
  imports: [PlatformModule],
  controllers: [MyNudgesController, AdminNudgesController],
  providers: [PushService, NudgesService, NudgesJobs],
  exports: [NudgesService, NudgesJobs],
})
export class NudgesModule {}
