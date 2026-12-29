import { randomUUID } from 'node:crypto';
import type { AccountMappingKey, RefundSource } from '@barakah/contracts';
import type { PostingEngine } from '../core/ledger/posting.engine.js';
import type { Tx } from '../db/db.service.js';
import { ensureMapped, type LaterMapping } from './shared.js';

interface CreditSource {
  side: 'customer' | 'supplier';
  table: string;
  amount: string;
  live: string;
  allocations: string;
  allocationType: string;
  /** where credit waits until it is used */
  held: LaterMapping;
  control: AccountMappingKey;
}

/** The four documents that can leave credit behind, and where each keeps it. */
export const CREDIT_SOURCES: Record<RefundSource, CreditSource> = {
  receipt: {
    side: 'customer',
    table: 'receipts',
    amount: 'amount',
    live: 'posted',
    allocations: 'allocations',
    allocationType: 'receipt',
    held: 'CUSTOMER_ADVANCES',
    control: 'AR_CONTROL',
  },
  credit_note: {
    side: 'customer',
    table: 'credit_notes',
    amount: 'total',
    live: 'issued',
    allocations: 'allocations',
    allocationType: 'credit_note',
    held: 'CUSTOMER_REFUNDS',
    control: 'AR_CONTROL',
  },
  payment: {
    side: 'supplier',
    table: 'supplier_payments',
    amount: 'amount',
    live: 'posted',
    allocations: 'payables_allocations',
    allocationType: 'payment',
    held: 'SUPPLIER_ADVANCES',
    control: 'AP_CONTROL',
  },
  supplier_credit_note: {
    side: 'supplier',
    table: 'supplier_credit_notes',
    amount: 'total',
    live: 'issued',
    allocations: 'payables_allocations',
    allocationType: 'credit_note',
    held: 'SUPPLIER_REFUNDS',
    control: 'AP_CONTROL',
  },
};

/** Everything a customer's or supplier's balance is made of. */
export const CUSTOMER_KEYS = ['AR_CONTROL', 'CUSTOMER_ADVANCES', 'CUSTOMER_REFUNDS'] as const;
export const SUPPLIER_KEYS = ['AP_CONTROL', 'SUPPLIER_ADVANCES', 'SUPPLIER_REFUNDS'] as const;
export const accountsOf = (keys: readonly string[]) =>
  `(SELECT m.account_id FROM account_mappings m WHERE m.key IN (${keys.map((k) => `'${k}'`).join(',')}))`;

/** SQL for what has been given back as money out of one document. */
export const refundedSql = (type: RefundSource, id: string) =>
  `COALESCE((SELECT SUM(rf.amount) FROM refunds rf WHERE rf.source_type='${type}' AND rf.source_id=${id} AND rf.status='posted'),0)`;

/** How much of a document's credit has been put to use, and how much of that was handed back as money. */
export async function creditUsed(tx: Tx, type: RefundSource, id: string) {
  const s = CREDIT_SOURCES[type];
  const r = (
    await tx.query(
      `SELECT COALESCE((SELECT SUM(amount) FROM ${s.allocations} WHERE source_type=$1 AND source_id=$2),0) AS applied,
              ${refundedSql(type, '$2')} AS refunded`,
      [s.allocationType, id],
    )
  ).rows[0];
  const applied = BigInt(r.applied);
  const refunded = BigInt(r.refunded);
  return { applied, refunded, used: applied + refunded };
}

/** Records that this much of the document's credit waits in its own account. */
export async function setHeld(tx: Tx, type: RefundSource, id: string, amount: bigint) {
  if (amount > 0n)
    await tx.query(`UPDATE ${CREDIT_SOURCES[type].table} SET advance_held=$2 WHERE id=$1`, [
      id,
      amount.toString(),
    ]);
}

export async function takeHeld(tx: Tx, type: RefundSource, id: string, want: bigint) {
  const { table } = CREDIT_SOURCES[type];
  const held = BigInt(
    (await tx.query(`SELECT advance_held FROM ${table} WHERE id=$1 FOR UPDATE`, [id])).rows[0]
      .advance_held,
  );
  const take = want < held ? want : held;
  if (take > 0n)
    await tx.query(`UPDATE ${table} SET advance_held = advance_held - $2 WHERE id=$1`, [
      id,
      take.toString(),
    ]);
  return take;
}

/**
 * Credit used on an invoice or bill after it was received: it leaves the advances account and settles the balance.
 * Null when nothing needs to move, because the credit was recorded before advances had an account of their own.
 */
export async function releaseHeld(
  tx: Tx,
  posting: PostingEngine,
  a: { tenantId: string; userId: string | null },
  i: {
    type: RefundSource;
    id: string;
    number: string;
    contactId: string;
    branchId?: string;
    want: bigint;
    date: string;
  },
): Promise<string | null> {
  const s = CREDIT_SOURCES[i.type];
  const take = await takeHeld(tx, i.type, i.id, i.want);
  if (take <= 0n) return null;
  await ensureMapped(tx, a.tenantId, [s.held]);
  const own = { contactId: i.contactId, branchId: i.branchId };
  const held = { accountKey: s.held, ...own };
  const control = { accountKey: s.control, ...own };
  const entry = await posting.post(tx, a.tenantId, {
    entryDate: i.date,
    sourceType: 'credit_applied',
    sourceId: randomUUID(),
    branchId: i.branchId,
    currency: 'NGN',
    memo: `Credit from ${i.number} applied`,
    postedBy: a.userId ?? undefined,
    journalType: 'J21',
    lines:
      s.side === 'customer'
        ? [
            { ...held, debit: take },
            { ...control, credit: take },
          ]
        : [
            { ...control, debit: take },
            { ...held, credit: take },
          ],
  });
  return entry.id;
}
