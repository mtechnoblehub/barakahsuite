import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { z } from 'zod';
import { createPinnedSchema } from '../../announcements/pinned-announcements.js';
import { DomainError } from '../../common/domain-error.js';
import { Public } from '../../common/public.decorator.js';
import { ZodValidationPipe } from '../../common/zod.pipe.js';
import { PlatformAuditService } from './platform-audit.service.js';
import { PlatformDbService } from './platform-db.service.js';
import { PlatformGuard, type StaffRequest } from './platform.guard.js';
import { staffCan } from './staff-permissions.js';

const AUDIENCE = {
  businesses: 'businesses',
  partners: 'partners',
  everyone: 'businesses and partners',
};

const need = (req: StaffRequest) => {
  if (!staffCan(req.staff!.role, 'broadcasts:send', req.staff!.permissions))
    throw new DomainError('FORBIDDEN', 403, 'Your role cannot manage announcements.');
};

/** Pinned announcements: banners staff publish to the top of every page, and end when they are over. */
@Public()
@UseGuards(PlatformGuard)
@Controller('admin/pinned-announcements')
export class PlatformPinnedAnnouncementsController {
  constructor(
    @Inject(PlatformDbService) private readonly db: PlatformDbService,
    @Inject(PlatformAuditService) private readonly audit: PlatformAuditService,
  ) {}

  @Get()
  async list(@Req() req: StaffRequest) {
    need(req);
    return this.db.tx(async (tx) => {
      const { rows } = await tx.query(
        `SELECT a.id, a.audience, a.style, a.title, a.body, a.link_url, a.link_label,
                a.created_at::text, a.ended_at::text, c.name AS created_by_name, e.name AS ended_by_name
           FROM pinned_announcements a
           LEFT JOIN platform_users c ON c.id = a.created_by
           LEFT JOIN platform_users e ON e.id = a.ended_by
          ORDER BY a.ended_at IS NULL DESC, a.created_at DESC
          LIMIT 100`,
      );
      return {
        announcements: rows.map((r) => ({
          id: r.id,
          audience: r.audience,
          style: r.style,
          title: r.title,
          body: r.body,
          linkUrl: r.link_url,
          linkLabel: r.link_label,
          live: r.ended_at === null,
          createdAt: r.created_at,
          createdBy: r.created_by_name,
          endedAt: r.ended_at,
          endedBy: r.ended_by_name,
        })),
      };
    });
  }

  @Post()
  async create(
    @Req() req: StaffRequest,
    @Body(new ZodValidationPipe(createPinnedSchema)) body: z.infer<typeof createPinnedSchema>,
  ) {
    need(req);
    await this.db.tx(async (tx) => {
      const id = (
        await tx.query<{ id: string }>(
          `INSERT INTO pinned_announcements (audience, style, title, body, link_url, link_label, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
          [
            body.audience,
            body.style,
            body.title,
            body.body,
            body.link?.url ?? null,
            body.link?.label ?? null,
            req.staff!.id,
          ],
        )
      ).rows[0]!.id;
      await this.audit.record(tx, req.staff!, {
        action: 'pinned_announcement.published',
        entityType: 'pinned_announcement',
        entityId: id,
        summary: `Pinned "${body.title}" for ${AUDIENCE[body.audience]}`,
        ip: req.ip,
      });
    });
    return this.list(req);
  }

  @Post(':id/end')
  @HttpCode(200)
  async end(@Req() req: StaffRequest, @Param('id', new ParseUUIDPipe()) id: string) {
    need(req);
    await this.db.tx(async (tx) => {
      const r = (
        await tx.query<{ title: string }>(
          `UPDATE pinned_announcements SET ended_at = now(), ended_by = $2
            WHERE id = $1 AND ended_at IS NULL RETURNING title`,
          [id, req.staff!.id],
        )
      ).rows[0];
      if (!r) throw new DomainError('NOT_FOUND', 404, 'That announcement is not live.');
      await this.audit.record(tx, req.staff!, {
        action: 'pinned_announcement.ended',
        entityType: 'pinned_announcement',
        entityId: id,
        summary: `Ended the pinned announcement "${r.title}"`,
        ip: req.ip,
      });
    });
    return this.list(req);
  }
}
