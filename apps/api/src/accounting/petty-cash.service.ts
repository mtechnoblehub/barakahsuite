import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type {
  classifySurplusSchema,
  pettyCashCountSchema,
  pettyCashFundSchema,
  pettyCashVoucherSchema,
  updatePettyCashFundSchema,
} from '@barakah/contracts';
import type { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { Clock } from '../common/clock.js';
import { PostingEngine } from '../core/ledger/posting.engine.js';
import { DbService, type Tx } from '../db/db.service.js';
import { PostingRequestsService } from './posting-requests.service.js';
import {
  accountNumbered,
  bankCodeFor,
  ensureMapped,
  fail,
  lagosDate,
  nextNumber,
  onFramework,
} from './shared.js';
import { formatNaira } from '../notifications/format.js';

interface Actor {
  tenantId: string;
  userId: string;
}
interface CountPayload {
  fundId: string;
  expected: string;
  counted: string;
  note: string | null;
  at: string;
}

/** Petty cash imprest floats, expense vouchers and replenishment transfers (TX043-TX045). */
@Injectable()
export class PettyCashService {
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(PostingEngine) private readonly posting: PostingEngine,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(Clock) private readonly clock: Clock,
    @Inject(PostingRequestsService) private readonly requests: PostingRequestsService,
  ) {
    this.requests.handle('petty_cash_count', (tx, a, p: CountPayload) => this.countIn(tx, a, p));
  }

  private async accountBalance(tx: Tx, accountId: string): Promise<bigint> {
    const r = await tx.query(
      `SELECT COALESCE(SUM(debit - credit), 0) AS bal FROM journal_lines WHERE account_id = $1`,
      [accountId],
    );
    return BigInt(r.rows[0]?.bal ?? '0');
  }

  private async defaultPettyCashAccount(tx: Tx): Promise<string> {
    const mapped = await tx.query(
      `SELECT account_id FROM account_mappings WHERE key = 'PETTY_CASH'`,
    );
    if (mapped.rows[0]) return mapped.rows[0].account_id as string;
    if (!(await onFramework(tx))) return (await accountNumbered(tx, '1102')).id;
    const byCode = await tx.query(
      `SELECT id FROM accounts WHERE code = '1102' AND is_active AND NOT COALESCE((flags->>'header')::boolean, false)`,
    );
    if (byCode.rows[0]) return byCode.rows[0].id as string;
    const fallback = await tx.query(`SELECT account_id FROM account_mappings WHERE key = 'CASH'`);
    if (fallback.rows[0]) return fallback.rows[0].account_id as string;
    throw fail(
      'PETTY_CASH_ACCOUNT_MISSING',
      422,
      'No petty cash account is set up in the chart of accounts',
    );
  }

  overview(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const funds = (
        await tx.query(
          `SELECT f.*, a.code AS account_code, a.name AS account_name, u.name AS custodian_name,
                  COALESCE((SELECT SUM(l.debit - l.credit) FROM journal_lines l WHERE l.account_id = f.account_id), 0) AS balance_kobo
             FROM petty_cash_funds f
             JOIN accounts a ON a.id = f.account_id AND a.tenant_id = f.tenant_id
             LEFT JOIN users u ON u.id = f.custodian_id
            ORDER BY f.is_active DESC, f.created_at ASC`,
        )
      ).rows;

      const vouchers = (
        await tx.query(
          `SELECT v.*, v.voucher_date::text AS d, f.name AS fund_name,
                  oa.code AS offset_code, oa.name AS offset_name
             FROM petty_cash_vouchers v
             JOIN petty_cash_funds f ON f.id = v.fund_id AND f.tenant_id = v.tenant_id
             JOIN accounts oa ON oa.id = v.offset_account_id AND oa.tenant_id = v.tenant_id
            ORDER BY v.voucher_date DESC, v.created_at DESC
            LIMIT 100`,
        )
      ).rows;

      const counts = (
        await tx.query(
          `SELECT c.*, c.counted_on::text AS d, f.name AS fund_name, u.name AS by_name, a.code, a.name AS account_name
             FROM petty_cash_counts c JOIN petty_cash_funds f ON f.id = c.fund_id AND f.tenant_id = c.tenant_id
             LEFT JOIN users u ON u.id = c.created_by LEFT JOIN accounts a ON a.id = c.surplus_account_id
            ORDER BY c.created_at DESC LIMIT 50`,
        )
      ).rows;

      return {
        counts: counts.map((c) => ({
          id: c.id as string,
          number: c.number as string,
          fundId: c.fund_id as string,
          fundName: c.fund_name as string,
          date: c.d as string,
          expectedKobo: String(c.expected_kobo),
          countedKobo: String(c.counted_kobo),
          differenceKobo: (BigInt(c.counted_kobo) - BigInt(c.expected_kobo)).toString(),
          note: c.note as string | null,
          countedBy: c.by_name as string | null,
          /** extra cash nobody has explained yet */
          surplusHeld: String(c.surplus_held),
          surplusWas: c.code ? `${c.code} ${c.account_name}` : null,
        })),
        funds: funds.map((f) => {
          const bal = BigInt(f.balance_kobo ?? '0');
          const limit = BigInt(f.float_limit_kobo);
          const toReplenish = limit > bal ? limit - bal : 0n;
          return {
            id: f.id as string,
            name: f.name as string,
            accountId: f.account_id as string,
            accountCode: f.account_code as string,
            accountName: f.account_name as string,
            custodianId: (f.custodian_id as string | null) ?? null,
            custodianName: (f.custodian_name as string | null) ?? null,
            floatLimitKobo: String(f.float_limit_kobo),
            singleVoucherLimitKobo: f.single_voucher_limit_kobo
              ? String(f.single_voucher_limit_kobo)
              : null,
            balanceKobo: bal.toString(),
            replenishmentNeededKobo: toReplenish.toString(),
            isActive: f.is_active === true,
          };
        }),
        vouchers: vouchers.map((v) => ({
          id: v.id as string,
          fundId: v.fund_id as string,
          fundName: v.fund_name as string,
          number: v.number as string,
          kind: v.kind as 'fund' | 'expense' | 'replenish',
          date: v.d as string,
          payee: (v.payee as string | null) ?? null,
          description: v.description as string,
          amountKobo: String(v.amount_kobo),
          offsetAccountId: v.offset_account_id as string,
          offsetAccountCode: v.offset_code as string,
          offsetAccountName: v.offset_name as string,
          reference: (v.reference as string | null) ?? null,
          status: v.status as 'posted' | 'reversed',
          entryId: v.entry_id as string,
        })),
      };
    });
  }

  async createFund(a: Actor, input: z.infer<typeof pettyCashFundSchema>) {
    const id = await this.db.forTenant(a.tenantId, async (tx) => {
      const accountId = input.accountId ?? (await this.defaultPettyCashAccount(tx));
      const acc = (
        await tx.query(
          `SELECT id, type, is_active, COALESCE((flags->>'header')::boolean, false) AS is_header
             FROM accounts WHERE id = $1`,
          [accountId],
        )
      ).rows[0];
      if (!acc || !acc.is_active || acc.is_header || acc.type !== 'asset') {
        throw fail(
          'INVALID_PETTY_CASH_ACCOUNT',
          422,
          'Petty cash fund must use an active asset account',
        );
      }

      const fundId = randomUUID();
      await tx.query(
        `INSERT INTO petty_cash_funds
           (id, tenant_id, name, account_id, custodian_id, float_limit_kobo, single_voucher_limit_kobo, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [
          fundId,
          a.tenantId,
          input.name,
          accountId,
          input.custodianId ?? null,
          input.floatLimitKobo,
          input.singleVoucherLimitKobo ?? null,
          a.userId,
        ],
      );

      await this.audit.record(tx, {
        module: 'accounting',
        action: 'petty_cash_fund_created',
        category: 'financial',
        entityType: 'petty_cash_fund',
        entityId: fundId,
        summary: `Petty cash fund created: ${input.name}`,
      });

      return fundId;
    });
    const list = await this.overview(a.tenantId);
    return list.funds.find((f) => f.id === id)!;
  }

  updateFund(a: Actor, id: string, input: z.infer<typeof updatePettyCashFundSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const cur = (await tx.query(`SELECT * FROM petty_cash_funds WHERE id = $1 FOR UPDATE`, [id]))
        .rows[0];
      if (!cur) throw fail('PETTY_CASH_FUND_NOT_FOUND', 404, 'Petty cash fund not found');

      const nextFloat = BigInt(input.floatLimitKobo ?? cur.float_limit_kobo);
      const nextSingle =
        input.singleVoucherLimitKobo === undefined
          ? cur.single_voucher_limit_kobo
            ? BigInt(cur.single_voucher_limit_kobo)
            : null
          : input.singleVoucherLimitKobo === null
            ? null
            : BigInt(input.singleVoucherLimitKobo);
      if (nextSingle !== null && nextSingle > nextFloat) {
        throw fail('INVALID_LIMIT', 422, 'Single voucher limit cannot exceed the float limit');
      }

      await tx.query(
        `UPDATE petty_cash_funds
            SET name = COALESCE($2, name),
                custodian_id = CASE WHEN $3::boolean THEN $4 ELSE custodian_id END,
                float_limit_kobo = $5,
                single_voucher_limit_kobo = $6,
                is_active = COALESCE($7, is_active),
                updated_at = now()
          WHERE id = $1`,
        [
          id,
          input.name ?? null,
          input.custodianId !== undefined,
          input.custodianId ?? null,
          nextFloat.toString(),
          nextSingle ? nextSingle.toString() : null,
          input.isActive ?? null,
        ],
      );

      await this.audit.record(tx, {
        module: 'accounting',
        action: 'petty_cash_fund_updated',
        category: 'financial',
        entityType: 'petty_cash_fund',
        entityId: id,
        summary: `Petty cash fund updated: ${input.name ?? cur.name}`,
      });

      return { id, updated: true };
    });
  }

  postVoucher(a: Actor, fundId: string, input: z.infer<typeof pettyCashVoucherSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
        `petty-cash:${a.tenantId}:${fundId}`,
      ]);
      const fund = (
        await tx.query(
          `SELECT f.*, a.code AS account_code
             FROM petty_cash_funds f
             JOIN accounts a ON a.id = f.account_id AND a.tenant_id = f.tenant_id
            WHERE f.id = $1 FOR UPDATE OF f`,
          [fundId],
        )
      ).rows[0];
      if (!fund) throw fail('PETTY_CASH_FUND_NOT_FOUND', 404, 'Petty cash fund not found');
      if (!fund.is_active)
        throw fail('PETTY_CASH_FUND_INACTIVE', 409, 'This petty cash fund is inactive');

      const amount = BigInt(input.amountKobo);
      const balance = await this.accountBalance(tx, fund.account_id as string);
      const floatLimit = BigInt(fund.float_limit_kobo);
      const singleLimit = fund.single_voucher_limit_kobo
        ? BigInt(fund.single_voucher_limit_kobo)
        : null;

      const id = randomUUID();
      const number = await nextNumber(tx, a.tenantId, 'petty_cash_voucher', 'PCV-');

      let offsetAccountId: string;
      let entryId: string;

      if (input.kind === 'expense') {
        if (singleLimit !== null && amount > singleLimit) {
          throw fail(
            'EXCEEDS_VOUCHER_LIMIT',
            422,
            `Amount exceeds the single voucher limit of ${formatNaira(singleLimit)}`,
          );
        }
        if (amount > balance) {
          throw fail(
            'INSUFFICIENT_PETTY_CASH',
            409,
            `Petty cash balance is ${formatNaira(balance)}, which is not enough for ${formatNaira(amount)}`,
          );
        }
        const expAcc = (
          await tx.query(
            `SELECT id, code, type, is_active, COALESCE((flags->>'header')::boolean, false) AS is_header
               FROM accounts WHERE id = $1`,
            [input.expenseAccountId],
          )
        ).rows[0];
        if (
          !expAcc ||
          !expAcc.is_active ||
          expAcc.is_header ||
          !['expense', 'asset'].includes(expAcc.type as string)
        ) {
          throw fail('INVALID_EXPENSE_ACCOUNT', 422, 'Choose an active expense or asset account');
        }
        offsetAccountId = expAcc.id as string;

        const entry = await this.posting.post(tx, a.tenantId, {
          entryDate: input.date,
          sourceType: 'petty_cash_voucher',
          sourceId: id,
          currency: 'NGN',
          memo: `Petty cash ${number}: ${input.description}`,
          postedBy: a.userId,
          journalType: 'J08',
          lines: [
            { accountCode: expAcc.code as string, debit: amount },
            { accountCode: fund.account_code as string, credit: amount },
          ],
        });
        entryId = entry.id;
      } else {
        // 'fund' (TX043) or 'replenish' (TX045): transfer from bank to petty cash, never exceeding imprest float
        if (balance + amount > floatLimit) {
          throw fail(
            'EXCEEDS_FLOAT_LIMIT',
            409,
            `Transfer would raise petty cash to ${formatNaira(balance + amount)}, above the float limit of ${formatNaira(floatLimit)}`,
          );
        }
        const bankCode = await bankCodeFor(tx, 'bank_transfer', input.bankAccountId);
        const bankAcc = bankCode
          ? (await tx.query(`SELECT id, code FROM accounts WHERE code = $1`, [bankCode])).rows[0]
          : (
              await tx.query(
                `SELECT a.id, a.code FROM account_mappings m
                   JOIN accounts a ON a.id = m.account_id AND a.tenant_id = m.tenant_id
                  WHERE m.key = 'BANK_DEFAULT'`,
              )
            ).rows[0];
        if (!bankAcc)
          throw fail('BANK_ACCOUNT_MISSING', 422, 'No bank account found for petty cash transfer');
        offsetAccountId = bankAcc.id as string;

        const entry = await this.posting.post(tx, a.tenantId, {
          entryDate: input.date,
          sourceType: 'petty_cash_voucher',
          sourceId: id,
          currency: 'NGN',
          memo: `Petty cash ${input.kind} ${number}: ${input.description}`,
          postedBy: a.userId,
          journalType: 'J11',
          lines: [
            { accountCode: fund.account_code as string, debit: amount },
            { accountCode: bankAcc.code as string, credit: amount },
          ],
        });
        entryId = entry.id;
      }

      await tx.query(
        `INSERT INTO petty_cash_vouchers
           (id, tenant_id, fund_id, number, kind, voucher_date, payee, description, amount_kobo,
            offset_account_id, bank_account_id, reference, entry_id, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [
          id,
          a.tenantId,
          fundId,
          number,
          input.kind,
          input.date,
          input.payee ?? null,
          input.description,
          amount.toString(),
          offsetAccountId,
          input.bankAccountId ?? null,
          input.reference ?? null,
          entryId,
          a.userId,
        ],
      );

      await this.audit.record(tx, {
        module: 'accounting',
        action: `petty_cash_${input.kind}`,
        category: 'financial',
        entityType: 'petty_cash_voucher',
        entityId: id,
        summary: `Petty cash ${input.kind} ${number}: ${input.description}`,
        changes: { amountKobo: { from: null, to: amount.toString() } },
      });

      return { id, number, kind: input.kind, amountKobo: amount.toString(), entryId };
    });
  }

  /** Someone counts the cash. When it differs from the books, a second person agrees before the books follow. */
  async count(a: Actor, fundId: string, i: z.infer<typeof pettyCashCountSchema>) {
    const payload = await this.db.forTenant(a.tenantId, async (tx) => {
      const f = (
        await tx.query(
          `SELECT f.*, EXISTS (SELECT 1 FROM petty_cash_funds o WHERE o.account_id = f.account_id AND o.id <> f.id AND o.is_active) AS shared,
                  EXISTS (SELECT 1 FROM posting_requests r WHERE r.kind = 'petty_cash_count' AND r.status = 'requested' AND r.payload->>'fundId' = f.id::text) AS waiting
             FROM petty_cash_funds f WHERE f.id=$1`,
          [fundId],
        )
      ).rows[0];
      if (!f) throw fail('PETTY_CASH_FUND_NOT_FOUND', 404, 'Petty cash fund not found');
      if (f.shared)
        throw fail(
          'SHARED_ACCOUNT',
          409,
          'Another fund uses the same account, so the books cannot say what this one should hold. Give each fund an account of its own',
        );
      if (f.waiting)
        throw fail('COUNT_WAITING', 409, 'The last count of this fund still waits for approval');
      const expected = await this.accountBalance(tx, f.account_id as string);
      if (expected !== BigInt(i.countedKobo) && !i.note)
        throw fail(
          'NOTE_REQUIRED',
          422,
          `The books show ${formatNaira(expected)}. Say what you know about the difference`,
        );
      return {
        title: `Petty cash count, ${f.name}`,
        body: {
          fundId,
          expected: expected.toString(),
          counted: i.countedKobo,
          note: i.note ?? null,
          at: this.clock.now().toISOString(),
        } satisfies CountPayload,
      };
    });
    const diff = BigInt(payload.body.counted) - BigInt(payload.body.expected);
    if (diff === 0n)
      return this.db.forTenant(a.tenantId, (tx) => this.countIn(tx, a, payload.body));
    return this.requests.submit(a, 'petty_cash_count', payload.body, {
      title: `${payload.title}: ${formatNaira(diff < 0n ? -diff : diff)} ${diff < 0n ? 'short' : 'over'}`,
      amount: diff < 0n ? -diff : diff,
    });
  }

  private async countIn(tx: Tx, a: Actor, p: CountPayload) {
    await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
      `petty-cash:${a.tenantId}:${p.fundId}`,
    ]);
    const f = (
      await tx.query(
        `SELECT f.name, a.code FROM petty_cash_funds f JOIN accounts a ON a.id = f.account_id AND a.tenant_id = f.tenant_id WHERE f.id=$1`,
        [p.fundId],
      )
    ).rows[0];
    const diff = BigInt(p.counted) - BigInt(p.expected);
    const size = diff < 0n ? -diff : diff;
    const id = randomUUID();
    const number = await nextNumber(tx, a.tenantId, 'petty_cash_count', 'PCC-');
    const date = lagosDate(new Date(p.at));
    let entryId: string | null = null;
    if (size > 0n) {
      // short is a cost; over belongs to someone, and waits as money of unknown origin until that is known
      const other = diff < 0n ? ('CASH_VARIANCE' as const) : ('UNIDENTIFIED_RECEIPTS' as const);
      await ensureMapped(tx, a.tenantId, [other]);
      const entry = await this.posting.post(tx, a.tenantId, {
        entryDate: date,
        sourceType: 'petty_cash_count',
        sourceId: id,
        currency: 'NGN',
        memo: `Petty cash ${diff < 0n ? 'short' : 'over'} at count ${number}, ${f.name}`,
        postedBy: a.userId,
        journalType: 'J21',
        lines:
          diff < 0n
            ? [
                { accountKey: other, debit: size },
                { accountCode: f.code as string, credit: size },
              ]
            : [
                { accountCode: f.code as string, debit: size },
                { accountKey: other, credit: size },
              ],
      });
      entryId = entry.id;
    }
    await tx.query(
      `INSERT INTO petty_cash_counts (id, tenant_id, fund_id, number, counted_on, expected_kobo, counted_kobo, note, entry_id, surplus_held, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [
        id,
        a.tenantId,
        p.fundId,
        number,
        date,
        p.expected,
        p.counted,
        p.note,
        entryId,
        (diff > 0n ? diff : 0n).toString(),
        a.userId,
      ],
    );
    await this.audit.record(tx, {
      module: 'accounting',
      action: 'petty_cash_counted',
      category: 'financial',
      entityType: 'petty_cash_count',
      entityId: id,
      summary: `${f.name} counted: ${size === 0n ? 'agrees with the books' : `${formatNaira(size)} ${diff < 0n ? 'short' : 'over'}`}`,
      changes: { cash: { from: p.expected, to: p.counted } },
    });
    return { id, number, differenceKobo: diff.toString(), entryId };
  }

  /** What extra cash found at a count turned out to be. */
  explainSurplus(a: Actor, id: string, i: z.infer<typeof classifySurplusSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const c = (
        await tx.query(
          `SELECT *, counted_on::text AS d FROM petty_cash_counts WHERE id=$1 FOR UPDATE`,
          [id],
        )
      ).rows[0];
      if (!c) throw fail('COUNT_NOT_FOUND', 404, 'Petty cash count not found');
      const held = BigInt(c.surplus_held);
      if (held === 0n)
        throw fail('NOTHING_HELD', 409, 'No extra cash from this count is waiting to be explained');
      const today = lagosDate(this.clock.now());
      const date = i.date ?? today;
      if (date > today) throw fail('FUTURE_DATE', 422, 'Choose today or an earlier date');
      if (date < c.d) throw fail('INVALID_DATE', 422, `The cash was counted on ${c.d}`);
      const to = (
        await tx.query(
          `SELECT id, code, name FROM accounts WHERE id=$1 AND type IN ('income','liability') AND is_active AND NOT is_control
              AND subtype IS DISTINCT FROM 'header' AND id IS DISTINCT FROM (SELECT account_id FROM account_mappings WHERE key='UNIDENTIFIED_RECEIPTS')`,
          [i.accountId],
        )
      ).rows[0];
      if (!to)
        throw fail('INVALID_ACCOUNT', 422, 'Choose an income account, or one for money you owe');
      const entry = await this.posting.post(tx, a.tenantId, {
        entryDate: date,
        sourceType: 'petty_cash_surplus',
        sourceId: id,
        currency: 'NGN',
        memo: `Extra petty cash at ${c.number}: ${i.note}`,
        postedBy: a.userId,
        journalType: 'J21',
        lines: [
          { accountKey: 'UNIDENTIFIED_RECEIPTS', debit: held },
          { accountCode: to.code as string, credit: held },
        ],
      });
      await tx.query(
        `UPDATE petty_cash_counts SET surplus_held=0, surplus_entry_id=$2, surplus_account_id=$3 WHERE id=$1`,
        [id, entry.id, to.id],
      );
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'petty_cash_surplus_explained',
        category: 'financial',
        entityType: 'petty_cash_count',
        entityId: id,
        summary: `Extra cash at count ${c.number} moved to ${to.code} ${to.name}: ${i.note}`,
      });
      return { id, entryId: entry.id };
    });
  }

  reverseVoucher(a: Actor, id: string, reason: string) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const v = (await tx.query(`SELECT * FROM petty_cash_vouchers WHERE id = $1 FOR UPDATE`, [id]))
        .rows[0];
      if (!v) throw fail('VOUCHER_NOT_FOUND', 404, 'Petty cash voucher not found');
      if (v.status === 'reversed') {
        throw fail('ALREADY_REVERSED', 409, 'This petty cash voucher has already been reversed');
      }

      const rev = await this.posting.reverse(tx, a.tenantId, v.entry_id as string, {
        entryDate: lagosDate(this.clock.now()),
        memo: `Reversal of petty cash voucher ${v.number}: ${reason}`,
        postedBy: a.userId,
      });

      await tx.query(
        `UPDATE petty_cash_vouchers
            SET status = 'reversed', reversal_entry_id = $2, reversal_reason = $3
          WHERE id = $1`,
        [id, rev.id, reason],
      );

      await this.audit.record(tx, {
        module: 'accounting',
        action: 'petty_cash_voucher_reversed',
        category: 'financial',
        entityType: 'petty_cash_voucher',
        entityId: id,
        summary: `Petty cash voucher ${v.number} reversed: ${reason}`,
      });

      return {
        id,
        number: v.number as string,
        status: 'reversed' as const,
        reversalEntryId: rev.id,
      };
    });
  }
}
