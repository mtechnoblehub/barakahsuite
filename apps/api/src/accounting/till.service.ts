import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type {
  classifySurplusSchema,
  closeTillSchema,
  decisionSchema,
  openTillSchema,
} from '@barakah/contracts';
import type { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { Clock } from '../common/clock.js';
import { PostingEngine } from '../core/ledger/posting.engine.js';
import { DbService, type Tx } from '../db/db.service.js';
import { assertSecondPerson } from './adjustments.service.js';
import { ensureMapped, fail, lagosDate, nextNumber, resolveBranch } from './shared.js';

interface Actor {
  tenantId: string;
  userId: string;
}

/**
 * A cashier's turn at the till: the float it starts with, and the cash counted at the end beside what the books say
 * should be there. A difference reaches the books only once someone else has agreed it.
 */
@Injectable()
export class TillService {
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(PostingEngine) private readonly posting: PostingEngine,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(Clock) private readonly clock: Clock,
  ) {}

  private async view(tx: Tx, where: string, params: unknown[]) {
    const r = await tx.query(
      `SELECT s.*, u.name AS cashier, b.name AS branch_name, d.name AS decided_name FROM till_sessions s
         JOIN users u ON u.id = s.user_id LEFT JOIN branches b ON b.id = s.branch_id LEFT JOIN users d ON d.id = s.decided_by
        WHERE ${where} ORDER BY (s.status = 'counted') DESC, s.opened_at DESC LIMIT 100`,
      params,
    );
    return r.rows.map((x) => ({
      id: x.id as string,
      number: x.number as string,
      cashier: { id: x.user_id as string, name: x.cashier as string },
      branch: x.branch_name as string | null,
      openedAt: x.opened_at as string,
      openingFloat: String(x.opening_float),
      closedAt: x.closed_at as string | null,
      expected: x.expected === null ? null : String(x.expected),
      counted: x.counted === null ? null : String(x.counted),
      difference:
        x.counted === null ? null : (BigInt(x.counted) - BigInt(x.expected as string)).toString(),
      note: x.note as string | null,
      status: x.status as 'open' | 'counted' | 'closed',
      entryId: x.variance_entry_id as string | null,
      decidedBy: x.decided_name as string | null,
      decisionNote: x.decision_note as string | null,
      /** extra cash nobody has explained yet */
      surplusHeld: String(x.surplus_held),
    }));
  }

  list(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => ({
      sessions: await this.view(tx, 'true', []),
    }));
  }

  /** The person's own open till. What should be in it is not said: they count first. */
  current(a: Actor) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const own = await this.view(tx, `s.user_id=$1 AND s.status='open'`, [a.userId]);
      const accounts = await tx.query(
        `SELECT id, code, name FROM accounts WHERE subtype IN ('cash','bank') AND is_active AND NOT is_control
            AND id IS DISTINCT FROM (SELECT account_id FROM account_mappings WHERE key='CASH') ORDER BY code`,
      );
      return {
        session: own[0] ?? null,
        floatFrom: accounts.rows as Array<{ id: string; code: string; name: string }>,
      };
    });
  }

  async open(a: Actor, i: z.infer<typeof openTillSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`till:${a.userId}`]);
      if (
        (
          await tx.query(`SELECT 1 FROM till_sessions WHERE user_id=$1 AND status='open'`, [
            a.userId,
          ])
        ).rowCount
      )
        throw fail('TILL_ALREADY_OPEN', 409, 'Your till is already open');
      const amount = BigInt(i.openingFloat);
      const branchId = await resolveBranch(tx, i.branchId);
      const id = randomUUID();
      const number = await nextNumber(tx, a.tenantId, 'till_session', 'TILL-');
      let entryId: string | null = null;
      if (i.floatAccountId && amount > 0n) {
        const from = (
          await tx.query(
            `SELECT code FROM accounts WHERE id=$1 AND subtype IN ('cash','bank') AND is_active AND NOT is_control
                AND id IS DISTINCT FROM (SELECT account_id FROM account_mappings WHERE key='CASH')`,
            [i.floatAccountId],
          )
        ).rows[0];
        if (!from) throw fail('INVALID_FLOAT_ACCOUNT', 422, 'Choose another cash or bank account');
        const entry = await this.posting.post(tx, a.tenantId, {
          entryDate: lagosDate(this.clock.now()),
          sourceType: 'till_float',
          sourceId: id,
          branchId: branchId ?? undefined,
          currency: 'NGN',
          memo: `Opening float for ${number}`,
          postedBy: a.userId,
          journalType: 'J11',
          lines: [
            { accountKey: 'CASH', debit: amount, branchId: branchId ?? undefined },
            { accountCode: from.code, credit: amount, branchId: branchId ?? undefined },
          ],
        });
        entryId = entry.id;
      }
      await tx.query(
        `INSERT INTO till_sessions (id, tenant_id, number, user_id, branch_id, opening_float, float_account_id, float_entry_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [
          id,
          a.tenantId,
          number,
          a.userId,
          branchId,
          amount.toString(),
          entryId ? i.floatAccountId : null,
          entryId,
        ],
      );
      await this.log(tx, 'till_opened', id, `Till ${number} opened`);
      return (await this.view(tx, 's.id=$1', [id]))[0]!;
    });
  }

  /** The float and all the cash this person took in or paid out since the till was opened, as the books have it. */
  private async expected(tx: Tx, s: { user_id: string; opened_at: string; opening_float: string }) {
    const r = await tx.query(
      `SELECT COALESCE(SUM(l.debit - l.credit), 0) AS net FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id
        WHERE l.account_id = (SELECT account_id FROM account_mappings WHERE key='CASH')
          AND e.posted_by = $1 AND e.posted_at > $2 AND e.source_type NOT IN ('till_float','till_difference','till_surplus')`,
      [s.user_id, s.opened_at],
    );
    return BigInt(s.opening_float) + BigInt(r.rows[0].net);
  }

  async close(a: Actor, id: string, i: z.infer<typeof closeTillSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const s = (
        await tx.query(
          `SELECT *, opened_at::text AS opened_at FROM till_sessions WHERE id=$1 FOR UPDATE`,
          [id],
        )
      ).rows[0];
      if (!s || s.user_id !== a.userId) throw fail('TILL_NOT_FOUND', 404, 'That is not your till');
      if (s.status !== 'open') throw fail('TILL_CLOSED', 409, 'This till is already closed');
      const expected = await this.expected(tx, s);
      const counted = BigInt(i.counted);
      const agrees = counted === expected;
      if (!agrees && !i.note)
        throw fail(
          'NOTE_REQUIRED',
          422,
          'What you counted is not what the books expect. Count again, or say what may have happened',
        );
      await tx.query(
        `UPDATE till_sessions SET status=$2, closed_at=now(), expected=$3, counted=$4, note=$5 WHERE id=$1`,
        [
          id,
          agrees ? 'closed' : 'counted',
          expected.toString(),
          counted.toString(),
          i.note ?? null,
        ],
      );
      await this.log(
        tx,
        'till_counted',
        id,
        `Till ${s.number} counted${agrees ? ', and it agrees' : ', with a difference'}`,
        { from: expected.toString(), to: counted.toString() },
      );
      return (await this.view(tx, 's.id=$1', [id]))[0]!;
    });
  }

  /** Agree a difference, which records it, or send the till back to be counted again. */
  async decide(a: Actor, id: string, i: z.infer<typeof decisionSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const s = (await tx.query(`SELECT * FROM till_sessions WHERE id=$1 FOR UPDATE`, [id]))
        .rows[0];
      if (!s) throw fail('TILL_NOT_FOUND', 404, 'Till not found');
      if (s.status !== 'counted')
        throw fail('NOTHING_TO_DECIDE', 409, 'This till has no difference waiting');
      const now = this.clock.now().toISOString();
      if (i.decision === 'rejected') {
        if (
          (
            await tx.query(`SELECT 1 FROM till_sessions WHERE user_id=$1 AND status='open'`, [
              s.user_id,
            ])
          ).rowCount
        )
          throw fail(
            'TILL_ALREADY_OPEN',
            409,
            'The cashier has opened another till since, so this one cannot be counted again',
          );
        await tx.query(
          `UPDATE till_sessions SET status='open', closed_at=NULL, expected=NULL, counted=NULL, decided_by=$2, decided_at=$3, decision_note=$4 WHERE id=$1`,
          [id, a.userId, now, i.note ?? null],
        );
        await this.log(tx, 'till_sent_back', id, `Till ${s.number} sent back: ${i.note}`);
        return (await this.view(tx, 's.id=$1', [id]))[0]!;
      }
      await assertSecondPerson(tx, a.userId, s.user_id);
      const diff = BigInt(s.counted) - BigInt(s.expected);
      const size = diff < 0n ? -diff : diff;
      // Money short is a cost. Money over belongs to someone: it waits as money of unknown origin until that is known.
      await ensureMapped(tx, a.tenantId, [diff < 0n ? 'CASH_VARIANCE' : 'UNIDENTIFIED_RECEIPTS']);
      const branchId = (s.branch_id as string | null) ?? undefined;
      const entry = await this.posting.post(tx, a.tenantId, {
        entryDate: lagosDate(new Date(s.closed_at)),
        sourceType: 'till_difference',
        sourceId: id,
        branchId,
        currency: 'NGN',
        memo: `Cash ${diff < 0n ? 'short' : 'over'} at ${s.number}`,
        postedBy: a.userId,
        journalType: 'J21',
        lines:
          diff < 0n
            ? [
                { accountKey: 'CASH_VARIANCE', debit: size, branchId },
                { accountKey: 'CASH', credit: size, branchId },
              ]
            : [
                { accountKey: 'CASH', debit: size, branchId },
                { accountKey: 'UNIDENTIFIED_RECEIPTS', credit: size, branchId },
              ],
      });
      await tx.query(
        `UPDATE till_sessions SET status='closed', variance_entry_id=$2, decided_by=$3, decided_at=$4, decision_note=$5, surplus_held=$6 WHERE id=$1`,
        [id, entry.id, a.userId, now, i.note ?? null, (diff > 0n ? diff : 0n).toString()],
      );
      await this.log(tx, 'till_difference_agreed', id, `Difference at till ${s.number} agreed`, {
        from: String(s.expected),
        to: String(s.counted),
      });
      return (await this.view(tx, 's.id=$1', [id]))[0]!;
    });
  }

  /** Someone found out what the extra cash was: a sale not rung up, or money owed back to a customer. */
  async classify(a: Actor, id: string, i: z.infer<typeof classifySurplusSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const s = (
        await tx.query(
          `SELECT *, (closed_at AT TIME ZONE 'Africa/Lagos')::date::text AS day FROM till_sessions WHERE id=$1 FOR UPDATE`,
          [id],
        )
      ).rows[0];
      if (!s) throw fail('TILL_NOT_FOUND', 404, 'Till not found');
      const held = BigInt(s.surplus_held);
      if (held === 0n)
        throw fail('NOTHING_HELD', 409, 'No extra cash from this till is waiting to be explained');
      const today = lagosDate(this.clock.now());
      const date = i.date ?? today;
      if (date > today) throw fail('FUTURE_DATE', 422, 'Choose today or an earlier date');
      if (date < s.day) throw fail('INVALID_DATE', 422, `The till was closed on ${s.day}`);
      const to = (
        await tx.query(
          `SELECT id, code, name FROM accounts WHERE id=$1 AND type IN ('income','liability') AND is_active AND NOT is_control
              AND subtype IS DISTINCT FROM 'header' AND id IS DISTINCT FROM (SELECT account_id FROM account_mappings WHERE key='UNIDENTIFIED_RECEIPTS')`,
          [i.accountId],
        )
      ).rows[0];
      if (!to)
        throw fail('INVALID_ACCOUNT', 422, 'Choose an income account, or one for money you owe');
      const branchId = (s.branch_id as string | null) ?? undefined;
      const entry = await this.posting.post(tx, a.tenantId, {
        entryDate: date,
        sourceType: 'till_surplus',
        sourceId: id,
        branchId,
        currency: 'NGN',
        memo: `Extra cash at ${s.number}: ${i.note}`,
        postedBy: a.userId,
        journalType: 'J21',
        lines: [
          { accountKey: 'UNIDENTIFIED_RECEIPTS', debit: held, branchId },
          { accountCode: to.code, credit: held, branchId },
        ],
      });
      await tx.query(
        `UPDATE till_sessions SET surplus_held=0, surplus_entry_id=$2, surplus_account_id=$3 WHERE id=$1`,
        [id, entry.id, to.id],
      );
      await this.log(
        tx,
        'till_surplus_explained',
        id,
        `Extra cash at till ${s.number} moved to ${to.code} ${to.name}: ${i.note}`,
      );
      return (await this.view(tx, 's.id=$1', [id]))[0]!;
    });
  }

  private log(
    tx: Tx,
    action: string,
    id: string,
    summary: string,
    cash?: { from: string; to: string },
  ) {
    return this.audit.record(tx, {
      module: 'accounting',
      action,
      category: 'financial',
      entityType: 'till_session',
      entityId: id,
      summary,
      ...(cash ? { changes: { cash } } : {}),
    });
  }
}
