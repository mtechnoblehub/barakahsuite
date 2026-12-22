import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { DomainError } from '../../common/domain-error.js';
import { likePattern } from '../../accounting/shared.js';
import { PlatformAuditService } from './platform-audit.service.js';
import { PlatformDbService } from './platform-db.service.js';
import type { StaffProfile } from './platform-auth.service.js';

export type EnquirySource =
  | 'website'
  | 'phone'
  | 'whatsapp'
  | 'referral'
  | 'salesperson'
  | 'walk_in'
  | 'other';

export interface EnquiryRow {
  id: string;
  kind: string;
  source: EnquirySource;
  name: string;
  email: string | null;
  phone: string | null;
  business: string | null;
  referredBy: string | null;
  message: string | null;
  createdAt: string;
  recordedBy: string | null;
  handledAt: string | null;
  handledBy: string | null;
  demoCompletedAt: string | null;
  demoCompletedBy: string | null;
}

export interface CreateEnquiryInput {
  kind?: 'demo' | 'contact';
  source: Exclude<EnquirySource, 'website'>;
  name: string;
  email?: string;
  phone?: string;
  business?: string;
  referredBy?: string;
  message?: string;
  demoCompleted?: boolean;
  completedByStaffId?: string;
}

@Injectable()
export class PlatformDirectoryService {
  constructor(
    @Inject(PlatformDbService) private readonly db: PlatformDbService,
    @Inject(PlatformAuditService) private readonly audit: PlatformAuditService,
  ) {}

  async enquiries(q: {
    status: 'waiting' | 'handled' | 'all';
    search?: string;
    limit: number;
    offset: number;
  }): Promise<{
    enquiries: EnquiryRow[];
    more: boolean;
    waiting: number;
    staff: Array<{ id: string; name: string }>;
  }> {
    const like = likePattern(q.search);
    return this.db.tx(async (tx) => {
      const r = await tx.query(
        `SELECT e.id, e.kind, e.source, e.name, e.email, e.phone, e.business, e.referred_by, e.message, e.created_at,
                ru.name AS recorded_by,
                e.handled_at, pu.name AS handled_by,
                e.demo_completed_at, du.name AS demo_completed_by
           FROM enquiries e
           LEFT JOIN platform_users ru ON ru.id = e.recorded_by
           LEFT JOIN platform_users pu ON pu.id = e.handled_by
           LEFT JOIN platform_users du ON du.id = e.demo_completed_by
          WHERE ($1::text = 'all' OR ($1 = 'waiting' AND e.handled_at IS NULL) OR ($1 = 'handled' AND e.handled_at IS NOT NULL))
            AND ($2::text IS NULL OR e.name ILIKE $2 OR e.email ILIKE $2 OR e.phone ILIKE $2 OR e.business ILIKE $2 OR e.referred_by ILIKE $2 OR e.message ILIKE $2)
          ORDER BY e.created_at DESC, e.id LIMIT $3 OFFSET $4`,
        [q.status, like, q.limit + 1, q.offset],
      );
      const waiting = Number(
        (await tx.query(`SELECT count(*)::int AS n FROM enquiries WHERE handled_at IS NULL`))
          .rows[0].n,
      );
      const staffRows = (
        await tx.query<{ id: string; name: string }>(
          `SELECT id, name FROM platform_users WHERE status = 'active' ORDER BY name ASC`,
        )
      ).rows;
      return {
        enquiries: r.rows.slice(0, q.limit).map((x) => ({
          id: x.id,
          kind: x.kind,
          source: (x.source ?? 'website') as EnquirySource,
          name: x.name,
          email: x.email ?? null,
          phone: x.phone,
          business: x.business,
          referredBy: x.referred_by ?? null,
          message: x.message,
          createdAt: (x.created_at as Date).toISOString(),
          recordedBy: x.recorded_by ?? null,
          handledAt: x.handled_at ? (x.handled_at as Date).toISOString() : null,
          handledBy: x.handled_by,
          demoCompletedAt: x.demo_completed_at ? (x.demo_completed_at as Date).toISOString() : null,
          demoCompletedBy: x.demo_completed_by ?? null,
        })),
        more: r.rows.length > q.limit,
        waiting,
        staff: staffRows,
      };
    });
  }

  async createEnquiry(
    staff: StaffProfile,
    input: CreateEnquiryInput,
    ip?: string,
  ): Promise<{ id: string }> {
    const id = randomUUID();
    const kind = input.kind ?? 'demo';
    const done = kind === 'demo' && Boolean(input.demoCompleted);
    const nowIso = new Date().toISOString();
    const email = input.email?.trim() ? input.email.trim().toLowerCase() : null;
    const phone = input.phone?.trim() || null;
    const business = input.business?.trim() || null;
    const referredBy = input.referredBy?.trim() || null;
    const message = input.message?.trim() || null;

    await this.db.tx(async (tx) => {
      let completedById = staff.id;
      let completedByName = staff.name;
      if (done && input.completedByStaffId && input.completedByStaffId !== staff.id) {
        const target = (
          await tx.query<{ id: string; name: string }>(
            `SELECT id, name FROM platform_users WHERE id = $1 AND status = 'active'`,
            [input.completedByStaffId],
          )
        ).rows[0];
        if (!target) {
          throw new DomainError('INVALID_STAFF', 422, 'Selected staff member was not found');
        }
        completedById = target.id;
        completedByName = target.name;
      }

      await tx.query(
        `INSERT INTO enquiries (
           id, kind, source, name, email, phone, business, referred_by, message,
           recorded_by, handled_at, handled_by, demo_completed_at, demo_completed_by
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8, $9,
           $10, $11, $12, $13, $14
         )`,
        [
          id,
          kind,
          input.source,
          input.name.trim(),
          email,
          phone,
          business,
          referredBy,
          message,
          staff.id,
          done ? nowIso : null,
          done ? staff.id : null,
          done ? nowIso : null,
          done ? completedById : null,
        ],
      );
      await this.audit.record(tx, staff, {
        action: done ? 'demo_completed' : 'enquiry_logged',
        entityType: 'enquiry',
        entityId: id,
        summary: `Logged ${kind} (${input.source}) for ${input.name.trim()}${business ? ` · ${business}` : ''}${done ? ` (completed by ${completedByName})` : ''}`,
        ip,
      });
    });

    return { id };
  }

  async setHandled(
    staff: StaffProfile,
    id: string,
    input: { handled?: boolean; demoCompleted?: boolean; completedByStaffId?: string },
    ip?: string,
  ): Promise<void> {
    await this.db.tx(async (tx) => {
      const e = (
        await tx.query<{
          name: string;
          kind: string;
          handled_at: Date | null;
          demo_completed_at: Date | null;
        }>(
          `SELECT name, kind, handled_at, demo_completed_at FROM enquiries WHERE id = $1 FOR UPDATE`,
          [id],
        )
      ).rows[0];
      if (!e) throw new DomainError('NOT_FOUND', 404, 'That request was not found');

      if (input.demoCompleted !== undefined) {
        const done = input.demoCompleted;
        const nowIso = new Date().toISOString();
        let completedById = staff.id;
        let completedByName = staff.name;
        if (done && input.completedByStaffId && input.completedByStaffId !== staff.id) {
          const target = (
            await tx.query<{ id: string; name: string }>(
              `SELECT id, name FROM platform_users WHERE id = $1 AND status = 'active'`,
              [input.completedByStaffId],
            )
          ).rows[0];
          if (!target) {
            throw new DomainError('INVALID_STAFF', 422, 'Selected staff member was not found');
          }
          completedById = target.id;
          completedByName = target.name;
        }
        await tx.query(
          `UPDATE enquiries
              SET demo_completed_at = $2,
                  demo_completed_by = $3,
                  handled_at = CASE WHEN $4::boolean THEN COALESCE(handled_at, $2) ELSE handled_at END,
                  handled_by = CASE WHEN $4::boolean THEN COALESCE(handled_by, $5) ELSE handled_by END
            WHERE id = $1`,
          [id, done ? nowIso : null, done ? completedById : null, done, staff.id],
        );
        await this.audit.record(tx, staff, {
          action: done ? 'demo_completed' : 'demo_unmarked',
          entityType: 'enquiry',
          entityId: id,
          summary: `${done ? `Marked demo completed (credited to ${completedByName})` : 'Cleared demo completion'} for request from ${e.name}`,
          ip,
        });
        return;
      }

      if (input.handled === undefined || Boolean(e.handled_at) === input.handled) return;
      await tx.query(`UPDATE enquiries SET handled_at = $2, handled_by = $3 WHERE id = $1`, [
        id,
        input.handled ? new Date().toISOString() : null,
        input.handled ? staff.id : null,
      ]);
      await this.audit.record(tx, staff, {
        action: input.handled ? 'request_handled' : 'request_reopened',
        entityType: 'enquiry',
        entityId: id,
        summary: `${input.handled ? 'Marked as dealt with' : 'Reopened'}: ${e.kind === 'demo' ? 'demo' : 'contact'} request from ${e.name}`,
        ip,
      });
    });
  }
}
