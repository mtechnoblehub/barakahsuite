import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  type AccountMappingKey,
  type AdjustmentInput,
  type AdjustmentKind,
  ADJUSTMENTS,
  type decisionSchema,
  type JournalType,
} from '@barakah/contracts';
import type { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { Clock } from '../common/clock.js';
import type { PostingLine } from '../core/ledger/domain/posting.js';
import { PostingEngine } from '../core/ledger/posting.engine.js';
import { DbService, type Tx } from '../db/db.service.js';
import { membersWithPermission } from '../notifications/recipients.js';
import { creditUsed } from './credits.js';
import { holding, type Method } from './sales.logic.js';
import {
  bankCodeFor,
  ensureMapped,
  fail,
  lagosDate,
  type LaterMapping,
  lockContact,
  nextNumber,
} from './shared.js';

interface Actor {
  tenantId: string;
  userId: string;
}
interface Row {
  id: string;
  number: string;
  kind: AdjustmentKind;
  contact_id: string | null;
  invoice_id: string | null;
  bill_id: string | null;
  receipt_id: string | null;
  parent_id: string | null;
  d: string;
  amount: string;
  method: Method | null;
  bank_account_id: string | null;
  reason: string;
  status: 'requested' | 'posted' | 'rejected' | 'reversed';
  entry_id: string | null;
  requested_by: string | null;
}
/** What an entry needs, and which invoices or bills it settles (or, below zero, makes owed again). */
interface Plan {
  journalType: JournalType;
  needs: LaterMapping[];
  lines: PostingLine[];
  branchId?: string;
  fromAllowance?: bigint;
  settles?: Array<{ invoiceId?: string; billId?: string; contactId: string; amount: bigint }>;
}

const APPROVE = 'accounting:payment:approve';
const naira = (k: bigint) =>
  `₦${(k / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',')}.${(k % 100n).toString().padStart(2, '0')}`;

/** Someone else has to agree, unless nobody else in the business can. */
export async function assertSecondPerson(tx: Tx, userId: string, askedBy: string | null) {
  if (askedBy !== userId) return;
  if ((await membersWithPermission(tx, APPROVE)).some((m) => m.userId !== userId))
    throw fail('SAME_PERSON', 403, 'Someone else has to approve what you asked for');
}

/**
 * Bad debts, retention and card disputes. Each settles part of an invoice or bill, or makes it owed again, through the
 * same allocations a payment uses, so balances, ageing and statements need no rules of their own.
 */
@Injectable()
export class AdjustmentsService {
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(PostingEngine) private readonly posting: PostingEngine,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(Clock) private readonly clock: Clock,
  ) {}

  // ------------------------------------------------------------------ reading

  private async view(tx: Tx, where: string, params: unknown[]) {
    const r = await tx.query(
      `SELECT x.*, x.adjust_date::text AS d, x.due_date::text AS due, c.name AS contact_name, i.number AS invoice_number,
              b.number AS bill_number, r.number AS receipt_number, p.number AS parent_number, u.name AS asked, w.name AS decided,
              COALESCE((SELECT SUM(k.amount) FROM document_adjustments k WHERE k.parent_id = x.id AND k.status IN ('posted','requested')), 0) AS used
         FROM document_adjustments x LEFT JOIN contacts c ON c.id = x.contact_id AND c.tenant_id = x.tenant_id
         LEFT JOIN sales_invoices i ON i.id = x.invoice_id LEFT JOIN bills b ON b.id = x.bill_id
         LEFT JOIN receipts r ON r.id = x.receipt_id LEFT JOIN document_adjustments p ON p.id = x.parent_id
         LEFT JOIN users u ON u.id = x.requested_by LEFT JOIN users w ON w.id = x.decided_by
        WHERE ${where} ORDER BY x.adjust_date DESC, x.created_at DESC LIMIT 300`,
      params,
    );
    const doc = (id: unknown, number: unknown) =>
      id ? { id: id as string, number: number as string } : null;
    return r.rows.map((x) => ({
      id: x.id as string,
      number: x.number as string,
      kind: x.kind as AdjustmentKind,
      label: ADJUSTMENTS[x.kind as AdjustmentKind].label,
      contact: x.contact_id ? { id: x.contact_id as string, name: x.contact_name as string } : null,
      invoice: doc(x.invoice_id, x.invoice_number),
      bill: doc(x.bill_id, x.bill_number),
      receipt: doc(x.receipt_id, x.receipt_number),
      parent: doc(x.parent_id, x.parent_number),
      date: x.d as string,
      dueDate: x.due as string | null,
      amount: String(x.amount),
      /** what a write-off, retention or dispute still has open */
      left: x.status === 'posted' ? (BigInt(x.amount) - BigInt(x.used)).toString() : '0',
      fromAllowance: String(x.from_allowance),
      reason: x.reason as string,
      status: x.status as Row['status'],
      requestedBy: x.asked as string | null,
      requestedById: x.requested_by as string | null,
      decidedBy: x.decided as string | null,
      decisionNote: x.decision_note as string | null,
      reversalReason: x.reversal_reason as string | null,
      entryId: x.entry_id as string | null,
    }));
  }

  list(
    tenantId: string,
    q: { invoiceId?: string; billId?: string; receiptId?: string; group?: string },
  ) {
    return this.db.forTenant(tenantId, async (tx) => ({
      adjustments: await this.view(
        tx,
        `($1::uuid IS NULL OR x.invoice_id = $1) AND ($2::uuid IS NULL OR x.bill_id = $2)
          AND ($3::uuid IS NULL OR x.receipt_id = $3) AND ($4::text IS NULL OR x.kind LIKE $4 || '\\_%')`,
        [q.invoiceId ?? null, q.billId ?? null, q.receiptId ?? null, q.group ?? null],
      ),
      allowance: (await this.allowance(tx)).toString(),
    }));
  }

  /** What is set aside for customers who may not pay, as the books have it. */
  private async allowance(tx: Tx): Promise<bigint> {
    const r = await tx.query(
      `SELECT COALESCE(SUM(credit - debit), 0) AS v FROM journal_lines
        WHERE account_id = (SELECT account_id FROM account_mappings WHERE key='CREDIT_LOSS_ALLOWANCE')`,
    );
    return BigInt(r.rows[0].v);
  }

  // ------------------------------------------------------------------ helpers

  private async load(tx: Tx, id: string): Promise<Row> {
    const r = (
      await tx.query(
        `SELECT *, adjust_date::text AS d FROM document_adjustments WHERE id=$1 FOR UPDATE`,
        [id],
      )
    ).rows[0];
    if (!r) throw fail('ADJUSTMENT_NOT_FOUND', 404, 'That record was not found');
    return r as Row;
  }

  /** The record this one follows, and how much of it is still open. */
  private async parent(tx: Tx, id: string, kind: AdjustmentKind, self?: string) {
    const p = await this.load(tx, id);
    if (p.kind !== kind || p.status !== 'posted')
      throw fail('NOT_OPEN', 409, `${p.number} is not open for this`);
    const used = BigInt(
      (
        await tx.query(
          `SELECT COALESCE(SUM(amount), 0) AS s FROM document_adjustments
            WHERE parent_id=$1 AND status IN ('posted','requested') AND id IS DISTINCT FROM $2::uuid`,
          [id, self ?? null],
        )
      ).rows[0].s,
    );
    return { ...p, left: BigInt(p.amount) - used };
  }

  private async document(tx: Tx, r: Pick<Row, 'invoice_id' | 'bill_id'>) {
    const sales = r.invoice_id !== null;
    const d = (
      await tx.query(
        sales
          ? `SELECT id, number, status, total, contact_id, branch_id, issue_date::text AS d FROM sales_invoices WHERE id=$1 FOR UPDATE`
          : `SELECT id, number, status, total, contact_id, branch_id, bill_date::text AS d FROM bills WHERE id=$1 FOR UPDATE`,
        [r.invoice_id ?? r.bill_id],
      )
    ).rows[0];
    if (!d)
      throw fail(
        sales ? 'INVOICE_NOT_FOUND' : 'BILL_NOT_FOUND',
        404,
        sales ? 'Invoice not found' : 'Bill not found',
      );
    if (d.status !== (sales ? 'issued' : 'posted'))
      throw fail('NOT_OPEN', 409, `${d.number ?? 'This draft'} is not open`);
    const settled = BigInt(
      (
        await tx.query(
          sales
            ? `SELECT COALESCE(SUM(amount), 0) AS s FROM allocations WHERE invoice_id=$1`
            : `SELECT COALESCE(SUM(amount), 0) AS s FROM payables_allocations WHERE bill_id=$1`,
          [d.id],
        )
      ).rows[0].s,
    );
    return {
      id: d.id as string,
      number: d.number as string,
      date: d.d as string,
      contactId: d.contact_id as string,
      branchId: (d.branch_id as string | null) ?? undefined,
      left: BigInt(d.total) - settled,
    };
  }

  private enough(amount: bigint, left: bigint, what: string) {
    if (amount > left)
      throw fail('TOO_MUCH', 409, `${what} has only ${naira(left > 0n ? left : 0n)} left`);
  }
  private notBefore(date: string, other: string, what: string) {
    if (date < other) throw fail('DATE_TOO_EARLY', 422, `The date is before ${what}`);
  }

  // ------------------------------------------------------------------ the rules

  /** Checks a record against the books as they are now, and works out its entry. */
  private async plan(tx: Tx, r: Row): Promise<Plan> {
    const amount = BigInt(r.amount);
    const own = { contactId: r.contact_id ?? undefined };
    const bank = async (method: Method) => ({
      ...holding(method, await bankCodeFor(tx, method, r.bank_account_id ?? undefined)),
    });
    const key = (accountKey: AccountMappingKey, side: 'debit' | 'credit', value = amount) =>
      ({ accountKey, [side]: value }) as PostingLine;

    switch (r.kind) {
      case 'bad_debt_allowance':
      case 'bad_debt_release': {
        const release = r.kind === 'bad_debt_release';
        if (release) this.enough(amount, await this.allowance(tx), 'The allowance');
        return {
          journalType: 'J40',
          needs: ['CREDIT_LOSS_ALLOWANCE', 'RECEIVABLE_IMPAIRMENT'],
          lines: release
            ? [key('CREDIT_LOSS_ALLOWANCE', 'debit'), key('RECEIVABLE_IMPAIRMENT', 'credit')]
            : [key('RECEIVABLE_IMPAIRMENT', 'debit'), key('CREDIT_LOSS_ALLOWANCE', 'credit')],
        };
      }
      case 'bad_debt_write_off': {
        const inv = await this.document(tx, r);
        this.enough(amount, inv.left, inv.number);
        this.notBefore(r.d, inv.date, 'the invoice');
        const aside = await this.allowance(tx);
        const covered = aside <= 0n ? 0n : aside < amount ? aside : amount;
        return {
          journalType: 'J40',
          needs: ['CREDIT_LOSS_ALLOWANCE', 'BAD_DEBT_EXPENSE'],
          branchId: inv.branchId,
          fromAllowance: covered,
          lines: [
            ...(covered > 0n ? [key('CREDIT_LOSS_ALLOWANCE', 'debit', covered)] : []),
            ...(amount > covered ? [key('BAD_DEBT_EXPENSE', 'debit', amount - covered)] : []),
            { ...key('AR_CONTROL', 'credit'), ...own },
          ],
          settles: [{ invoiceId: inv.id, contactId: inv.contactId, amount }],
        };
      }
      case 'bad_debt_recovery': {
        const p = await this.parent(tx, r.parent_id!, 'bad_debt_write_off', r.id);
        this.enough(amount, p.left, p.number);
        this.notBefore(r.d, p.d, 'the write-off');
        return {
          journalType: r.method === 'cash' ? 'J07' : 'J09',
          needs: ['RECEIVABLE_IMPAIRMENT'],
          lines: [
            { ...(await bank(r.method!)), debit: amount },
            key('RECEIVABLE_IMPAIRMENT', 'credit'),
          ],
        };
      }
      case 'retention_held': {
        const doc = await this.document(tx, r);
        this.enough(amount, doc.left, doc.number);
        this.notBefore(r.d, doc.date, r.invoice_id ? 'the invoice' : 'the bill');
        return {
          journalType: 'J21',
          needs: [r.invoice_id ? 'RETENTION_RECEIVABLE' : 'RETENTION_PAYABLE'],
          branchId: doc.branchId,
          lines: r.invoice_id
            ? [
                { ...key('RETENTION_RECEIVABLE', 'debit'), ...own },
                { ...key('AR_CONTROL', 'credit'), ...own },
              ]
            : [
                { ...key('AP_CONTROL', 'debit'), ...own },
                { ...key('RETENTION_PAYABLE', 'credit'), ...own },
              ],
          settles: [
            r.invoice_id
              ? { invoiceId: doc.id, contactId: doc.contactId, amount }
              : { billId: doc.id, contactId: doc.contactId, amount },
          ],
        };
      }
      case 'retention_released': {
        const p = await this.parent(tx, r.parent_id!, 'retention_held', r.id);
        this.enough(amount, p.left, p.number);
        this.notBefore(r.d, p.d, 'the retention');
        const doc = await this.document(tx, r);
        return {
          journalType: 'J21',
          needs: [r.invoice_id ? 'RETENTION_RECEIVABLE' : 'RETENTION_PAYABLE'],
          branchId: doc.branchId,
          lines: r.invoice_id
            ? [
                { ...key('AR_CONTROL', 'debit'), ...own },
                { ...key('RETENTION_RECEIVABLE', 'credit'), ...own },
              ]
            : [
                { ...key('RETENTION_PAYABLE', 'debit'), ...own },
                { ...key('AP_CONTROL', 'credit'), ...own },
              ],
          settles: [
            r.invoice_id
              ? { invoiceId: doc.id, contactId: doc.contactId, amount: -amount }
              : { billId: doc.id, contactId: doc.contactId, amount: -amount },
          ],
        };
      }
      case 'chargeback_opened': {
        const rc = await this.cardReceipt(tx, r.receipt_id!);
        const disputed = BigInt(
          (
            await tx.query(
              `SELECT COALESCE(SUM(CASE WHEN kind='chargeback_opened' THEN amount WHEN kind='chargeback_won' THEN -amount ELSE 0 END), 0) AS s
                 FROM document_adjustments WHERE receipt_id=$1 AND status='posted' AND id <> $2`,
              [r.receipt_id, r.id],
            )
          ).rows[0].s,
        );
        const refunded = (await creditUsed(tx, 'receipt', r.receipt_id!)).refunded;
        this.enough(amount, BigInt(rc.amount) - disputed - refunded, rc.number);
        this.notBefore(r.d, rc.d, 'the receipt');
        return {
          journalType: 'J38',
          needs: ['DISPUTE_RECEIVABLE'],
          lines: [
            { ...key('DISPUTE_RECEIVABLE', 'debit'), ...own },
            { ...(await bank('bank_transfer')), credit: amount },
          ],
        };
      }
      case 'chargeback_won':
      case 'chargeback_lost':
      case 'chargeback_returned': {
        const p = await this.parent(tx, r.parent_id!, 'chargeback_opened', r.id);
        this.enough(amount, p.left, p.number);
        this.notBefore(r.d, p.d, 'the dispute');
        const dispute = { ...key('DISPUTE_RECEIVABLE', 'credit'), ...own };
        if (r.kind === 'chargeback_won')
          return {
            journalType: 'J38',
            needs: ['DISPUTE_RECEIVABLE'],
            lines: [{ ...(await bank('bank_transfer')), debit: amount }, dispute],
          };
        if (r.kind === 'chargeback_lost')
          return {
            journalType: 'J38',
            needs: ['DISPUTE_RECEIVABLE', 'CHARGEBACK_LOSS'],
            lines: [key('CHARGEBACK_LOSS', 'debit'), dispute],
          };
        return {
          journalType: 'J38',
          needs: ['DISPUTE_RECEIVABLE'],
          lines: [{ ...key('AR_CONTROL', 'debit'), ...own }, dispute],
          settles: await this.unpay(tx, r, amount),
        };
      }
    }
  }

  /** Card and online money can be taken back by the bank; it must have reached the bank first. */
  private async cardReceipt(tx: Tx, id: string) {
    const r = (
      await tx.query(
        `SELECT id, number, amount, status, method, contact_id, settlement_channel, settlement_id, received_date::text AS d FROM receipts WHERE id=$1 FOR UPDATE`,
        [id],
      )
    ).rows[0];
    if (!r) throw fail('RECEIPT_NOT_FOUND', 404, 'Receipt not found');
    const card = ['pos', 'gateway'].includes(r.settlement_channel);
    if (r.status !== 'posted' || !(card || ['card', 'pos'].includes(r.method)))
      throw fail('NOT_A_CARD_PAYMENT', 409, `${r.number} is not a card or online payment`);
    if (card && !r.settlement_id)
      throw fail(
        'NOT_PAID_OUT',
        409,
        `The bank has not paid ${r.number} out yet. Record the payout first`,
      );
    return r as { number: string; amount: string; contact_id: string; d: string };
  }

  /** The invoices the disputed payment had settled, which are owed again. */
  private async unpay(tx: Tx, r: Row, amount: bigint) {
    const rows = (
      await tx.query(
        `SELECT a.invoice_id, a.contact_id, SUM(a.amount) - COALESCE((
                  SELECT -SUM(z.amount) FROM allocations z JOIN document_adjustments d ON d.id = z.source_id
                   WHERE z.source_type='adjustment' AND z.invoice_id = a.invoice_id AND d.receipt_id = $1 AND d.kind='chargeback_returned'), 0) AS paid
           FROM allocations a WHERE a.source_type='receipt' AND a.source_id=$1 GROUP BY 1, 2 ORDER BY 1`,
        [r.receipt_id],
      )
    ).rows;
    let left = amount;
    const out: NonNullable<Plan['settles']> = [];
    for (const x of rows) {
      const paid = BigInt(x.paid);
      const take = paid < left ? paid : left;
      if (take <= 0n) continue;
      out.push({ invoiceId: x.invoice_id, contactId: x.contact_id, amount: -take });
      left -= take;
    }
    if (left > 0n)
      throw fail(
        'NOT_ON_AN_INVOICE',
        409,
        `${naira(left)} of this payment was never put against an invoice, so it cannot be owed again. Record the loss instead`,
      );
    return out;
  }

  // ------------------------------------------------------------------ writing

  async create(a: Actor, i: AdjustmentInput) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      if (BigInt(i.amount) <= 0n)
        throw fail('INVALID_AMOUNT', 422, 'The amount must be above zero');
      const parent = 'parentId' in i ? await this.loadAny(tx, i.parentId) : null;
      const ref = {
        invoice: ('invoiceId' in i ? i.invoiceId : undefined) ?? parent?.invoice_id ?? null,
        bill: ('billId' in i ? i.billId : undefined) ?? parent?.bill_id ?? null,
        receipt: ('receiptId' in i ? i.receiptId : undefined) ?? parent?.receipt_id ?? null,
      };
      if (i.kind === 'retention_held' && Boolean(ref.invoice) === Boolean(ref.bill))
        throw fail('CHOOSE_ONE', 422, 'Choose one invoice or one bill');
      const contactId =
        ('contactId' in i ? i.contactId : undefined) ??
        parent?.contact_id ??
        (await this.contactOf(tx, ref));
      if (contactId) await lockContact(tx, contactId, 'any');
      const id = randomUUID();
      const number = await nextNumber(tx, a.tenantId, 'adjustment', 'ADJ-');
      const row: Row = {
        id,
        number,
        kind: i.kind,
        contact_id: contactId,
        invoice_id: ref.invoice,
        bill_id: ref.bill,
        receipt_id: ref.receipt,
        parent_id: 'parentId' in i ? i.parentId : null,
        d: i.date,
        amount: i.amount,
        method: 'method' in i ? i.method : null,
        bank_account_id: ('bankAccountId' in i ? i.bankAccountId : undefined) ?? null,
        reason: i.reason,
        status: 'requested',
        entry_id: null,
        requested_by: a.userId,
      };
      await tx.query(
        `INSERT INTO document_adjustments (id, tenant_id, number, kind, contact_id, invoice_id, bill_id, receipt_id, parent_id, adjust_date, due_date, amount, method, bank_account_id, reason, status, requested_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,'requested',$16)`,
        [
          id,
          a.tenantId,
          number,
          row.kind,
          row.contact_id,
          row.invoice_id,
          row.bill_id,
          row.receipt_id,
          row.parent_id,
          row.d,
          'dueDate' in i ? (i.dueDate ?? null) : null,
          row.amount,
          row.method,
          row.bank_account_id,
          row.reason,
          a.userId,
        ],
      );
      // checked now even when it waits for approval, so nobody is asked to approve what cannot be done
      const plan = await this.plan(tx, row);
      if (!ADJUSTMENTS[i.kind].approval) await this.post(tx, a, row, plan);
      await this.audit.record(tx, {
        module: 'accounting',
        action: `${i.kind}_${ADJUSTMENTS[i.kind].approval ? 'requested' : 'recorded'}`,
        category: 'financial',
        entityType: 'document_adjustment',
        entityId: id,
        summary: `${ADJUSTMENTS[i.kind].label} ${number}: ${i.reason}`,
        changes: { amount: { from: null, to: i.amount } },
      });
      return (await this.view(tx, 'x.id=$1', [id]))[0]!;
    });
  }

  private async loadAny(tx: Tx, id: string) {
    const p = (await tx.query(`SELECT * FROM document_adjustments WHERE id=$1`, [id])).rows[0];
    if (!p) throw fail('ADJUSTMENT_NOT_FOUND', 404, 'That record was not found');
    return p as Row;
  }

  private async contactOf(
    tx: Tx,
    ref: { invoice: string | null; bill: string | null; receipt: string | null },
  ): Promise<string | null> {
    const [table, id] = ref.invoice
      ? ['sales_invoices', ref.invoice]
      : ref.bill
        ? ['bills', ref.bill]
        : ['receipts', ref.receipt];
    if (!id) return null;
    return (
      ((await tx.query(`SELECT contact_id FROM ${table} WHERE id=$1`, [id])).rows[0]?.contact_id as
        | string
        | undefined) ?? null
    );
  }

  private async post(tx: Tx, a: Actor, r: Row, p: Plan) {
    await ensureMapped(tx, a.tenantId, p.needs);
    const entry = await this.posting.post(tx, a.tenantId, {
      entryDate: r.d,
      sourceType: r.kind,
      sourceId: r.id,
      branchId: p.branchId,
      currency: 'NGN',
      memo: `${ADJUSTMENTS[r.kind].label} ${r.number}: ${r.reason}`,
      postedBy: a.userId,
      journalType: p.journalType,
      lines: p.lines.map((l) => ({ ...l, branchId: p.branchId })),
    });
    await tx.query(
      `UPDATE document_adjustments SET status='posted', entry_id=$2, from_allowance=$3 WHERE id=$1`,
      [r.id, entry.id, (p.fromAllowance ?? 0n).toString()],
    );
    for (const s of p.settles ?? [])
      await tx.query(
        s.invoiceId
          ? `INSERT INTO allocations (id, tenant_id, invoice_id, contact_id, source_type, source_id, amount, created_by, entry_id) VALUES ($1,$2,$3,$4,'adjustment',$5,$6,$7,$8)`
          : `INSERT INTO payables_allocations (id, tenant_id, bill_id, contact_id, source_type, source_id, amount, created_by, entry_id) VALUES ($1,$2,$3,$4,'adjustment',$5,$6,$7,$8)`,
        [
          randomUUID(),
          a.tenantId,
          s.invoiceId ?? s.billId,
          s.contactId,
          r.id,
          s.amount.toString(),
          a.userId,
          entry.id,
        ],
      );
  }

  async decide(a: Actor, id: string, i: z.infer<typeof decisionSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const pre = await this.loadAny(tx, id);
      if (pre.contact_id) await lockContact(tx, pre.contact_id, 'any');
      const r = await this.load(tx, id);
      if (r.status !== 'requested')
        throw fail('ALREADY_DECIDED', 409, 'This has already been decided');
      if (i.decision === 'approved') {
        await assertSecondPerson(tx, a.userId, r.requested_by);
        await this.post(tx, a, r, await this.plan(tx, r));
      } else await tx.query(`UPDATE document_adjustments SET status='rejected' WHERE id=$1`, [id]);
      await tx.query(
        `UPDATE document_adjustments SET decided_by=$2, decided_at=$3, decision_note=$4 WHERE id=$1`,
        [id, a.userId, this.clock.now().toISOString(), i.note ?? null],
      );
      await this.audit.record(tx, {
        module: 'accounting',
        action: `${r.kind}_${i.decision}`,
        category: 'financial',
        entityType: 'document_adjustment',
        entityId: id,
        summary: `${ADJUSTMENTS[r.kind].label} ${r.number} ${i.decision}${i.note ? `: ${i.note}` : ''}`,
      });
      return (await this.view(tx, 'x.id=$1', [id]))[0]!;
    });
  }

  async reverse(a: Actor, id: string, reason: string) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const pre = await this.loadAny(tx, id);
      if (pre.contact_id) await lockContact(tx, pre.contact_id, 'any');
      const r = await this.load(tx, id);
      if (r.status !== 'posted')
        throw fail('NOT_POSTED', 409, 'Only something recorded in the books can be reversed');
      if (
        (
          await tx.query(
            `SELECT 1 FROM document_adjustments WHERE parent_id=$1 AND status IN ('posted','requested')`,
            [id],
          )
        ).rowCount
      )
        throw fail('HAS_FOLLOW_UPS', 409, `Something recorded after ${r.number} depends on it`);
      if (r.kind === 'bad_debt_allowance')
        this.enough(BigInt(r.amount), await this.allowance(tx), 'The allowance');
      // what was made owed again may have been paid since
      const [table, doc] = r.bill_id
        ? ['payables_allocations', 'bill_id']
        : ['allocations', 'invoice_id'];
      const again = (
        await tx.query(
          `SELECT ${doc} AS doc, -SUM(amount) AS amount FROM ${table} WHERE source_type='adjustment' AND source_id=$1 AND amount < 0 GROUP BY 1`,
          [id],
        )
      ).rows;
      for (const x of again) {
        const d = await this.document(tx, {
          invoice_id: r.bill_id ? null : x.doc,
          bill_id: r.bill_id ? x.doc : null,
        });
        this.enough(BigInt(x.amount), d.left, d.number);
      }
      const rev = await this.posting.reverse(tx, a.tenantId, r.entry_id!, {
        entryDate: lagosDate(this.clock.now()),
        memo: `Reversal of ${r.number}: ${reason}`,
        postedBy: a.userId,
      });
      await tx.query(`DELETE FROM ${table} WHERE source_type='adjustment' AND source_id=$1`, [id]);
      await tx.query(
        `UPDATE document_adjustments SET status='reversed', reversal_entry_id=$2, reversal_reason=$3 WHERE id=$1`,
        [id, rev.id, reason],
      );
      await this.audit.record(tx, {
        module: 'accounting',
        action: `${r.kind}_reversed`,
        category: 'financial',
        entityType: 'document_adjustment',
        entityId: id,
        summary: `${ADJUSTMENTS[r.kind].label} ${r.number} reversed: ${reason}`,
      });
      return (await this.view(tx, 'x.id=$1', [id]))[0]!;
    });
  }
}
