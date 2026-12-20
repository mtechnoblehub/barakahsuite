import { Controller, Get, Inject } from '@nestjs/common';
import { AllowWhenReadOnly, TenantMember } from '../access/require.decorators.js';
import { DbService } from '../db/db.service.js';
import { LIVE_SQL, toView } from './pinned-announcements.js';

/** The pinned banners for businesses: shown at the top of every page of the business app until staff end them. */
@Controller('announcements')
export class AnnouncementsController {
  constructor(@Inject(DbService) private readonly db: DbService) {}

  @Get('pinned')
  @TenantMember()
  @AllowWhenReadOnly()
  async pinned() {
    const rows = await this.db.withoutTenant(
      async (tx) => (await tx.query(LIVE_SQL, ['businesses'])).rows,
    );
    return { announcements: rows.map(toView) };
  }
}
