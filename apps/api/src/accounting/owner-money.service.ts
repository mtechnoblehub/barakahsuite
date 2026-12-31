import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { OWNER_ENTRY_KINDS, type OwnerEntryInput, type OwnerEntryKind } from '@barakah/contracts';
import { AuditService } from '../audit/audit.service.js';
import { Clock } from '../common/clock.js';
import type { PostingLine, PostingRequest } from '../core/ledger/domain/posting.js';
import { PostingEngine } from '../core/ledger/posting.engine.js';
import { DbService, type Tx } from '../db/db.service.js';
import { formatNaira } from '../notifications/format.js';
import { PostingRequestsService, type RequestKind } from './posting-requests.service.js';
import { holding, type Method } from './sales.logic.js';
import { bankCodeFor, ensureMapped, fail, lagosDate, nextNumber } from './shared.js';

interface Actor {
  tenantId: string;
  userId: string;
}

/** Money leaving the business, or promised to its owners, waits for a second person. Money coming in does not. */
const NEEDS_APPROVAL: Record<Exclude<OwnerEntryKind, 'money_in'>, RequestKind> = {
  money_out: 'owner_money_out',
  dividend: 'dividend',
  dividend_payment: 'dividend_payment',
};

/** Capital put in, money taken out and dividends. All of it is equity: none is income or an expense. */
@Injectable()
export class OwnerMoneyService {
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(PostingEngine) private readonly posting: PostingEngine,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(Clock) private readonly clock: Clock,
    @Inject(PostingRequestsService) private readonly requests: PostingRequestsService,
  ) {
    for (const kind of Object.values(NEEDS_APPROVAL))
      this.requests.handle(kind, (tx, a, i: OwnerEntryInput) => this.recordIn(tx, a, i));
  }

  private async rows(tx: Tx, id?: string) {
    const r = await tx.query(
      `SELECT o.*, o.entry_date::text AS d, x.name AS account,
              COALESCE((SELECT SUM(p.amount) FROM owner_entries p WHERE p.dividend_id = o.id AND p.status = 'posted'), 0) AS paid
         FROM owner_entries o LEFT JOIN accounts x ON x.id = o.account_id
        WHERE $1::uuid IS NULL OR o.id = $1
        ORDER BY o.entry_date DESC, o.created_at DESC LIMIT 200`,
      [id ?? null],
    );
    return r.rows.map((x) => ({
      id: x.id as string,
      number: x.number as string,
      kind: x.kind as OwnerEntryKind,
      label: OWNER_ENTRY_KINDS[x.kind as OwnerEntryKind],
      date: x.d as string,
      person: x.person as string | null,
      amount: String(x.amount),
      wht: String(x.wht),
      account: x.account as string | null,
      reference: x.reference as string | null,
      status: x.status as 'posted' | 'reversed',
      entryId: x.entry_id as string,
      /** what is still to be paid of a dividend */
      owed:
        x.kind === 'dividend' && x.status === 'posted'
          ? (BigInt(x.amount) - BigInt(x.paid)).toString()
          : '0',
    }));
  }

  /**
   * Profit that may be shared out: kept from closed years, and earned since, less losses. The smaller of what there
   * was on the date and what there is now, so a dividend dated back cannot share the same profit twice. Money that
   * belongs to a restricted fund is not the owners'.
   */
  private async distributable(tx: Tx, date: string): Promise<bigint> {
    const r = (
      await tx.query(
        `SELECT COALESCE(SUM(l.credit - l.debit), 0) AS total,
                COALESCE(SUM(l.credit - l.debit) FILTER (WHERE je.entry_date <= $1::date), 0) AS by_date
           FROM journal_lines l JOIN journal_entries je ON je.id = l.entry_id JOIN accounts x ON x.id = l.account_id
           LEFT JOIN islamic_funds f ON f.id = l.fund_id
          WHERE (x.type IN ('income','expense') OR (x.type = 'equity' AND x.subtype = 'retained'))
            AND NOT COALESCE(f.restricted, false)`,
        [date],
      )
    ).rows[0];
    const total = BigInt(r.total);
    const byDate = BigInt(r.by_date);
    const least = total < byDate ? total : byDate;
    return least > 0n ? least : 0n;
  }

  overview(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const entries = await this.rows(tx);
      const t = (
        await tx.query(
          `SELECT COALESCE(SUM(l.credit - l.debit) FILTER (WHERE x.subtype = 'capital'), 0) AS capital,
                  COALESCE(SUM(l.debit - l.credit) FILTER (WHERE m.key = 'OWNER_DRAWINGS'), 0) AS drawings
             FROM journal_lines l JOIN accounts x ON x.id = l.account_id
             LEFT JOIN account_mappings m ON m.account_id = x.id AND m.key = 'OWNER_DRAWINGS'
            WHERE x.type = 'equity'`,
        )
      ).rows[0];
      const owed = (
        await tx.query(
          `SELECT COALESCE(SUM(CASE kind WHEN 'dividend' THEN amount ELSE -amount END), 0) AS owed
             FROM owner_entries WHERE status = 'posted' AND kind IN ('dividend', 'dividend_payment')`,
        )
      ).rows[0];
      const accounts = await tx.query(
        `SELECT x.id, x.code, x.name, EXISTS (SELECT 1 FROM account_mappings m WHERE m.account_id = x.id AND m.key = 'OWNER_CAPITAL') AS main
           FROM accounts x WHERE x.type = 'equity' AND x.subtype = 'capital' AND x.is_active AND NOT x.is_control ORDER BY x.code`,
      );
      return {
        capital: String(t.capital),
        drawings: String(t.drawings),
        dividendsOwed: String(owed.owed),
        distributable: (await this.distributable(tx, lagosDate(this.clock.now()))).toString(),
        capitalAccounts: accounts.rows.map((x) => ({
          id: x.id as string,
          name: `${x.code} ${x.name}`,
          main: x.main as boolean,
        })),
        entries,
      };
    });
  }

  async record(a: Actor, i: OwnerEntryInput) {
    if (i.kind === 'money_in')
      return this.db.forTenant(a.tenantId, (tx) => this.recordIn(tx, a, i));
    return this.requests.submit(a, NEEDS_APPROVAL[i.kind], i, {
      title: i.person ? `${OWNER_ENTRY_KINDS[i.kind]}: ${i.person}` : OWNER_ENTRY_KINDS[i.kind],
      amount: BigInt(i.amount),
    });
  }

  private async recordIn(tx: Tx, a: Actor, i: OwnerEntryInput) {
    // two dividends, or two payments of one, must not both count on the same money
    await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`owner-money:${a.tenantId}`]);
    const amount = BigInt(i.amount);
    let wht = 0n;
    let lines: PostingLine[];
    let journalType: PostingRequest['journalType'];
    const money =
      i.kind === 'dividend'
        ? null
        : holding(i.method as Method, await bankCodeFor(tx, i.method, i.bankAccountId));
    if (i.kind === 'money_in') {
      let to: PostingLine = { accountKey: 'OWNER_CAPITAL' };
      if (i.accountId) {
        const x = (
          await tx.query(
            `SELECT code FROM accounts WHERE id=$1 AND type='equity' AND subtype='capital' AND is_active AND NOT is_control`,
            [i.accountId],
          )
        ).rows[0];
        if (!x) throw fail('ACCOUNT_NOT_FOUND', 422, 'Choose one of your capital accounts');
        to = { accountCode: x.code as string };
      }
      lines = [
        { ...money!, debit: amount },
        { ...to, credit: amount },
      ];
      journalType = 'J26';
    } else if (i.kind === 'money_out') {
      await ensureMapped(tx, a.tenantId, ['OWNER_DRAWINGS']);
      lines = [
        { accountKey: 'OWNER_DRAWINGS', debit: amount },
        { ...money!, credit: amount },
      ];
      journalType = 'J27';
    } else if (i.kind === 'dividend') {
      const most = await this.distributable(tx, i.date);
      if (amount > most)
        throw fail(
          'NOT_ENOUGH_PROFIT',
          409,
          `A dividend can only come out of profit. The books show ${formatNaira(most)} to share`,
        );
      await ensureMapped(tx, a.tenantId, ['RETAINED_EARNINGS', 'DIVIDEND_PAYABLE']);
      lines = [
        { accountKey: 'RETAINED_EARNINGS', debit: amount },
        { accountKey: 'DIVIDEND_PAYABLE', credit: amount },
      ];
    } else {
      wht = BigInt(i.wht ?? '0');
      if (wht >= amount)
        throw fail('INVALID_WITHHOLDING', 422, 'The tax kept back must be less than the amount');
      const d = (
        await tx.query(
          `SELECT o.amount, o.status, o.entry_date::text AS d,
                  COALESCE((SELECT SUM(p.amount) FROM owner_entries p WHERE p.dividend_id = o.id AND p.status = 'posted'), 0) AS paid
             FROM owner_entries o WHERE o.id=$1 AND o.kind='dividend' FOR UPDATE OF o`,
          [i.dividendId],
        )
      ).rows[0];
      if (!d || d.status !== 'posted') throw fail('DIVIDEND_NOT_FOUND', 404, 'Dividend not found');
      if (i.date < d.d)
        throw fail('DATE_TOO_EARLY', 422, 'The date is before the dividend was declared');
      const left = BigInt(d.amount) - BigInt(d.paid);
      if (amount > left)
        throw fail('MORE_THAN_OWED', 409, `Only ${formatNaira(left)} of this dividend is unpaid`);
      await ensureMapped(tx, a.tenantId, [
        'DIVIDEND_PAYABLE',
        ...(wht > 0n ? ['WHT_PAYABLE' as const] : []),
      ]);
      // paying owners is financing, whatever kind of account the debt sits in
      lines = [
        { accountKey: 'DIVIDEND_PAYABLE', debit: amount, cashFlow: 'financing' },
        { ...money!, credit: amount - wht },
        ...(wht > 0n
          ? [{ accountKey: 'WHT_PAYABLE', credit: wht, cashFlow: 'financing' as const }]
          : []),
      ];
    }
    const id = randomUUID();
    const number = await nextNumber(tx, a.tenantId, 'owner_entry', 'OWN-');
    const label = OWNER_ENTRY_KINDS[i.kind];
    const entry = await this.posting.post(tx, a.tenantId, {
      entryDate: i.date,
      sourceType: 'owner_entry',
      sourceId: id,
      currency: 'NGN',
      memo: `${label} ${number}${i.person ? `: ${i.person}` : ''}`,
      postedBy: a.userId,
      ...(journalType ? { journalType } : {}),
      lines,
    });
    await tx.query(
      `INSERT INTO owner_entries (id, tenant_id, number, kind, entry_date, person, amount, wht, account_id, dividend_id, method, bank_account_id, reference, entry_id, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
      [
        id,
        a.tenantId,
        number,
        i.kind,
        i.date,
        i.person || null,
        amount.toString(),
        wht.toString(),
        i.kind === 'money_in' ? (i.accountId ?? null) : null,
        i.kind === 'dividend_payment' ? i.dividendId : null,
        i.kind === 'dividend' ? null : i.method,
        i.kind === 'dividend' ? null : (i.bankAccountId ?? null),
        i.reference || null,
        entry.id,
        a.userId,
      ],
    );
    await this.audit.record(tx, {
      module: 'accounting',
      action: `owner_${i.kind}`,
      category: 'financial',
      entityType: 'owner_entry',
      entityId: id,
      summary: `${label} ${number}`,
      changes: { amount: { from: null, to: amount.toString() } },
    });
    return (await this.rows(tx, id))[0]!;
  }

  async reverse(a: Actor, id: string, reason: string) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`owner-money:${a.tenantId}`]);
      const o = (await tx.query(`SELECT * FROM owner_entries WHERE id=$1 FOR UPDATE`, [id]))
        .rows[0];
      if (!o) throw fail('OWNER_ENTRY_NOT_FOUND', 404, 'That record was not found');
      if (o.status === 'reversed')
        throw fail('ALREADY_REVERSED', 409, 'This has already been reversed');
      if (
        (
          await tx.query(`SELECT 1 FROM owner_entries WHERE dividend_id=$1 AND status='posted'`, [
            id,
          ])
        ).rowCount
      )
        throw fail(
          'DIVIDEND_PAID',
          409,
          'Some of this dividend has been paid. Reverse those payments first',
        );
      const rev = await this.posting.reverse(tx, a.tenantId, o.entry_id, {
        entryDate: lagosDate(this.clock.now()),
        memo: `Reversal of ${o.number}: ${reason}`,
        postedBy: a.userId,
      });
      await tx.query(
        `UPDATE owner_entries SET status='reversed', reversal_entry_id=$2, reversal_reason=$3 WHERE id=$1`,
        [id, rev.id, reason],
      );
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'owner_entry_reversed',
        category: 'financial',
        entityType: 'owner_entry',
        entityId: id,
        summary: `${OWNER_ENTRY_KINDS[o.kind as OwnerEntryKind]} ${o.number} reversed: ${reason}`,
      });
      return (await this.rows(tx, id))[0]!;
    });
  }
}
