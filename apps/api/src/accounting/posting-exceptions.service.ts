import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { EXCEPTION_SOURCES, type ExceptionSource } from '@barakah/contracts';
import { AuditService } from '../audit/audit.service.js';
import { Clock } from '../common/clock.js';
import { DomainError } from '../common/domain-error.js';
import { DbService, type Tx } from '../db/db.service.js';
import { userById } from '../notifications/recipients.js';
import { fail } from './shared.js';

interface Actor {
  tenantId: string;
  userId: string;
}
export interface Failure {
  source: ExceptionSource;
  sourceId: string;
  title: string;
  reason: string;
  amount?: bigint;
  severity?: 'low' | 'medium' | 'high';
}

/**
 * What the system tried to post by itself and could not. Each one stays here, with who is looking into it and how often it
 * was tried, until it posts or someone says why it never will.
 */
@Injectable()
export class PostingExceptionsService {
  private readonly runners = new Map<ExceptionSource, (a: Actor, id: string) => Promise<unknown>>();
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(Clock) private readonly clock: Clock,
  ) {}

  /** Each service says here how one of its own is tried again. It throws when it still cannot be posted. */
  handle(source: ExceptionSource, retry: (a: Actor, sourceId: string) => Promise<unknown>) {
    this.runners.set(source, retry);
  }

  async report(tx: Tx, tenantId: string, f: Failure) {
    const severity = f.severity ?? (f.amount && f.amount >= 5_000_000n ? 'high' : 'medium');
    await tx.query(
      `INSERT INTO posting_exceptions (id, tenant_id, source, source_id, title, reason, amount_kobo, severity) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (tenant_id, source, source_id) WHERE status = 'open'
       DO UPDATE SET reason = EXCLUDED.reason, title = EXCLUDED.title, tries = posting_exceptions.tries + 1,
                     severity = CASE WHEN posting_exceptions.tries + 1 >= 3 THEN 'high' ELSE posting_exceptions.severity END,
                     last_at = now()`,
      [
        randomUUID(),
        tenantId,
        f.source,
        f.sourceId,
        f.title,
        f.reason,
        f.amount === undefined ? null : f.amount.toString(),
        severity,
      ],
    );
  }

  /** It posted after all, or there is nothing left to post. */
  async clear(tx: Tx, source: ExceptionSource, sourceId: string, by: string | null = null) {
    await tx.query(
      `UPDATE posting_exceptions SET status='resolved', closed_at=$3, closed_by=$4 WHERE source=$1 AND source_id=$2 AND status='open'`,
      [source, sourceId, this.clock.now().toISOString(), by],
    );
  }

  list(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const r = await tx.query(
        `SELECT x.*, o.name AS owner_name, c.name AS closed_name FROM posting_exceptions x
           LEFT JOIN users o ON o.id = x.owner_id LEFT JOIN users c ON c.id = x.closed_by
          ORDER BY (x.status = 'open') DESC, CASE WHEN x.status = 'open' THEN x.first_at END, x.closed_at DESC LIMIT 200`,
      );
      const now = this.clock.now().getTime();
      const people = await tx.query(
        `SELECT u.id, u.name FROM tenant_users t JOIN users u ON u.id = t.user_id WHERE t.status='active' ORDER BY u.name LIMIT 300`,
      );
      return {
        people: people.rows.map((p) => ({ id: p.id as string, name: p.name as string })),
        exceptions: r.rows.map((x) => {
          const s = EXCEPTION_SOURCES[x.source as ExceptionSource];
          const ageDays = Math.max(
            0,
            Math.floor((now - new Date(x.first_at).getTime()) / 86_400_000),
          );
          const rawSeverity = (x.severity as 'low' | 'medium' | 'high' | undefined) ?? 'medium';
          const severity =
            x.status === 'open' && (ageDays >= 7 || Number(x.tries) >= 3) ? 'high' : rawSeverity;
          return {
            id: x.id as string,
            source: x.source as ExceptionSource,
            label: s.label,
            href: s.href,
            title: x.title as string,
            reason: x.reason as string,
            severity,
            amountKobo: x.amount_kobo === null ? null : String(x.amount_kobo),
            status: x.status as 'open' | 'resolved' | 'dismissed',
            ownerId: x.owner_id as string | null,
            owner: x.owner_name as string | null,
            tries: Number(x.tries),
            firstAt: new Date(x.first_at).toISOString(),
            lastAt: new Date(x.last_at).toISOString(),
            ageDays,
            closedBy: x.closed_name as string | null,
            note: x.note as string | null,
            canRetry: this.runners.has(x.source as ExceptionSource),
          };
        }),
      };
    });
  }

  private async open(tx: Tx, id: string) {
    const x = (await tx.query(`SELECT * FROM posting_exceptions WHERE id=$1 FOR UPDATE`, [id]))
      .rows[0];
    if (!x) throw fail('NOT_FOUND', 404, 'That entry was not found');
    if (x.status !== 'open') throw fail('ALREADY_CLOSED', 409, 'This has already been dealt with');
    return x;
  }

  private log(tx: Tx, id: string, action: string, summary: string) {
    return this.audit.record(tx, {
      module: 'accounting',
      action: `posting_exception_${action}`,
      category: 'financial',
      entityType: 'posting_exception',
      entityId: id,
      summary,
    });
  }

  assign(a: Actor, id: string, ownerId: string | null) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const x = await this.open(tx, id);
      const who = ownerId ? await userById(tx, ownerId) : null;
      if (ownerId && !who)
        throw fail('NOT_A_MEMBER', 422, 'Choose someone who works in this business');
      await tx.query(`UPDATE posting_exceptions SET owner_id=$2 WHERE id=$1`, [id, ownerId]);
      await this.log(
        tx,
        id,
        'assigned',
        who ? `${x.title}: given to ${who.name}` : `${x.title}: given to nobody`,
      );
      return { id, ownerId };
    });
  }

  dismiss(a: Actor, id: string, note: string) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const x = await this.open(tx, id);
      await tx.query(
        `UPDATE posting_exceptions SET status='dismissed', closed_at=$2, closed_by=$3, note=$4 WHERE id=$1`,
        [id, this.clock.now().toISOString(), a.userId, note],
      );
      await this.log(tx, id, 'dismissed', `${x.title}: will not be posted (${note})`);
      return { id, status: 'dismissed' as const };
    });
  }

  async retry(a: Actor, id: string) {
    const x = await this.db.forTenant(a.tenantId, (tx) => this.open(tx, id));
    const source = x.source as ExceptionSource;
    const run = this.runners.get(source);
    if (!run) throw fail('CANNOT_RETRY', 409, 'Correct this where it was made');
    try {
      await run(a, x.source_id as string);
    } catch (e) {
      if (!(e instanceof DomainError)) throw e;
      await this.db.forTenant(a.tenantId, (tx) =>
        this.report(tx, a.tenantId, {
          source,
          sourceId: x.source_id as string,
          title: x.title as string,
          reason: e.message,
        }),
      );
      throw e;
    }
    return this.db.forTenant(a.tenantId, async (tx) => {
      await this.clear(tx, source, x.source_id as string, a.userId);
      await this.log(tx, id, 'resolved', `${x.title}: posted when tried again`);
      return { id, status: 'resolved' as const };
    });
  }
}
