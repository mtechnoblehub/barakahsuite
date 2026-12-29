import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { z } from 'zod';
import type { revaluationSchema } from '@barakah/contracts';
import { AuditService } from '../audit/audit.service.js';
import { Clock } from '../common/clock.js';
import { DomainError } from '../common/domain-error.js';
import type { PostingLine } from '../core/ledger/domain/posting.js';
import { PostingEngine } from '../core/ledger/posting.engine.js';
import { DbService, type Tx } from '../db/db.service.js';
import { rateOn, SIGNED_AMOUNT } from './fx.js';
import { foreignOutstanding, toNaira } from './fx.logic.js';
import { ensureMapped, lagosDate } from './shared.js';

const fail = (code: string, status: number, msg: string) => new DomainError(code, status, msg);
interface Actor {
  tenantId: string;
  userId: string;
}

export interface ForeignBalance {
  kind: 'customer' | 'supplier' | 'bank';
  id: string;
  label: string;
  /** the customer, the supplier or the bank */
  name: string;
  currency: string;
  /** owed to the business or held by it: above zero. Owed by it: below zero */
  foreign: string;
  /** naira in the books, before any change of rate */
  carried: string;
  rate: string | null;
  /** naira at the rate of the day */
  value: string | null;
}

const DOCUMENTS = (
  kind: 'customer' | 'supplier',
  t: { table: string; date: string; open: string; allocations: string; on: string },
  sources: string,
) => `
  SELECT '${kind}' AS kind, d.id, d.number, c.name, d.currency, d.total, d.foreign_total,
         COALESCE((SELECT SUM(a.amount) FROM ${t.allocations} a
                     LEFT JOIN journal_entries e ON e.id = a.entry_id ${sources}
                    WHERE a.${t.on} = d.id AND COALESCE(e.entry_date, p.day, n.day) <= $1::date), 0) AS settled
    FROM ${t.table} d JOIN contacts c ON c.id = d.contact_id AND c.tenant_id = d.tenant_id
   WHERE d.foreign_total IS NOT NULL AND d.${t.date} <= $1::date
     AND (d.status = '${t.open}' OR (d.status = 'cancelled' AND (d.cancelled_at AT TIME ZONE 'Africa/Lagos')::date > $1::date))`;

/** Everything unpaid in another currency on a day. What settles a document counts from its own date. */
const OPEN_DOCUMENTS = `${DOCUMENTS(
  'customer',
  {
    table: 'sales_invoices',
    date: 'issue_date',
    open: 'issued',
    allocations: 'allocations',
    on: 'invoice_id',
  },
  `LEFT JOIN (SELECT id, received_date AS day FROM receipts) p ON a.source_type = 'receipt' AND p.id = a.source_id
   LEFT JOIN (SELECT id, issue_date AS day FROM credit_notes) n ON a.source_type = 'credit_note' AND n.id = a.source_id`,
)}
  UNION ALL ${DOCUMENTS(
    'supplier',
    {
      table: 'bills',
      date: 'bill_date',
      open: 'posted',
      allocations: 'payables_allocations',
      on: 'bill_id',
    },
    `LEFT JOIN (SELECT id, payment_date AS day FROM supplier_payments) p ON a.source_type = 'payment' AND p.id = a.source_id
   LEFT JOIN (SELECT id, issue_date AS day FROM supplier_credit_notes) n ON a.source_type = 'credit_note' AND n.id = a.source_id`,
  )}`;

/**
 * Balances in other currencies, brought to the rates of a day. Unpaid invoices and bills keep their own naira value;
 * the difference sits in one account and is worked out afresh each time, so nothing is counted twice when they are
 * paid. A foreign bank account is adjusted itself.
 */
@Injectable()
export class RevaluationService {
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(PostingEngine) private readonly posting: PostingEngine,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(Clock) private readonly clock: Clock,
  ) {}
  private today = () => lagosDate(this.clock.now());

  /** What is held or owed in other currencies on a day. A rate nobody has saved is null, unless `strict`. */
  private async open(tx: Tx, asOf: string, given: Record<string, string> = {}, strict = false) {
    const rates: Record<string, string | null> = {};
    const rate = async (currency: string) => {
      if (!(currency in rates))
        rates[currency] = await rateOn(tx, currency, asOf, given[currency]).catch((e) => {
          if (strict || !(e instanceof DomainError) || e.code !== 'RATE_REQUIRED') throw e;
          return null;
        });
      return rates[currency]!;
    };
    const balances: ForeignBalance[] = [];
    for (const d of (await tx.query(`${OPEN_DOCUMENTS} ORDER BY kind, number`, [asOf])).rows) {
      const doc = {
        total: BigInt(d.total),
        foreignTotal: BigInt(d.foreign_total),
        settled: BigInt(d.settled),
      };
      const left = foreignOutstanding(doc);
      if (left === 0n) continue;
      const sign = d.kind === 'customer' ? 1n : -1n;
      const r = await rate(d.currency);
      balances.push({
        kind: d.kind,
        id: d.id,
        label: d.number,
        name: d.name,
        currency: d.currency,
        foreign: (sign * left).toString(),
        carried: (sign * (doc.total - doc.settled)).toString(),
        rate: r,
        value: r === null ? null : (sign * toNaira(left, r)).toString(),
      });
    }
    const banks = await tx.query(
      `SELECT b.id, b.name, b.currency, x.code, COALESCE(m.naira, 0)::text AS naira, COALESCE(m.own, 0)::text AS own
         FROM bank_accounts b JOIN accounts x ON x.id = b.ledger_account_id
         LEFT JOIN LATERAL (SELECT SUM(jl.debit - jl.credit) AS naira, SUM(${SIGNED_AMOUNT}) AS own
                              FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id JOIN accounts acc ON acc.id = jl.account_id
                             WHERE jl.account_id = b.ledger_account_id AND je.entry_date <= $1::date) m ON true
        WHERE b.currency <> 'NGN' ORDER BY b.name, b.id`,
      [asOf],
    );
    for (const b of banks.rows) {
      if (b.own === '0' && b.naira === '0') continue;
      const r = b.own === '0' ? '1' : await rate(b.currency);
      balances.push({
        kind: 'bank',
        id: b.id,
        label: b.code,
        name: b.name,
        currency: b.currency,
        foreign: b.own,
        carried: b.naira,
        rate: b.own === '0' ? null : r,
        value: b.own === '0' ? '0' : r === null ? null : toNaira(BigInt(b.own), r).toString(),
      });
    }
    return { balances, rates };
  }

  /** What the account for unpaid balances holds on a day, and what it should hold. */
  private async openDifference(tx: Tx, asOf: string, balances: ForeignBalance[]) {
    const held = BigInt(
      (
        await tx.query(
          `SELECT COALESCE(SUM(jl.debit - jl.credit), 0) AS v FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
             JOIN account_mappings m ON m.account_id = jl.account_id AND m.key = 'FX_OPEN_BALANCES' WHERE je.entry_date <= $1::date`,
          [asOf],
        )
      ).rows[0].v,
    );
    const wanted = balances
      .filter((b) => b.kind !== 'bank' && b.value !== null)
      .reduce((s, b) => s + BigInt(b.value!) - BigInt(b.carried), 0n);
    return { held, wanted };
  }

  async preview(tenantId: string, asOf = this.today()) {
    return this.db.forTenant(tenantId, async (tx) => {
      const { balances, rates } = await this.open(tx, asOf);
      const { held, wanted } = await this.openDifference(tx, asOf, balances);
      const banks = balances
        .filter((b) => b.kind === 'bank' && b.value !== null)
        .reduce((s, b) => s + BigInt(b.value!) - BigInt(b.carried), 0n);
      const runs = await tx.query(
        `SELECT r.id, r.as_of::text AS as_of, r.rates, r.difference::text, r.status, r.entry_id, r.created_at, r.reversal_reason, u.name AS by
           FROM fx_revaluations r LEFT JOIN users u ON u.id = r.created_by ORDER BY r.as_of DESC, r.created_at DESC LIMIT 50`,
      );
      const latest = runs.rows.find((r) => r.status === 'posted')?.id;
      return {
        asOf,
        rates,
        missingRates: Object.keys(rates).filter((c) => rates[c] === null),
        balances,
        /** what a run would add to profit (above zero) or take from it */
        difference: (wanted - held + banks).toString(),
        runs: runs.rows.map((r) => ({
          id: r.id as string,
          asOf: r.as_of as string,
          rates: r.rates as Record<string, string>,
          difference: r.difference as string,
          status: r.status as 'posted' | 'reversed',
          entryId: r.entry_id as string | null,
          by: r.by as string | null,
          at: r.created_at as Date,
          reversalReason: r.reversal_reason as string | null,
          canReverse: r.id === latest,
        })),
      };
    });
  }

  async run(a: Actor, i: z.infer<typeof revaluationSchema>) {
    if (i.asOf > this.today())
      throw fail('FUTURE_DATE', 422, 'Balances cannot be revalued on a day that has not come');
    await this.db.forTenant(a.tenantId, async (tx) => {
      await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`fx:${a.tenantId}`]);
      const later = (
        await tx.query(
          `SELECT as_of::text AS d FROM fx_revaluations WHERE status='posted' AND as_of >= $1::date ORDER BY as_of DESC LIMIT 1`,
          [i.asOf],
        )
      ).rows[0];
      if (later)
        throw fail(
          'ALREADY_REVALUED',
          409,
          `Balances were already revalued to ${later.d}. Reverse that first, or choose a later day`,
        );
      await ensureMapped(tx, a.tenantId, ['FX_GAIN', 'FX_LOSS', 'FX_OPEN_BALANCES']);
      const { balances, rates } = await this.open(tx, i.asOf, i.rates, true);
      const { held, wanted } = await this.openDifference(tx, i.asOf, balances);
      const changes: Array<{ by: bigint; line: Omit<PostingLine, 'debit' | 'credit'> }> = [
        { by: wanted - held, line: { accountKey: 'FX_OPEN_BALANCES' } },
        ...balances
          .filter((b) => b.kind === 'bank')
          .map((b) => ({
            by: BigInt(b.value!) - BigInt(b.carried),
            // the rate changed, not the money, so no foreign amount moves
            line: {
              accountCode: b.label,
              fx: { currency: b.currency, amount: 0n, rate: b.rate ?? '1' },
            },
          })),
      ].filter((c) => c.by !== 0n);
      const gain = changes.reduce((s, c) => (c.by > 0n ? s + c.by : s), 0n);
      const loss = changes.reduce((s, c) => (c.by < 0n ? s - c.by : s), 0n);
      if (!balances.length && !changes.length)
        throw fail('NOTHING_TO_REVALUE', 422, 'Nothing is held or owed in another currency');
      const id = randomUUID();
      const entry = changes.length
        ? await this.posting.post(tx, a.tenantId, {
            entryDate: i.asOf,
            sourceType: 'fx_revaluation',
            sourceId: id,
            journalType: 'J24',
            currency: 'NGN',
            memo: `Balances in other currencies at the rates of ${i.asOf}`,
            postedBy: a.userId,
            lines: [
              ...changes.map((c) =>
                c.by > 0n ? { ...c.line, debit: c.by } : { ...c.line, credit: -c.by },
              ),
              ...(gain > 0n ? [{ accountKey: 'FX_GAIN', credit: gain }] : []),
              ...(loss > 0n ? [{ accountKey: 'FX_LOSS', debit: loss }] : []),
            ],
          })
        : null;
      await tx.query(
        `INSERT INTO fx_revaluations (id, tenant_id, as_of, rates, detail, difference, entry_id, created_by, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          id,
          a.tenantId,
          i.asOf,
          JSON.stringify(rates),
          JSON.stringify({ balances, open: wanted.toString() }),
          (gain - loss).toString(),
          entry?.id ?? null,
          a.userId,
          this.clock.now().toISOString(),
        ],
      );
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'balances_revalued',
        category: 'financial',
        entityType: 'fx_revaluation',
        entityId: id,
        summary: `Balances in other currencies revalued to ${i.asOf}`,
        changes: { difference: { from: null, to: (gain - loss).toString() } },
      });
    });
    return this.preview(a.tenantId, i.asOf);
  }

  /** Only the last run can be undone, on its own date: each run builds on the one before. */
  async reverse(a: Actor, id: string, reason: string) {
    const asOf = await this.db.forTenant(a.tenantId, async (tx) => {
      await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`fx:${a.tenantId}`]);
      const r = (
        await tx.query(`SELECT *, as_of::text AS d FROM fx_revaluations WHERE id=$1 FOR UPDATE`, [
          id,
        ])
      ).rows[0];
      if (!r) throw fail('REVALUATION_NOT_FOUND', 404, 'That revaluation was not found');
      if (r.status === 'reversed') throw fail('ALREADY_REVERSED', 409, 'It is already reversed');
      const later = await tx.query(
        `SELECT 1 FROM fx_revaluations WHERE status='posted' AND as_of > $1::date`,
        [r.d],
      );
      if (later.rowCount)
        throw fail('NOT_THE_LATEST', 409, 'Only the latest revaluation can be reversed');
      if (r.entry_id)
        await this.posting.reverse(tx, a.tenantId, r.entry_id, {
          entryDate: r.d,
          memo: `Revaluation to ${r.d} reversed: ${reason}`,
          postedBy: a.userId,
        });
      await tx.query(
        `UPDATE fx_revaluations SET status='reversed', reversed_by=$2, reversed_at=$3, reversal_reason=$4 WHERE id=$1`,
        [id, a.userId, this.clock.now().toISOString(), reason],
      );
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'revaluation_reversed',
        category: 'financial',
        entityType: 'fx_revaluation',
        entityId: id,
        summary: `Revaluation to ${r.d} reversed: ${reason}`,
      });
      return r.d as string;
    });
    return this.preview(a.tenantId, asOf);
  }

  /** Whether foreign balances on a day still wait to be brought to its rates. */
  async waiting(tx: Tx, asOf: string): Promise<boolean> {
    if (
      (
        await tx.query(
          `SELECT 1 FROM fx_revaluations WHERE status='posted' AND as_of = $1::date LIMIT 1`,
          [asOf],
        )
      ).rowCount
    )
      return false;
    const { balances } = await this.open(tx, asOf);
    if (balances.length) return true;
    return (await this.openDifference(tx, asOf, [])).held !== 0n;
  }
}
