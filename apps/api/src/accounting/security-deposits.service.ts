import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  type AccountMappingKey,
  type DepositDirection,
  type securityDepositSchema,
  type settleDepositSchema,
} from '@barakah/contracts';
import type { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import type { PostingLine } from '../core/ledger/domain/posting.js';
import { EntryUndoRegistry, type UndoEntry, usedSince } from '../core/ledger/entry-undo.js';
import { PostingEngine } from '../core/ledger/posting.engine.js';
import { DbService, type Tx } from '../db/db.service.js';
import { formatNaira } from '../notifications/format.js';
import { holding, type Method } from './sales.logic.js';
import { bankCodeFor, ensureMapped, fail, lockContact, nextNumber } from './shared.js';

interface Actor {
  tenantId: string;
  userId: string;
}
const HELD = {
  paid: 'SECURITY_DEPOSIT_PAID',
  received: 'SECURITY_DEPOSIT_RECEIVED',
} as const satisfies Record<DepositDirection, AccountMappingKey>;

/**
 * Money given or taken as security, such as for rent or equipment. It is not a cost or an income: it is owed back until
 * it is returned, or kept for a reason.
 */
@Injectable()
export class SecurityDepositsService {
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(PostingEngine) private readonly posting: PostingEngine,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(EntryUndoRegistry) undo: EntryUndoRegistry,
  ) {
    undo.handle('security_deposit', { undo: (tx, _a, e) => this.undoDeposit(tx, e) });
    undo.handle('security_deposit_event', { undo: (tx, _a, e) => this.undoEvent(tx, e) });
  }

  private async rows(tx: Tx, id?: string) {
    const r = await tx.query(
      `SELECT d.*, d.deposit_date::text AS d, d.due_back::text AS due, c.name AS contact_name,
              (SELECT json_agg(json_build_object('id', e.id, 'kind', e.kind, 'date', e.event_date::text, 'amount', e.amount::text, 'note', e.note,
                                                 'entryId', e.entry_id, 'reversed', e.reversed_at IS NOT NULL) ORDER BY e.event_date, e.created_at)
                 FROM security_deposit_events e WHERE e.deposit_id = d.id) AS events
         FROM security_deposits d JOIN contacts c ON c.id = d.contact_id AND c.tenant_id = d.tenant_id
        WHERE $1::uuid IS NULL OR d.id = $1
        ORDER BY (d.status = 'posted' AND d.settled < d.amount) DESC, d.deposit_date DESC, d.created_at DESC LIMIT 300`,
      [id ?? null],
    );
    return r.rows.map((x) => ({
      id: x.id as string,
      number: x.number as string,
      direction: x.direction as DepositDirection,
      contact: { id: x.contact_id as string, name: x.contact_name as string },
      date: x.d as string,
      dueBack: x.due as string | null,
      amount: String(x.amount),
      left: x.status === 'posted' ? (BigInt(x.amount) - BigInt(x.settled)).toString() : '0',
      description: x.description as string,
      status: x.status as 'posted' | 'reversed',
      entryId: x.entry_id as string,
      events: (x.events ?? []) as Array<{
        id: string;
        kind: 'returned' | 'kept';
        date: string;
        amount: string;
        note: string;
        entryId: string;
        reversed: boolean;
      }>,
    }));
  }

  list(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const deposits = await this.rows(tx);
      const held = (d: DepositDirection) =>
        deposits
          .filter((x) => x.direction === d)
          .reduce((s, x) => s + BigInt(x.left), 0n)
          .toString();
      return { deposits, held: { paid: held('paid'), received: held('received') } };
    });
  }

  private log(tx: Tx, id: string, action: string, summary: string, amount: bigint) {
    return this.audit.record(tx, {
      module: 'accounting',
      action: `security_deposit_${action}`,
      category: 'financial',
      entityType: 'security_deposit',
      entityId: id,
      summary,
      changes: { amount: { from: null, to: amount.toString() } },
    });
  }

  create(a: Actor, i: z.infer<typeof securityDepositSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const c = await lockContact(tx, i.contactId, 'any');
      const key = HELD[i.direction];
      await ensureMapped(tx, a.tenantId, [key]);
      const id = randomUUID();
      const number = await nextNumber(tx, a.tenantId, 'security_deposit', 'DEP-');
      const amount = BigInt(i.amount);
      const bank = holding(i.method as Method, await bankCodeFor(tx, i.method, i.bankAccountId));
      const paid = i.direction === 'paid';
      const entry = await this.posting.post(tx, a.tenantId, {
        entryDate: i.date,
        sourceType: 'security_deposit',
        sourceId: id,
        currency: 'NGN',
        memo: `Security deposit ${number} ${paid ? 'paid to' : 'from'} ${c.name}: ${i.description}`,
        postedBy: a.userId,
        journalType: paid ? 'J08' : i.method === 'cash' ? 'J07' : 'J09',
        lines: paid
          ? [
              { accountKey: key, debit: amount, contactId: c.id },
              { ...bank, credit: amount },
            ]
          : [
              { ...bank, debit: amount },
              { accountKey: key, credit: amount, contactId: c.id },
            ],
      });
      await tx.query(
        `INSERT INTO security_deposits (id, tenant_id, number, direction, contact_id, deposit_date, due_back, amount, method, bank_account_id, description, entry_id, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [
          id,
          a.tenantId,
          number,
          i.direction,
          c.id,
          i.date,
          i.dueBack ?? null,
          amount.toString(),
          i.method,
          i.bankAccountId ?? null,
          i.description,
          entry.id,
          a.userId,
        ],
      );
      await this.log(
        tx,
        id,
        'recorded',
        `Security deposit ${number} ${paid ? 'paid to' : 'received from'} ${c.name}`,
        amount,
      );
      return (await this.rows(tx, id))[0]!;
    });
  }

  settle(a: Actor, id: string, i: z.infer<typeof settleDepositSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const d = (
        await tx.query(
          `SELECT *, deposit_date::text AS d FROM security_deposits WHERE id=$1 FOR UPDATE`,
          [id],
        )
      ).rows[0];
      if (!d) throw fail('DEPOSIT_NOT_FOUND', 404, 'Deposit not found');
      const amount = BigInt(i.amount);
      const left = d.status === 'posted' ? BigInt(d.amount) - BigInt(d.settled) : 0n;
      if (amount > left)
        throw fail('MORE_THAN_HELD', 409, `Only ${formatNaira(left)} of ${d.number} is still held`);
      if (i.date < d.d) throw fail('INVALID_DATE', 422, `The deposit was made on ${d.d}`);
      const paid = d.direction === 'paid';
      let other: PostingLine;
      if (i.kind === 'returned')
        other = holding(i.method as Method, await bankCodeFor(tx, i.method, i.bankAccountId));
      else {
        // kept by the other party it is a cost; kept by us it is an income, or pays what they owe
        const types = paid ? ['expense'] : ['income', 'liability'];
        const x = (
          await tx.query(
            `SELECT code FROM accounts WHERE id=$1 AND type = ANY($2::text[]) AND is_active AND NOT is_control AND subtype IS DISTINCT FROM 'header'`,
            [i.accountId, types],
          )
        ).rows[0];
        if (!x)
          throw fail(
            'INVALID_ACCOUNT',
            422,
            paid ? 'Choose a cost account' : 'Choose an income account, or one for money you owe',
          );
        other = { accountCode: x.code as string };
      }
      const held = { accountKey: HELD[d.direction as DepositDirection], contactId: d.contact_id };
      const eventId = randomUUID();
      const entry = await this.posting.post(tx, a.tenantId, {
        entryDate: i.date,
        sourceType: 'security_deposit_event',
        sourceId: eventId,
        currency: 'NGN',
        memo: `Security deposit ${d.number} ${i.kind}: ${i.note}`,
        postedBy: a.userId,
        journalType: 'J21',
        lines: paid
          ? [
              { ...other, debit: amount },
              { ...held, credit: amount },
            ]
          : [
              { ...held, debit: amount },
              { ...other, credit: amount },
            ],
      });
      await tx.query(
        `INSERT INTO security_deposit_events (id, tenant_id, deposit_id, kind, event_date, amount, note, entry_id, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [eventId, a.tenantId, id, i.kind, i.date, amount.toString(), i.note, entry.id, a.userId],
      );
      await tx.query(`UPDATE security_deposits SET settled = settled + $2 WHERE id=$1`, [
        id,
        amount.toString(),
      ]);
      await this.log(tx, id, i.kind, `Security deposit ${d.number} ${i.kind}: ${i.note}`, amount);
      return (await this.rows(tx, id))[0]!;
    });
  }

  private async undoDeposit(tx: Tx, e: UndoEntry) {
    const d = (
      await tx.query(
        `SELECT id, number, settled FROM security_deposits WHERE entry_id=$1 FOR UPDATE`,
        [e.id],
      )
    ).rows[0];
    if (d && BigInt(d.settled) > 0n)
      throw usedSince(`Part of ${d.number} was returned or kept. Reverse that first`);
    await tx.query(`UPDATE security_deposits SET status='reversed' WHERE entry_id=$1`, [e.id]);
    return {};
  }

  private async undoEvent(tx: Tx, e: UndoEntry) {
    const x = (
      await tx.query(
        `UPDATE security_deposit_events SET reversed_at=now() WHERE entry_id=$1 AND reversed_at IS NULL RETURNING deposit_id, amount`,
        [e.id],
      )
    ).rows[0];
    if (x)
      await tx.query(`UPDATE security_deposits SET settled = settled - $2 WHERE id=$1`, [
        x.deposit_id,
        x.amount,
      ]);
    return {};
  }
}
