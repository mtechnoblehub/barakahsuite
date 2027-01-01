import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type { Tx } from '../../db/db.service.js';
import { DomainError } from '../../common/domain-error.js';

export interface UndoEntry {
  id: string;
  sourceType: string;
  sourceId: string;
}
export interface UndoActor {
  tenantId: string;
  userId: string;
}
export interface UndoHandler {
  /** Left out when every entry of this source can be undone. */
  can?(tx: Tx, e: UndoEntry): Promise<boolean>;
  /**
   * Puts the register back to how it was before the entry, or refuses. The entry itself is reversed afterwards;
   * `also` names others that belong to the same event and go with it.
   */
  undo(tx: Tx, a: UndoActor, e: UndoEntry, on: { date: string }): Promise<{ also?: string[] }>;
}

/** How each kind of entry with a register behind it is undone. The service that posts a kind says so here. */
@Injectable()
export class EntryUndoRegistry {
  private readonly handlers = new Map<string, UndoHandler>();

  handle(sourceTypes: string | readonly string[], h: UndoHandler) {
    for (const t of typeof sourceTypes === 'string' ? [sourceTypes] : sourceTypes)
      this.handlers.set(t, h);
  }

  async find(tx: Tx, e: UndoEntry): Promise<UndoHandler | null> {
    const h = this.handlers.get(e.sourceType);
    return h && (!h.can || (await h.can(tx, e))) ? h : null;
  }
}

export const usedSince = (msg: string) => new DomainError('USED_SINCE', 409, msg);

/** Something recorded again after it was undone needs an entry of its own, and a source has only one entry ever. */
export async function freshSource(tx: Tx, sourceType: string, id: string): Promise<string> {
  const used = await tx.query(
    `SELECT 1 FROM journal_entries WHERE source_type = $1 AND source_id = $2 LIMIT 1`,
    [sourceType, id],
  );
  return used.rowCount ? randomUUID() : id;
}

export type RegisterEventKind =
  | 'cwip_spend'
  | 'intangible_spend'
  | 'intangible_amortisation'
  | 'production_overhead'
  | 'aum_fee';

export async function addRegisterEvent(
  tx: Tx,
  a: UndoActor,
  e: {
    id: string;
    kind: RegisterEventKind;
    ownerId: string;
    amount: bigint;
    capitalised?: boolean;
    entryId: string;
  },
) {
  await tx.query(
    `INSERT INTO register_events (id, tenant_id, kind, owner_id, amount_kobo, capitalised, entry_id, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [
      e.id,
      a.tenantId,
      e.kind,
      e.ownerId,
      e.amount.toString(),
      e.capitalised ?? false,
      e.entryId,
      a.userId,
    ],
  );
}

/** An old entry whose note no longer names its project has no event, so it is not offered. */
export const hasRegisterEvent = async (tx: Tx, e: UndoEntry) =>
  Boolean(
    (
      await tx.query(`SELECT 1 FROM register_events WHERE entry_id = $1 AND reversed_at IS NULL`, [
        e.id,
      ])
    ).rowCount,
  );

export async function undoRegisterEvent(tx: Tx, e: UndoEntry) {
  const r = (
    await tx.query(
      `UPDATE register_events SET reversed_at = now() WHERE entry_id = $1 AND reversed_at IS NULL
       RETURNING owner_id, amount_kobo, capitalised`,
      [e.id],
    )
  ).rows[0];
  if (!r) throw new DomainError('ALREADY_REVERSED', 409, 'This entry has already been reversed');
  return {
    ownerId: r.owner_id as string,
    amount: BigInt(r.amount_kobo),
    capitalised: r.capitalised === true,
  };
}
