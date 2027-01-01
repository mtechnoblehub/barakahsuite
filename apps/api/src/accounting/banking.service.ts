import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { z } from 'zod';
import type {
  bankAccountSchema,
  assignLineSchema,
  bookLineSchema,
  importStatementSchema,
  reconciliationSchema,
  transferSchema,
  updateBankAccountSchema,
  bankOpeningBalanceSchema,
  updateReconciliationSchema,
  matchSeveralSchema,
} from '@barakah/contracts';
import { AuditService } from '../audit/audit.service.js';
import { Clock } from '../common/clock.js';
import { EntitlementsService } from '../access/entitlements.service.js';
import { assertForeign, converted, isForeign, rateOn, SIGNED_AMOUNT } from './fx.js';
import { impliedRate } from './fx.logic.js';
import { DomainError } from '../common/domain-error.js';
import { PostingEngine } from '../core/ledger/posting.engine.js';
import { DbService, type Tx } from '../db/db.service.js';
import {
  autoMatch,
  candidates,
  detectStatementFormat,
  fingerprints,
  parseCsv,
  parseMt940Statement,
  parseOfxStatement,
  reconciliationDifference,
  readStatement,
  type StatementRow,
} from './banking.logic.js';
import { InvoicePaymentsService } from './invoice-payments.service.js';
import { membersWithPermission } from '../notifications/recipients.js';
import { fail, lagosDate, nextBankCode, nextNumber } from './shared.js';
import { type Actor, retryOnKeyRace } from './sales.service.js';
import { formatNaira } from '../notifications/format.js';

const mask = (n: string | null) =>
  n ? `${'*'.repeat(Math.max(0, n.length - 4))}${n.slice(-4)}` : null;

/** How much of an entry on the bank account its parts explain. */
const BOOK_PARTS = `COALESCE((SELECT SUM(mp.amount) FROM bank_match_parts mp WHERE mp.journal_line_id = jl.id), 0)`;
/** A statement line is dealt with once it has an entry of its own, or its parts come to the whole amount. */
const STATEMENT_MATCHED = `(s.matched_journal_line_id IS NOT NULL OR s.parts_total = s.amount)`;

const UNMATCHED_LEDGER = `SELECT * FROM (SELECT jl.id, je.entry_date::text AS date, ${SIGNED_AMOUNT} - ${BOOK_PARTS} AS amount, ${BOOK_PARTS} <> 0 AS partly, COALESCE(jl.memo, je.memo) AS memo, je.source_type, je.entry_no, je.reversal_of_id IS NOT NULL AS reversal
  FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id JOIN accounts acc ON acc.id = jl.account_id
 WHERE jl.account_id = $1 AND jl.fx_amount IS DISTINCT FROM 0 -- a change of rate alone never shows on a statement
   AND NOT EXISTS (SELECT 1 FROM bank_statement_lines s WHERE s.matched_journal_line_id = jl.id)
   -- a statement line recorded wrongly and taken back on the same day: the two undo each other
   AND NOT (je.source_type = 'bank_statement_line' AND EXISTS (SELECT 1 FROM journal_entries r WHERE r.reversal_of_id = je.id AND r.entry_date = je.entry_date))
   AND NOT EXISTS (SELECT 1 FROM journal_entries o WHERE o.id = je.reversal_of_id AND o.source_type = 'bank_statement_line' AND o.entry_date = je.entry_date)
) open_lines WHERE amount <> 0`;

/** The entries behind a line matched in parts. */
const PARTS = `(SELECT json_agg(json_build_object('entryNo', pe.entry_no, 'memo', COALESCE(pl.memo, pe.memo), 'amount', mp.amount::text) ORDER BY pe.entry_no)
   FROM bank_match_parts mp JOIN journal_lines pl ON pl.id = mp.journal_line_id JOIN journal_entries pe ON pe.id = pl.entry_id WHERE mp.statement_line_id = s.id) AS parts`;

const ledgerView = (x: any) => ({
  id: x.id,
  date: x.date,
  amount: String(x.amount),
  memo: x.memo,
  type: x.source_type,
  entryNo: Number(x.entry_no),
  reversal: x.reversal,
  /** part of it is matched already, and this is the rest */
  partly: x.partly === true,
});
const lineView = (x: any, today: string) => ({
  id: x.id,
  date: x.txn_d,
  description: x.description,
  reference: x.reference,
  amount: String(x.amount),
  balance: x.balance === null ? null : String(x.balance),
  matched: x.matched_journal_line_id
    ? {
        journalLineId: x.matched_journal_line_id,
        entryNo: x.entry_no === null ? null : Number(x.entry_no),
        memo: x.matched_memo,
        at: x.matched_at,
        booked: !!x.booked_entry_id,
      }
    : String(x.parts_total) === String(x.amount)
      ? {
          journalLineId: null,
          entryNo: null,
          memo: null,
          at: null,
          booked: false,
        }
      : null,
  /** what is left to match, when several entries or part of one are set against it */
  open: x.matched_journal_line_id ? '0' : (BigInt(x.amount) - BigInt(x.parts_total)).toString(),
  parts: (x.parts ?? []) as Array<{ entryNo: number; memo: string | null; amount: string }>,
  /** days it has waited for a match; null once matched */
  waiting:
    x.matched_journal_line_id || String(x.parts_total) === String(x.amount)
      ? null
      : Math.max(0, Math.round((Date.parse(today) - Date.parse(x.txn_d)) / 86_400_000)),
  assigned: x.assigned_to
    ? {
        userId: x.assigned_to as string,
        name: x.assignee as string,
        note: (x.assigned_note as string | null) ?? null,
        at: x.assigned_at as string,
      }
    : null,
});

@Injectable()
export class BankingService {
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(PostingEngine) private readonly posting: PostingEngine,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(Clock) private readonly clock: Clock,
    @Inject(InvoicePaymentsService) private readonly lookups: InvoicePaymentsService,
    @Inject(EntitlementsService) private readonly entitlements: EntitlementsService,
  ) {}
  private today = () => lagosDate(this.clock.now());

  // ============================================================ bank accounts

  private async ensureDefault(tx: Tx, tenantId: string) {
    const has = (await tx.query(`SELECT 1 FROM bank_accounts WHERE is_default`)).rowCount;
    if (has) return;
    const m = (await tx.query(`SELECT account_id FROM account_mappings WHERE key='BANK_DEFAULT'`))
      .rows[0];
    if (!m) return;
    await tx.query(
      `INSERT INTO bank_accounts (id, tenant_id, name, ledger_account_id, is_default) VALUES ($1,$2,'Main bank account',$3,true) ON CONFLICT DO NOTHING`,
      [randomUUID(), tenantId, m.account_id],
    );
  }

  private async load(tx: Tx, id: string, lock = false) {
    const b = (
      await tx.query(
        `SELECT b.*, a.code AS ledger_code, a.name AS ledger_name FROM bank_accounts b JOIN accounts a ON a.id = b.ledger_account_id AND a.tenant_id = b.tenant_id WHERE b.id=$1 ${lock ? 'FOR UPDATE OF b' : ''}`,
        [id],
      )
    ).rows[0];
    if (!b) throw fail('BANK_ACCOUNT_NOT_FOUND', 404, 'Bank account not found');
    return b;
  }

  private async summary(tx: Tx, b: any) {
    const bal = (
      await tx.query(
        `SELECT COALESCE(SUM(jl.debit - jl.credit),0)::text AS naira, COALESCE(SUM(${SIGNED_AMOUNT}),0)::text AS own
           FROM journal_lines jl JOIN accounts acc ON acc.id = jl.account_id WHERE jl.account_id=$1`,
        [b.ledger_account_id],
      )
    ).rows[0];
    const unmatchedStmt = (
      await tx.query(
        `SELECT COUNT(*)::int AS n FROM bank_statement_lines s WHERE bank_account_id=$1 AND NOT ${STATEMENT_MATCHED}`,
        [b.id],
      )
    ).rows[0].n;
    const unmatchedBook = (
      await tx.query(`SELECT COUNT(*)::int AS n FROM (${UNMATCHED_LEDGER}) u`, [
        b.ledger_account_id,
      ])
    ).rows[0].n;
    const last = (
      await tx.query(
        `SELECT as_of::text AS d FROM bank_reconciliations WHERE bank_account_id=$1 AND status='finished' ORDER BY as_of DESC LIMIT 1`,
        [b.id],
      )
    ).rows[0];
    return {
      id: b.id,
      name: b.name,
      bankName: b.bank_name,
      accountNumber: mask(b.account_number),

      accountHolder: (b.account_holder as string | null) ?? null,
      verified: b.verified_at !== null && b.verified_at !== undefined,
      currency: b.currency,
      isDefault: b.is_default,
      isActive: b.is_active,
      ledgerAccount: { id: b.ledger_account_id, code: b.ledger_code, name: b.ledger_name },
      /** in naira, as the books hold it */
      ledgerBalance: bal.naira as string,
      /** in the account's own currency */
      balance: bal.own as string,
      unmatchedStatementLines: unmatchedStmt,
      unclearedLedgerLines: unmatchedBook,
      lastReconciledTo: last?.d ?? null,
    };
  }

  async listAccounts(a: Actor) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      await this.ensureDefault(tx, a.tenantId);
      const r = await tx.query(
        `SELECT b.*, x.code AS ledger_code, x.name AS ledger_name FROM bank_accounts b JOIN accounts x ON x.id = b.ledger_account_id AND x.tenant_id = b.tenant_id ORDER BY b.is_default DESC, lower(b.name), b.id`,
      );
      return { bankAccounts: await Promise.all(r.rows.map((b) => this.summary(tx, b))) };
    });
  }

  async options(a: Actor) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      await this.ensureDefault(tx, a.tenantId);
      const r = await tx.query(
        `SELECT id, name, bank_name, right(account_number, 4) AS last4, is_default, currency FROM bank_accounts WHERE is_active ORDER BY is_default DESC, lower(name), id`,
      );
      return {
        bankAccounts: r.rows.map((b) => ({
          id: b.id as string,
          name: b.name as string,
          bankName: (b.bank_name as string | null) ?? null,
          last4: (b.last4 as string | null) ?? null,
          isDefault: b.is_default as boolean,
          currency: b.currency as string,
        })),
      };
    });
  }

  async getAccount(a: Actor, id: string) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      await this.ensureDefault(tx, a.tenantId);
      return this.summary(tx, await this.load(tx, id));
    });
  }

  async directory() {
    return { banks: await this.lookups.banks() };
  }

  verify(bankCode: string, accountNumber: string) {
    return this.lookups.lookup(bankCode, accountNumber);
  }

  private async check(i: { bankCode?: string; accountNumber?: string | null }) {
    if (!i.bankCode) return null;
    let bankName: string | undefined;
    try {
      bankName = (await this.lookups.banks()).find((b) => b.code === i.bankCode)?.name;
    } catch (e) {
      if (e instanceof DomainError && e.code === 'TEMPORARILY_UNAVAILABLE')
        return { unverified: true as const };
      throw e;
    }
    if (!bankName) throw fail('UNKNOWN_BANK', 422, 'Choose a bank from the list');
    try {
      const r = await this.lookups.lookup(i.bankCode, i.accountNumber ?? '');
      return { bankName, holder: r.accountName, unverified: false as const };
    } catch (e) {
      if (e instanceof DomainError && e.code === 'TEMPORARILY_UNAVAILABLE')
        return { bankName, unverified: true as const };
      throw e;
    }
  }

  async createAccount(a: Actor, i: z.infer<typeof bankAccountSchema>) {
    // asked outside the transaction: a call to the bank must not hold the books' locks
    const checked = await this.check(i);
    return this.db.forTenant(a.tenantId, async (tx) => {
      await this.ensureDefault(tx, a.tenantId);
      if (i.currency) await assertForeign(tx, this.entitlements, i.currency);
      let ledgerId = i.ledgerAccountId;
      if (ledgerId) {
        const x = (
          await tx.query(
            `SELECT id, type, subtype, is_active, currency FROM accounts WHERE id=$1`,
            [ledgerId],
          )
        ).rows[0];
        if (!x) throw fail('ACCOUNT_NOT_FOUND', 422, 'Account not found');
        if (x.type !== 'asset' || x.subtype !== 'bank')
          throw fail('NOT_A_BANK_ACCOUNT', 422, 'That account in the chart is not a bank account');
        if (!x.is_active) throw fail('ACCOUNT_INACTIVE', 422, 'That account is inactive');
        if ((x.currency ?? 'NGN') !== (i.currency ?? 'NGN'))
          throw fail(
            'ACCOUNT_CURRENCY',
            422,
            `That account in the chart is kept in ${x.currency ?? 'NGN'}. Leave it out to have a new one made`,
          );
        if (
          (await tx.query(`SELECT 1 FROM bank_accounts WHERE ledger_account_id=$1`, [ledgerId]))
            .rowCount
        )
          throw fail('ALREADY_A_BANK_ACCOUNT', 409, 'That account already is a bank account');
      } else {
        const { code, parent } = await nextBankCode(tx);
        ledgerId = randomUUID();
        await tx.query(
          `INSERT INTO accounts (id, tenant_id, code, name, type, subtype, parent_id, currency) VALUES ($1,$2,$3,$4,'asset','bank',$5,$6)`,
          [ledgerId, a.tenantId, code, `Bank - ${i.name}`, parent, i.currency ?? null],
        );
      }
      const id = randomUUID();
      await tx.query(
        `INSERT INTO bank_accounts (id, tenant_id, name, bank_name, account_number, ledger_account_id, created_by, bank_code, account_holder, verified_at, account_type, currency) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [
          id,
          a.tenantId,
          i.name.trim(),
          (checked && 'bankName' in checked ? checked.bankName : undefined) ?? i.bankName ?? null,
          i.accountNumber ?? null,
          ledgerId,
          a.userId,
          i.bankCode ?? null,
          checked && !checked.unverified ? checked.holder : null,
          checked && !checked.unverified ? this.clock.now().toISOString() : null,
          i.accountType ?? 'bank',
          i.currency ?? 'NGN',
        ],
      );
      const opening = i.openingBalance ? BigInt(i.openingBalance) : 0n;
      if (opening > 0n) {
        const code = (await tx.query(`SELECT code FROM accounts WHERE id=$1`, [ledgerId])).rows[0]
          .code as string;
        const date = i.openingDate ?? this.today();
        if (date > this.today())
          throw fail('FUTURE_DATE', 422, 'The opening balance cannot be dated in the future');
        const own = await this.inBooks(tx, i.currency ?? 'NGN', opening, date, i.openingRate);
        await this.posting.post(tx, a.tenantId, {
          entryDate: date,
          sourceType: 'bank_opening_balance',
          sourceId: id,
          currency: 'NGN',
          memo: `Opening balance: ${i.name.trim()}`,
          postedBy: a.userId,
          lines: [
            { accountCode: code, debit: own.naira, fx: own.fx },
            { accountKey: 'OWNER_CAPITAL', credit: own.naira },
          ],
        });
      }
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'bank_account_created',
        category: 'financial',
        entityType: 'bank_account',
        entityId: id,
        summary: `Bank account ${i.name.trim()} added`,
      });
      return this.summary(tx, await this.load(tx, id));
    });
  }

  /**
   * The opening entry in force for a bank account: the one posted when it was added, or by its last correction, and
   * not reversed since. Its amount is what it put into the account (negative when overdrawn).
   */
  private async currentOpening(
    tx: Tx,
    b: { id: string; ledger_account_id: string },
  ): Promise<{ entryId: string; date: string; amount: bigint } | null> {
    const r = (
      await tx.query(
        `SELECT je.id, je.entry_date::text AS date,
                COALESCE(SUM(${SIGNED_AMOUNT}) FILTER (WHERE jl.account_id = $2), 0)::text AS amount
           FROM journal_entries je
           JOIN journal_lines jl ON jl.entry_id = je.id AND jl.tenant_id = je.tenant_id
           JOIN accounts acc ON acc.id = jl.account_id
          WHERE je.source_type = 'bank_opening_balance' AND je.reversal_of_id IS NULL
            AND (je.source_id = $1
                 OR je.source_id IN (SELECT id FROM bank_opening_adjustments WHERE bank_account_id = $1))
            AND NOT EXISTS (SELECT 1 FROM journal_entries rv
                             WHERE rv.tenant_id = je.tenant_id AND rv.reversal_of_id = je.id)
          GROUP BY je.id
          ORDER BY je.entry_no DESC
          LIMIT 1`,
        [b.id, b.ledger_account_id],
      )
    ).rows[0];
    return r ? { entryId: r.id as string, date: r.date as string, amount: BigInt(r.amount) } : null;
  }

  /** The opening balance in force, and the corrections made to it, newest first. */
  async getOpeningBalance(a: Actor, id: string) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const b = await this.load(tx, id);
      const cur = await this.currentOpening(tx, b);
      const history = (
        await tx.query(
          `SELECT o.previous_amount::text, o.previous_date::text, o.amount::text, o.as_of::text, o.reason,
                  o.created_at, u.name AS by_name
             FROM bank_opening_adjustments o LEFT JOIN users u ON u.id = o.created_by
            WHERE o.bank_account_id = $1
            ORDER BY o.created_at DESC`,
          [id],
        )
      ).rows;
      return {
        amount: (cur?.amount ?? 0n).toString(),
        date: cur?.date ?? null,
        corrections: history.map((h) => ({
          from: {
            amount: h.previous_amount as string,
            date: (h.previous_date as string | null) ?? null,
          },
          to: { amount: h.amount as string, date: h.as_of as string },
          reason: h.reason as string,
          by: (h.by_name as string | null) ?? null,
          at: (h.created_at as Date).toISOString(),
        })),
      };
    });
  }

  /**
   * Corrects a bank account's opening balance: the opening entry in force is reversed on its own date and the new
   * amount posted on the date given, so the books show both and nothing is edited. A finished reconciliation on or
   * after either date relied on the old figure, so it must be reopened first.
   */
  async setOpeningBalance(a: Actor, id: string, i: z.infer<typeof bankOpeningBalanceSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const b = await this.load(tx, id, true);
      if (i.date > this.today())
        throw fail('FUTURE_DATE', 422, 'The opening balance cannot be dated in the future');
      const amount = BigInt(i.amount);
      const cur = await this.currentOpening(tx, b);
      if (cur && cur.amount === amount && cur.date === i.date && !i.rate)
        throw fail('NOTHING_TO_CHANGE', 422, 'That is the opening balance already');
      if (!cur && amount === 0n)
        throw fail('NOTHING_TO_CHANGE', 422, 'This account has no opening balance to remove');
      const earliest = cur && cur.date < i.date ? cur.date : i.date;
      const reconciled = (
        await tx.query(
          `SELECT as_of::text AS d FROM bank_reconciliations
            WHERE bank_account_id = $1 AND status = 'finished' AND as_of >= $2::date
            ORDER BY as_of LIMIT 1`,
          [id, earliest],
        )
      ).rows[0];
      if (reconciled)
        throw fail(
          'RECONCILED',
          409,
          `A finished reconciliation on ${reconciled.d as string} relies on the current opening balance. Reopen it first, then correct the opening balance`,
        );

      const adjustmentId = randomUUID();
      let reversalId: string | null = null;
      if (cur) {
        const rv = await this.posting.reverse(tx, a.tenantId, cur.entryId, {
          entryDate: cur.date,
          memo: `Opening balance corrected: ${b.name as string}`,
          postedBy: a.userId,
        });
        reversalId = rv.id;
      }
      let entryId: string | null = null;
      if (amount !== 0n) {
        const { naira: value, fx } = await this.inBooks(
          tx,
          b.currency,
          amount > 0n ? amount : -amount,
          i.date,
          i.rate,
        );
        const posted = await this.posting.post(tx, a.tenantId, {
          entryDate: i.date,
          sourceType: 'bank_opening_balance',
          sourceId: adjustmentId,
          currency: 'NGN',
          memo: `Opening balance: ${b.name as string} (corrected)`,
          postedBy: a.userId,
          lines:
            amount > 0n
              ? [
                  { accountCode: b.ledger_code as string, debit: value, fx },
                  { accountKey: 'OWNER_CAPITAL', credit: value },
                ]
              : [
                  { accountKey: 'OWNER_CAPITAL', debit: value },
                  { accountCode: b.ledger_code as string, credit: value, fx },
                ],
        });
        entryId = posted.id;
      }
      await tx.query(
        `INSERT INTO bank_opening_adjustments (id, tenant_id, bank_account_id, previous_amount, previous_date, amount,
                                               as_of, reason, entry_id, reversal_entry_id, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [
          adjustmentId,
          a.tenantId,
          id,
          (cur?.amount ?? 0n).toString(),
          cur?.date ?? null,
          amount.toString(),
          i.date,
          i.reason,
          entryId,
          reversalId,
          a.userId,
        ],
      );
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'bank_opening_balance_corrected',
        category: 'financial',
        entityType: 'bank_account',
        entityId: id,
        summary: `Opening balance of ${b.name as string} corrected. Reason: ${i.reason}`,
        changes: {
          openingBalance: { from: (cur?.amount ?? 0n).toString(), to: amount.toString() },
          openingDate: { from: cur?.date ?? null, to: i.date },
        },
      });
      return this.summary(tx, await this.load(tx, id));
    });
  }

  async updateAccount(a: Actor, id: string, i: z.infer<typeof updateBankAccountSchema>) {
    const checked = await this.check(i); // asked of the bank outside the transaction
    return this.db.forTenant(a.tenantId, async (tx) => {
      const b = await this.load(tx, id, true);
      if (i.isActive === false && b.is_default)
        throw fail(
          'CANNOT_DEACTIVATE_DEFAULT',
          409,
          'The main bank account cannot be switched off',
        );
      await tx.query(
        `UPDATE bank_accounts SET name=$2, bank_name=$3, account_number=$4, is_active=$5, updated_at=$6, bank_code=$7, account_holder=$8, verified_at=$9 WHERE id=$1`,
        [
          id,
          i.name?.trim() ?? b.name,
          (checked && 'bankName' in checked ? checked.bankName : undefined) ??
            (i.bankName === undefined ? b.bank_name : i.bankName),
          i.accountNumber === undefined ? b.account_number : i.accountNumber,
          i.isActive ?? b.is_active,
          this.clock.now().toISOString(),
          // a new number is only as good as its check: without one the old holder's name must not stay beside it
          i.bankCode ?? (i.accountNumber === undefined ? b.bank_code : null),
          checked && !checked.unverified
            ? checked.holder
            : i.accountNumber === undefined
              ? b.account_holder
              : null,
          checked && !checked.unverified
            ? this.clock.now().toISOString()
            : i.accountNumber === undefined
              ? b.verified_at
              : null,
        ],
      );
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'bank_account_updated',
        category: 'financial',
        entityType: 'bank_account',
        entityId: id,
        summary: `Bank account ${i.name ?? b.name} updated`,
        changes: {
          name: { from: b.name, to: i.name ?? b.name },
          isActive: { from: b.is_active, to: i.isActive ?? b.is_active },
        },
      });
      return this.summary(tx, await this.load(tx, id));
    });
  }

  // ======================================================= statement import

  async importStatement(a: Actor, accountId: string, i: z.infer<typeof importStatementSchema>) {
    let rows: StatementRow[];
    let source: 'csv' | 'ofx' | 'mt940' | 'rows' = 'rows';
    const rawText = i.content ?? i.csv;
    if (rawText !== undefined) {
      const detected =
        i.format && i.format !== 'auto' ? i.format : detectStatementFormat(rawText, i.fileName);
      source = detected;
      let parsed: { rows: StatementRow[]; problems: Array<{ line: number; problem: string }> };
      if (detected === 'ofx') {
        parsed = parseOfxStatement(rawText);
      } else if (detected === 'mt940') {
        parsed = parseMt940Statement(rawText);
      } else {
        let table: string[][];
        try {
          table = parseCsv(rawText);
        } catch (e) {
          throw new DomainError('INVALID_CSV', 422, (e as Error).message);
        }
        parsed = readStatement(table, i.dateOrder ?? 'dmy');
      }
      if (parsed.problems.length)
        throw new DomainError(
          'INVALID_STATEMENT',
          422,
          'The statement could not be read. Nothing was imported',
          parsed.problems
            .slice(0, 50)
            .map((p) => ({ path: `line ${p.line}`, message: p.problem, code: 'INVALID_ROW' })),
        );
      rows = parsed.rows;
    } else {
      rows = i.rows!.map((x) => ({
        date: x.date,
        description: x.description,
        reference: x.reference ?? null,
        amount: BigInt(x.amount),
        balance: x.balance === undefined ? null : BigInt(x.balance),
      }));
    }
    if (rows.length > 5000)
      throw fail('TOO_MANY_LINES', 422, 'A statement import is limited to 5,000 lines');
    return this.db.forTenant(a.tenantId, async (tx) => {
      const b = await this.load(tx, accountId, true);
      if (!b.is_active)
        throw fail('BANK_ACCOUNT_INACTIVE', 422, 'That bank account is no longer in use');
      const prints = fingerprints(rows);
      const importId = randomUUID();
      const dates = rows.map((r) => r.date).sort();
      await tx.query(
        `INSERT INTO bank_statement_imports (id, tenant_id, bank_account_id, source, file_name, lines_in_file, lines_added, lines_skipped, date_from, date_to, imported_by) VALUES ($1,$2,$3,$4,$5,$6,0,0,$7,$8,$9)`,
        [
          importId,
          a.tenantId,
          accountId,
          source,
          i.fileName ?? null,
          rows.length,
          dates[0],
          dates.at(-1),
          a.userId,
        ],
      );
      let added = 0;
      for (const [n, r] of rows.entries()) {
        const ins = await tx.query(
          `INSERT INTO bank_statement_lines (id, tenant_id, bank_account_id, import_id, txn_date, description, reference, amount, balance, fingerprint) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (tenant_id, bank_account_id, fingerprint) DO NOTHING`,
          [
            randomUUID(),
            a.tenantId,
            accountId,
            importId,
            r.date,
            r.description.slice(0, 300),
            r.reference,
            r.amount.toString(),
            r.balance?.toString() ?? null,
            prints[n],
          ],
        );
        added += ins.rowCount ?? 0;
      }
      await tx.query(
        `UPDATE bank_statement_imports SET lines_added=$2, lines_skipped=$3 WHERE id=$1`,
        [importId, added, rows.length - added],
      );
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'statement_imported',
        category: 'financial',
        entityType: 'bank_account',
        entityId: accountId,
        summary: `${added} statement lines imported to ${b.name}${added < rows.length ? ` (${rows.length - added} already there)` : ''}`,
        changes: { lines: { from: null, to: String(added) } },
      });
      return {
        importId,
        format: source,
        linesInFile: rows.length,
        added,
        skipped: rows.length - added,
        from: dates[0],
        to: dates.at(-1),
      };
    });
  }

  async listLines(
    a: Actor,
    accountId: string,
    q: {
      status?: 'matched' | 'unmatched';
      from?: string;
      to?: string;
      limit?: number;
      offset?: number;
    },
  ) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      await this.load(tx, accountId);
      const r = await tx.query(
        `SELECT s.*, s.txn_date::text AS txn_d, je.entry_no, COALESCE(jl.memo, je.memo) AS matched_memo,
                (SELECT u.name FROM users u WHERE u.id = s.assigned_to) AS assignee, ${PARTS}
           FROM bank_statement_lines s LEFT JOIN journal_lines jl ON jl.id = s.matched_journal_line_id LEFT JOIN journal_entries je ON je.id = jl.entry_id
          WHERE s.bank_account_id=$1 AND ($2::text IS NULL OR ($2 = 'matched') = ${STATEMENT_MATCHED})
            AND ($3::date IS NULL OR s.txn_date >= $3) AND ($4::date IS NULL OR s.txn_date <= $4)
          ORDER BY s.txn_date DESC, s.created_at DESC, s.id LIMIT $5 OFFSET $6`,
        [
          accountId,
          q.status ?? null,
          q.from ?? null,
          q.to ?? null,
          Math.min(q.limit ?? 100, 500),
          q.offset ?? 0,
        ],
      );
      const today = lagosDate(this.clock.now());
      return { lines: r.rows.map((x) => lineView(x, today)) };
    });
  }

  async unclearedLedger(
    a: Actor,
    accountId: string,
    q: { from?: string; to?: string; limit?: number; offset?: number },
  ) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const b = await this.load(tx, accountId);
      const r = await tx.query(
        `SELECT * FROM (${UNMATCHED_LEDGER}) u WHERE ($2::date IS NULL OR u.date::date >= $2) AND ($3::date IS NULL OR u.date::date <= $3) ORDER BY u.date DESC, u.entry_no DESC LIMIT $4 OFFSET $5`,
        [
          b.ledger_account_id,
          q.from ?? null,
          q.to ?? null,
          Math.min(q.limit ?? 100, 500),
          q.offset ?? 0,
        ],
      );
      return { lines: r.rows.map(ledgerView) };
    });
  }

  // ============================================================== matching

  private async lockedUntil(tx: Tx, accountId: string): Promise<string | null> {
    return (
      (
        await tx.query(
          `SELECT max(as_of)::text AS d FROM bank_reconciliations WHERE bank_account_id=$1 AND status='finished'`,
          [accountId],
        )
      ).rows[0]?.d ?? null
    );
  }

  private async loadLine(tx: Tx, lineId: string, lock = false) {
    const l = (
      await tx.query(
        `SELECT s.*, s.txn_date::text AS txn_d FROM bank_statement_lines s WHERE s.id=$1 ${lock ? 'FOR UPDATE OF s' : ''}`,
        [lineId],
      )
    ).rows[0];
    if (!l) throw fail('STATEMENT_LINE_NOT_FOUND', 404, 'Statement line not found');
    return l;
  }

  async suggestions(a: Actor, lineId: string) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const l = await this.loadLine(tx, lineId);
      const b = await this.load(tx, l.bank_account_id);
      const left = BigInt(l.amount) - BigInt(l.parts_total);
      if (l.matched_journal_line_id || left === 0n)
        return { line: { id: l.id, matched: true }, suggestions: [] };
      const book = (await tx.query(`SELECT * FROM (${UNMATCHED_LEDGER}) u`, [b.ledger_account_id]))
        .rows;
      const cs = candidates(
        {
          id: l.id,
          date: l.txn_d,
          amount: left,
          description: l.description,
          reference: l.reference,
        },
        book.map((x) => ({ id: x.id, date: x.date, amount: BigInt(x.amount), memo: x.memo })),
      );
      const byId = new Map(book.map((x) => [x.id, x]));
      return {
        line: { id: l.id, matched: false },
        suggestions: cs.slice(0, 5).map((c) => ({
          ...ledgerView(byId.get(c.bookId)),
          score: c.score,
          daysApart: c.daysApart,
          reason: c.reason,
        })),
      };
    });
  }

  async autoMatch(a: Actor, accountId: string, q: { from?: string; to?: string }) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const b = await this.load(tx, accountId, true);
      const locked = await this.lockedUntil(tx, accountId);
      const stmt = (
        await tx.query(
          `SELECT id, txn_date::text AS date, amount, description, reference FROM bank_statement_lines WHERE bank_account_id=$1 AND matched_journal_line_id IS NULL AND parts_total = 0 AND ($2::date IS NULL OR txn_date >= $2) AND ($3::date IS NULL OR txn_date <= $3) AND ($4::date IS NULL OR txn_date > $4) ORDER BY txn_date, id`,
          [accountId, q.from ?? null, q.to ?? null, locked],
        )
      ).rows;
      const book = (await tx.query(`SELECT * FROM (${UNMATCHED_LEDGER}) u`, [b.ledger_account_id]))
        .rows;
      const pairs = autoMatch(
        stmt.map((s) => ({
          id: s.id,
          date: s.date,
          amount: BigInt(s.amount),
          description: s.description,
          reference: s.reference,
        })),
        book
          .filter((x) => !x.partly)
          .map((x) => ({ id: x.id, date: x.date, amount: BigInt(x.amount), memo: x.memo })),
      );
      for (const p of pairs)
        await tx.query(
          `UPDATE bank_statement_lines SET matched_journal_line_id=$2, matched_at=$3, matched_by=$4 WHERE id=$1 AND matched_journal_line_id IS NULL`,
          [p.lineId, p.bookId, this.clock.now().toISOString(), a.userId],
        );
      if (pairs.length)
        await this.audit.record(tx, {
          module: 'accounting',
          action: 'statement_auto_matched',
          category: 'financial',
          entityType: 'bank_account',
          entityId: accountId,
          summary: `${pairs.length} statement lines matched automatically on ${b.name}`,
        });
      return { matched: pairs.length, stillUnmatched: stmt.length - pairs.length };
    });
  }

  async match(a: Actor, lineId: string, journalLineId: string) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const pre = await this.loadLine(tx, lineId);
      const b = await this.load(tx, pre.bank_account_id, true);
      const l = await this.loadLine(tx, lineId, true);
      if (l.matched_journal_line_id)
        throw fail('ALREADY_MATCHED', 409, 'This statement line is already matched');
      const inParts = await tx.query(
        `SELECT 1 FROM bank_match_parts WHERE statement_line_id=$1 OR journal_line_id=$2 LIMIT 1`,
        [lineId, journalLineId],
      );
      if (inParts.rowCount) {
        await this.matchIn(tx, a, b, [lineId], [journalLineId], false);
        return this.lineById(tx, lineId);
      }
      const locked = await this.lockedUntil(tx, b.id);
      if (locked && l.txn_d <= locked)
        throw fail(
          'PERIOD_RECONCILED',
          409,
          `Reconciliation is finished up to ${locked}. Reopen it to change matches before then`,
        );
      const j = (
        await tx.query(
          `SELECT jl.id, jl.account_id, ${SIGNED_AMOUNT} AS amount FROM journal_lines jl JOIN accounts acc ON acc.id = jl.account_id WHERE jl.id=$1`,
          [journalLineId],
        )
      ).rows[0];
      if (!j || j.account_id !== b.ledger_account_id)
        throw fail('NOT_ON_THIS_ACCOUNT', 422, 'That ledger line is not on this bank account');
      if (BigInt(j.amount) !== BigInt(l.amount))
        throw fail(
          'AMOUNT_MISMATCH',
          422,
          'The amounts differ. Only lines of exactly the same amount can be matched',
        );
      if (
        (
          await tx.query(`SELECT 1 FROM bank_statement_lines WHERE matched_journal_line_id=$1`, [
            journalLineId,
          ])
        ).rowCount
      )
        throw fail(
          'LEDGER_LINE_TAKEN',
          409,
          'That ledger line is already matched to another statement line',
        );
      await tx.query(
        `UPDATE bank_statement_lines SET matched_journal_line_id=$2, matched_at=$3, matched_by=$4 WHERE id=$1`,
        [lineId, journalLineId, this.clock.now().toISOString(), a.userId],
      );
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'statement_line_matched',
        category: 'financial',
        entityType: 'bank_statement_line',
        entityId: lineId,
        summary: `Statement line matched on ${b.name}`,
        changes: { amount: { from: null, to: String(l.amount) } },
      });
      return this.lineById(tx, lineId);
    });
  }

  /** One statement line against several entries, or several against one. */
  async matchSeveral(a: Actor, accountId: string, i: z.infer<typeof matchSeveralSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const b = await this.load(tx, accountId, true);
      const statement = [...new Set(i.statementLineIds)];
      await this.matchIn(tx, a, b, statement, [...new Set(i.journalLineIds)], i.partial ?? false);
      const lines = [];
      for (const id of statement) lines.push(await this.lineById(tx, id));
      return { lines };
    });
  }

  private async matchIn(
    tx: Tx,
    a: Actor,
    b: { id: string; name: string; ledger_account_id: string },
    statementIds: string[],
    journalIds: string[],
    partial: boolean,
  ) {
    const locked = await this.lockedUntil(tx, b.id);
    const statement: Array<{ id: string; left: bigint }> = [];
    for (const id of statementIds) {
      const l = await this.loadLine(tx, id, true);
      if (l.bank_account_id !== b.id)
        throw fail('NOT_ON_THIS_ACCOUNT', 422, 'That statement line is on another bank account');
      const left = l.matched_journal_line_id ? 0n : BigInt(l.amount) - BigInt(l.parts_total);
      if (left === 0n) throw fail('ALREADY_MATCHED', 409, 'This statement line is already matched');
      if (locked && l.txn_d <= locked)
        throw fail(
          'PERIOD_RECONCILED',
          409,
          `Reconciliation is finished up to ${locked}. Reopen it to change matches before then`,
        );
      statement.push({ id, left });
    }
    const open = new Map(
      (
        await tx.query(`SELECT * FROM (${UNMATCHED_LEDGER}) u WHERE u.id = ANY($2::uuid[])`, [
          b.ledger_account_id,
          journalIds,
        ])
      ).rows.map((x) => [x.id as string, BigInt(x.amount)]),
    );
    const book = journalIds.map((id) => {
      const left = open.get(id);
      if (left === undefined)
        throw fail(
          'LEDGER_LINE_TAKEN',
          409,
          'That ledger line is already matched, or is not on this bank account',
        );
      return { id, left };
    });
    const total = (xs: Array<{ left: bigint }>) => xs.reduce((t, x) => t + x.left, 0n);
    const [s, l] = [total(statement), total(book)];
    const size = (v: bigint) => (v < 0n ? -v : v);
    if (s !== l && !partial)
      throw fail(
        'AMOUNT_MISMATCH',
        422,
        `The two sides differ by ${formatNaira(size(s - l))}. Choose other lines, or match in part and leave the rest open`,
      );
    if (s !== l && (s > 0n !== l > 0n || s === 0n || l === 0n))
      throw fail('AMOUNT_MISMATCH', 422, 'One side is money in and the other is money out');
    // the smaller side is used up; of the larger, only its one line can stay partly open
    const small = size(s) <= size(l) ? statement : book;
    const large = small === statement ? book : statement;
    if (s !== l && large.length > 1)
      throw fail(
        'AMOUNT_MISMATCH',
        422,
        'The lines you chose on one side come to more than the line on the other. Leave one out',
      );
    const many = statement.length > 1 ? statement : book.length > 1 ? book : small;
    const group = randomUUID();
    for (const m of many) {
      const other = many === statement ? book[0]! : statement[0]!;
      const [sId, jId] = many === statement ? [m.id, other.id] : [other.id, m.id];
      await tx.query(
        `INSERT INTO bank_match_parts (id, tenant_id, group_id, statement_line_id, journal_line_id, amount, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [randomUUID(), a.tenantId, group, sId, jId, m.left.toString(), a.userId],
      );
    }
    await this.countParts(tx, statementIds);
    await this.audit.record(tx, {
      module: 'accounting',
      action: 'statement_lines_matched',
      category: 'financial',
      entityType: 'bank_statement_line',
      entityId: statementIds[0]!,
      summary: `${statementIds.length} statement and ${journalIds.length} ledger lines matched together on ${b.name}${s === l ? '' : ', in part'}`,
      changes: { amount: { from: null, to: total(small).toString() } },
    });
  }

  private countParts(tx: Tx, statementIds: string[]) {
    return tx.query(
      `UPDATE bank_statement_lines s SET parts_total = COALESCE((SELECT SUM(mp.amount) FROM bank_match_parts mp WHERE mp.statement_line_id = s.id), 0)
        WHERE s.id = ANY($1::uuid[])`,
      [statementIds],
    );
  }

  linePeople(a: Actor) {
    return this.db.forTenant(a.tenantId, async (tx) => ({
      people: (await membersWithPermission(tx, 'accounting:bank_reconciliation:create')).map(
        (m) => ({ id: m.userId, name: m.name }),
      ),
    }));
  }

  /** Puts a person on a line nobody can explain yet, or takes them off it. */
  async assign(a: Actor, lineId: string, i: z.infer<typeof assignLineSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const l = await this.loadLine(tx, lineId, true);
      if (l.matched_journal_line_id)
        throw fail('ALREADY_MATCHED', 409, 'This statement line is already matched');
      const who = i.userId
        ? (await membersWithPermission(tx, 'accounting:bank_reconciliation:create')).find(
            (m) => m.userId === i.userId,
          )
        : null;
      if (i.userId && !who)
        throw fail('PERSON_NOT_FOUND', 422, 'Choose someone who can match bank lines');
      await tx.query(
        `UPDATE bank_statement_lines SET assigned_to=$2, assigned_note=$3, assigned_at=$4 WHERE id=$1`,
        [
          lineId,
          who?.userId ?? null,
          who ? i.note || null : null,
          who ? this.clock.now().toISOString() : null,
        ],
      );
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'statement_line_assigned',
        category: 'financial',
        entityType: 'bank_statement_line',
        entityId: lineId,
        summary: who
          ? `Statement line "${l.description}" given to ${who.name}`
          : `Statement line "${l.description}" is with nobody`,
      });
      return this.lineById(tx, lineId);
    });
  }

  async unmatch(a: Actor, lineId: string) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const pre = await this.loadLine(tx, lineId);
      const b = await this.load(tx, pre.bank_account_id, true);
      const l = await this.loadLine(tx, lineId, true);
      if (!l.matched_journal_line_id && String(l.parts_total) === '0')
        throw fail('NOT_MATCHED', 409, 'This statement line is not matched');
      if (l.booked_entry_id)
        throw fail(
          'BOOKED_FROM_STATEMENT',
          409,
          'This line was booked from the statement. Reverse its journal entry instead',
        );
      const locked = await this.lockedUntil(tx, b.id);
      if (locked && l.txn_d <= locked)
        throw fail(
          'PERIOD_RECONCILED',
          409,
          `Reconciliation is finished up to ${locked}. Reopen it to change matches before then`,
        );
      if (l.matched_journal_line_id)
        await tx.query(
          `UPDATE bank_statement_lines SET matched_journal_line_id=NULL, matched_at=NULL, matched_by=NULL WHERE id=$1`,
          [lineId],
        );
      else {
        // what was matched together comes apart together
        const others = (
          await tx.query(
            `SELECT DISTINCT s.id, s.txn_date::text AS d FROM bank_match_parts mp JOIN bank_statement_lines s ON s.id = mp.statement_line_id
              WHERE mp.group_id IN (SELECT group_id FROM bank_match_parts WHERE statement_line_id=$1)`,
            [lineId],
          )
        ).rows;
        if (locked && others.some((o) => o.d <= locked))
          throw fail(
            'PERIOD_RECONCILED',
            409,
            `A line matched together with this one is in a reconciliation finished up to ${locked}. Reopen it first`,
          );
        await tx.query(
          `DELETE FROM bank_match_parts WHERE group_id IN (SELECT group_id FROM bank_match_parts WHERE statement_line_id=$1)`,
          [lineId],
        );
        await this.countParts(
          tx,
          others.map((o) => o.id as string),
        );
      }
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'statement_line_unmatched',
        category: 'financial',
        entityType: 'bank_statement_line',
        entityId: lineId,
        summary: `Statement line unmatched on ${b.name}`,
      });
      return this.lineById(tx, lineId);
    });
  }

  async book(a: Actor, lineId: string, i: z.infer<typeof bookLineSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const pre = await this.loadLine(tx, lineId);
      const b = await this.load(tx, pre.bank_account_id, true);
      const l = await this.loadLine(tx, lineId, true);
      if (l.matched_journal_line_id)
        throw fail('ALREADY_MATCHED', 409, 'This statement line is already matched');
      if (String(l.parts_total) !== '0')
        throw fail(
          'PARTLY_MATCHED',
          409,
          'Part of this line is matched already. Record the rest where it belongs, then match it, or undo the match first',
        );
      const locked = await this.lockedUntil(tx, b.id);
      if (locked && l.txn_d <= locked)
        throw fail('PERIOD_RECONCILED', 409, `Reconciliation is finished up to ${locked}`);
      const x = (
        await tx.query(`SELECT id, code, type, is_active FROM accounts WHERE id=$1`, [i.accountId])
      ).rows[0];
      if (!x) throw fail('ACCOUNT_NOT_FOUND', 422, 'Account not found');
      if (!x.is_active) throw fail('ACCOUNT_INACTIVE', 422, `Account ${x.code} is inactive`);
      if (x.id === b.ledger_account_id)
        throw fail(
          'SAME_ACCOUNT',
          422,
          'Choose the account the money belongs to, not the bank account itself',
        );
      const control = (await tx.query(`SELECT 1 FROM accounts WHERE id=$1 AND is_control`, [x.id]))
        .rowCount;
      if (control)
        throw fail(
          'CONTROL_ACCOUNT',
          422,
          'This account is kept by its own records (customers, suppliers, stock). Record a receipt, a payment or a stock entry instead',
        );
      const amount = BigInt(l.amount);
      const { naira: abs, fx } = await this.inBooks(
        tx,
        b.currency,
        amount < 0n ? -amount : amount,
        l.txn_d,
        i.rate,
      );
      // one source is posted only once, so a line recorded again after a reversal is a new event
      const before = await tx.query(
        `SELECT 1 FROM journal_entries WHERE source_type='bank_statement_line' AND source_id=$1 LIMIT 1`,
        [lineId],
      );
      const entry = await this.posting.post(tx, a.tenantId, {
        entryDate: l.txn_d,
        sourceType: 'bank_statement_line',
        sourceId: before.rowCount ? randomUUID() : lineId,
        journalType: amount < 0n ? 'J10' : 'J09',
        currency: 'NGN',
        memo: i.memo ?? `${l.description}${l.reference ? ` (${l.reference})` : ''}`.slice(0, 200),
        postedBy: a.userId,
        lines:
          amount < 0n
            ? [
                { accountCode: x.code, debit: abs },
                { accountCode: b.ledger_code, credit: abs, fx },
              ]
            : [
                { accountCode: b.ledger_code, debit: abs, fx },
                { accountCode: x.code, credit: abs },
              ],
      });
      const bankLine = (
        await tx.query(`SELECT id FROM journal_lines WHERE entry_id=$1 AND account_id=$2`, [
          entry.id,
          b.ledger_account_id,
        ])
      ).rows[0];
      await tx.query(
        `UPDATE bank_statement_lines SET matched_journal_line_id=$2, matched_at=$3, matched_by=$4, booked_entry_id=$5 WHERE id=$1`,
        [lineId, bankLine.id, this.clock.now().toISOString(), a.userId, entry.id],
      );
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'statement_line_booked',
        category: 'financial',
        entityType: 'bank_statement_line',
        entityId: lineId,
        summary: `Statement line booked to ${x.code} and matched`,
        changes: {
          amount: { from: null, to: String(l.amount) },
          account: { from: null, to: x.code },
        },
      });
      return this.lineById(tx, lineId);
    });
  }

  private async lineById(tx: Tx, id: string) {
    const r = await tx.query(
      `SELECT s.*, s.txn_date::text AS txn_d, je.entry_no, COALESCE(jl.memo, je.memo) AS matched_memo,
                (SELECT u.name FROM users u WHERE u.id = s.assigned_to) AS assignee, ${PARTS} FROM bank_statement_lines s LEFT JOIN journal_lines jl ON jl.id = s.matched_journal_line_id LEFT JOIN journal_entries je ON je.id = jl.entry_id WHERE s.id=$1`,
      [id],
    );
    return lineView(r.rows[0], lagosDate(this.clock.now()));
  }

  // ========================================================= reconciliation

  private async position(tx: Tx, b: any, asOf: string, statementBalance: bigint) {
    const ledgerBalance = BigInt(
      (
        await tx.query(
          `SELECT COALESCE(SUM(${SIGNED_AMOUNT}),0) AS v FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id JOIN accounts acc ON acc.id = jl.account_id WHERE jl.account_id=$1 AND je.entry_date <= $2::date`,
          [b.ledger_account_id, asOf],
        )
      ).rows[0].v,
    );
    const outstanding = (
      await tx.query(
        `SELECT * FROM (${UNMATCHED_LEDGER}) u WHERE u.date::date <= $2::date ORDER BY u.date, u.entry_no`,
        [b.ledger_account_id, asOf],
      )
    ).rows;
    const unbooked = (
      await tx.query(
        `SELECT s.*, s.txn_date::text AS txn_d, NULL::bigint AS entry_no, NULL::text AS matched_memo, ${PARTS} FROM bank_statement_lines s WHERE s.bank_account_id=$1 AND NOT ${STATEMENT_MATCHED} AND s.txn_date <= $2::date ORDER BY s.txn_date, s.id`,
        [b.id, asOf],
      )
    ).rows;
    const ledgerUnmatched = outstanding.reduce((s, x) => s + BigInt(x.amount), 0n);
    const statementUnmatched = unbooked.reduce(
      (s, x) => s + BigInt(x.amount) - BigInt(x.parts_total),
      0n,
    );
    const matched = (
      await tx.query(
        `SELECT COUNT(*)::int AS n FROM bank_statement_lines s WHERE bank_account_id=$1 AND ${STATEMENT_MATCHED} AND txn_date <= $2::date`,
        [b.id, asOf],
      )
    ).rows[0].n;
    const difference = reconciliationDifference({
      statementBalance,
      ledgerBalance,
      ledgerUnmatched,
      statementUnmatched,
    });
    return {
      statementBalance: statementBalance.toString(),
      ledgerBalance: ledgerBalance.toString(),
      matchedLines: matched,
      outstandingLedger: { total: ledgerUnmatched.toString(), lines: outstanding.map(ledgerView) },
      unbookedStatement: {
        total: statementUnmatched.toString(),
        lines: unbooked.map((x) => lineView(x, lagosDate(this.clock.now()))),
      },
      adjustedBankBalance: (statementBalance + ledgerUnmatched).toString(),
      adjustedBookBalance: (ledgerBalance + statementUnmatched).toString(),
      difference: difference.toString(),
      balanced: difference === 0n,
    };
  }

  private async reconView(tx: Tx, id: string) {
    const r = (
      await tx.query(
        `SELECT r.*, r.as_of::text AS as_of_d FROM bank_reconciliations r WHERE r.id=$1`,
        [id],
      )
    ).rows[0];
    if (!r) throw fail('RECONCILIATION_NOT_FOUND', 404, 'Reconciliation not found');
    const b = await this.load(tx, r.bank_account_id);
    return {
      id: r.id,
      bankAccount: { id: b.id, name: b.name, currency: b.currency },
      asOf: r.as_of_d,
      status: r.status,
      note: r.note,
      submittedAt: r.submitted_at ?? null,
      submittedBy: r.submitted_by ?? null,
      finishedAt: r.finished_at,
      finishedBy: r.finished_by ?? null,
      reopenedCount: r.reopened_count,
      ...(await this.position(tx, b, r.as_of_d, BigInt(r.statement_balance))),
    };
  }

  async createReconciliation(a: Actor, accountId: string, i: z.infer<typeof reconciliationSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const b = await this.load(tx, accountId, true);
      const locked = await this.lockedUntil(tx, accountId);
      if (locked && i.asOf <= locked)
        throw fail(
          'ALREADY_RECONCILED',
          409,
          `Reconciliation is already finished up to ${locked}. Choose a later date`,
        );
      if (i.asOf > this.today())
        throw fail('FUTURE_DATE', 422, 'A reconciliation cannot be dated in the future');
      if (
        (
          await tx.query(
            `SELECT 1 FROM bank_reconciliations WHERE bank_account_id=$1 AND status IN ('draft','submitted')`,
            [accountId],
          )
        ).rowCount
      )
        throw fail(
          'DRAFT_EXISTS',
          409,
          'There is already a reconciliation in progress for this account. Finish or change it',
        );
      const id = randomUUID();
      await tx.query(
        `INSERT INTO bank_reconciliations (id, tenant_id, bank_account_id, as_of, statement_balance, note, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [id, a.tenantId, accountId, i.asOf, i.statementBalance, i.note ?? null, a.userId],
      );
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'reconciliation_started',
        category: 'financial',
        entityType: 'bank_reconciliation',
        entityId: id,
        summary: `Reconciliation of ${b.name} to ${i.asOf} started`,
        changes: { statementBalance: { from: null, to: i.statementBalance } },
      });
      return this.reconView(tx, id);
    });
  }

  async updateReconciliation(a: Actor, id: string, i: z.infer<typeof updateReconciliationSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const r = (
        await tx.query(
          `SELECT *, as_of::text AS as_of_d FROM bank_reconciliations WHERE id=$1 FOR UPDATE`,
          [id],
        )
      ).rows[0];
      if (!r) throw fail('RECONCILIATION_NOT_FOUND', 404, 'Reconciliation not found');
      if (r.status !== 'draft')
        throw fail(
          'NOT_A_DRAFT',
          409,
          'A finished reconciliation cannot be changed. Reopen it first',
        );
      const asOf = i.asOf ?? r.as_of_d;
      const locked = await this.lockedUntil(tx, r.bank_account_id);
      if (locked && asOf <= locked)
        throw fail('ALREADY_RECONCILED', 409, `Reconciliation is already finished up to ${locked}`);
      if (asOf > this.today())
        throw fail('FUTURE_DATE', 422, 'A reconciliation cannot be dated in the future');
      await tx.query(
        `UPDATE bank_reconciliations SET as_of=$2, statement_balance=$3, note=$4, updated_at=$5 WHERE id=$1`,
        [
          id,
          asOf,
          i.statementBalance ?? r.statement_balance,
          i.note === undefined ? r.note : i.note,
          this.clock.now().toISOString(),
        ],
      );
      return this.reconView(tx, id);
    });
  }

  getReconciliation(a: Actor, id: string) {
    return this.db.forTenant(a.tenantId, (tx) => this.reconView(tx, id));
  }

  async listReconciliations(a: Actor, accountId: string) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      await this.load(tx, accountId);
      const r = await tx.query(
        `SELECT id, as_of::text AS as_of, statement_balance, status, submitted_at, finished_at, reopened_count FROM bank_reconciliations WHERE bank_account_id=$1 ORDER BY as_of DESC, created_at DESC`,
        [accountId],
      );
      return {
        reconciliations: r.rows.map((x) => ({
          id: x.id,
          asOf: x.as_of,
          statementBalance: String(x.statement_balance),
          status: x.status,
          submittedAt: x.submitted_at ?? null,
          finishedAt: x.finished_at,
          reopenedCount: x.reopened_count,
        })),
      };
    });
  }

  async submitReconciliation(a: Actor, id: string) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const r = (
        await tx.query(
          `SELECT *, as_of::text AS as_of_d FROM bank_reconciliations WHERE id=$1 FOR UPDATE`,
          [id],
        )
      ).rows[0];
      if (!r) throw fail('RECONCILIATION_NOT_FOUND', 404, 'Reconciliation not found');
      if (r.status !== 'draft')
        throw fail('NOT_A_DRAFT', 409, 'Only a draft reconciliation can be submitted for review');
      const b = await this.load(tx, r.bank_account_id, true);
      const pos = await this.position(tx, b, r.as_of_d, BigInt(r.statement_balance));
      if (pos.unbookedStatement.lines.length)
        throw fail(
          'UNBOOKED_BANK_ITEMS',
          409,
          `${pos.unbookedStatement.lines.length} line(s) on the statement are not in the books yet (bank charges, interest, direct credits). Book or match them first`,
        );
      if (!pos.balanced)
        throw fail(
          'NOT_BALANCED',
          409,
          `The books and the statement still differ by ${formatNaira(pos.difference)}. Match or book the remaining lines first`,
        );
      await tx.query(
        `UPDATE bank_reconciliations SET status='submitted', submitted_at=$2, submitted_by=$3, updated_at=$2 WHERE id=$1`,
        [id, this.clock.now().toISOString(), a.userId],
      );
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'reconciliation_submitted',
        category: 'financial',
        entityType: 'bank_reconciliation',
        entityId: id,
        summary: `Reconciliation of ${b.name} to ${r.as_of_d} submitted for approval`,
        changes: { statementBalance: { from: null, to: String(r.statement_balance) } },
      });
      return this.reconView(tx, id);
    });
  }

  async finish(a: Actor, id: string) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const r = (
        await tx.query(
          `SELECT *, as_of::text AS as_of_d FROM bank_reconciliations WHERE id=$1 FOR UPDATE`,
          [id],
        )
      ).rows[0];
      if (!r) throw fail('RECONCILIATION_NOT_FOUND', 404, 'Reconciliation not found');
      if (r.status !== 'draft' && r.status !== 'submitted')
        throw fail('NOT_A_DRAFT', 409, 'This reconciliation is already finished');
      const preparer = (r.submitted_by as string | null) ?? (r.created_by as string | null);
      if (preparer && preparer === a.userId) {
        const approvers = await membersWithPermission(tx, 'accounting:bank_reconciliation:approve');
        if (approvers.some((m) => m.userId !== a.userId)) {
          throw fail(
            'SAME_PERSON',
            403,
            'Someone else must review and approve a reconciliation you prepared',
          );
        }
      }
      const b = await this.load(tx, r.bank_account_id, true);
      const pos = await this.position(tx, b, r.as_of_d, BigInt(r.statement_balance));
      if (pos.unbookedStatement.lines.length)
        throw fail(
          'UNBOOKED_BANK_ITEMS',
          409,
          `${pos.unbookedStatement.lines.length} line(s) on the statement are not in the books yet (bank charges, interest, direct credits). Book or match them first`,
        );
      if (!pos.balanced)
        throw fail(
          'NOT_BALANCED',
          409,
          `The books and the statement still differ by ${formatNaira(pos.difference)}. Match or book the remaining lines first`,
        );
      await tx.query(
        `UPDATE bank_reconciliations SET status='finished', finished_at=$2, finished_by=$3, updated_at=$2 WHERE id=$1`,
        [id, this.clock.now().toISOString(), a.userId],
      );
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'reconciliation_finished',
        category: 'financial',
        entityType: 'bank_reconciliation',
        entityId: id,
        summary: `Reconciliation of ${b.name} to ${r.as_of_d} finished`,
        changes: { statementBalance: { from: null, to: String(r.statement_balance) } },
      });
      return this.reconView(tx, id);
    });
  }

  async reopen(a: Actor, id: string, reason?: string) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const r = (
        await tx.query(
          `SELECT *, as_of::text AS as_of_d FROM bank_reconciliations WHERE id=$1 FOR UPDATE`,
          [id],
        )
      ).rows[0];
      if (!r) throw fail('RECONCILIATION_NOT_FOUND', 404, 'Reconciliation not found');
      if (r.status !== 'finished')
        throw fail('NOT_FINISHED', 409, 'This reconciliation is not finished');
      await this.load(tx, r.bank_account_id, true);
      const latest = (
        await tx.query(
          `SELECT id FROM bank_reconciliations WHERE bank_account_id=$1 AND status='finished' ORDER BY as_of DESC LIMIT 1`,
          [r.bank_account_id],
        )
      ).rows[0];
      if (latest.id !== id)
        throw fail(
          'NOT_THE_LATEST',
          409,
          'Only the most recent finished reconciliation can be reopened',
        );
      if (
        (
          await tx.query(
            `SELECT 1 FROM bank_reconciliations WHERE bank_account_id=$1 AND status IN ('draft','submitted')`,
            [r.bank_account_id],
          )
        ).rowCount
      )
        throw fail('DRAFT_EXISTS', 409, 'Another reconciliation is in progress for this account');
      await tx.query(
        `UPDATE bank_reconciliations SET status='draft', submitted_at=NULL, submitted_by=NULL, finished_at=NULL, finished_by=NULL, reopened_count=reopened_count+1, updated_at=$2 WHERE id=$1`,
        [id, this.clock.now().toISOString()],
      );
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'reconciliation_reopened',
        category: 'financial',
        entityType: 'bank_reconciliation',
        entityId: id,
        summary: `Reconciliation to ${r.as_of_d} reopened${reason ? `: ${reason}` : ''}`,
      });
      return this.reconView(tx, id);
    });
  }

  // ================================================================ transfers

  private async cashOrBank(tx: Tx, id: string) {
    const x = (
      await tx.query(
        `SELECT id, code, name, type, subtype, is_active, COALESCE(currency, 'NGN') AS currency FROM accounts WHERE id=$1`,
        [id],
      )
    ).rows[0];
    if (!x) throw fail('ACCOUNT_NOT_FOUND', 422, 'Account not found');
    if (x.type !== 'asset' || (x.subtype !== 'cash' && x.subtype !== 'bank'))
      throw fail('NOT_CASH_OR_BANK', 422, `Account ${x.code} is not a cash or bank account`);
    if (!x.is_active) throw fail('ACCOUNT_INACTIVE', 422, `Account ${x.code} is inactive`);
    return x;
  }

  /** An amount in an account's own currency, as the books take it. Naira passes through. */
  private async inBooks(
    tx: Tx,
    currency: string,
    amount: bigint,
    date: string,
    rate?: string,
  ): Promise<{ naira: bigint; fx?: { currency: string; amount: bigint; rate: string } }> {
    if (!isForeign(currency)) return { naira: amount };
    return converted(currency, amount, await rateOn(tx, currency, date, rate));
  }

  /** Both sides of a transfer. Between currencies the rate is the one the bank really gave. */
  private async transferSides(
    tx: Tx,
    i: z.infer<typeof transferSchema>,
    sent: bigint,
    from: string,
    to: string,
  ) {
    const arrived = i.toAmount === undefined ? undefined : BigInt(i.toAmount);
    if (from === to) {
      if (arrived !== undefined && arrived !== sent)
        throw fail(
          'AMOUNT_MISMATCH',
          422,
          'Both accounts are in one currency, so what leaves must arrive. Record a bank charge separately',
        );
      const { naira, fx } = await this.inBooks(tx, from, sent, i.date, i.rate);
      return { naira, from: fx, to: fx };
    }
    if (arrived === undefined || arrived <= 0n)
      throw fail('AMOUNT_REQUIRED', 422, `Enter the ${to} amount that arrived`);
    const naira = !isForeign(from)
      ? sent
      : !isForeign(to)
        ? arrived
        : (await this.inBooks(tx, from, sent, i.date, i.rate)).naira;
    const side = (currency: string, amount: bigint) =>
      isForeign(currency) ? { currency, amount, rate: impliedRate(naira, amount) } : undefined;
    return { naira, from: side(from, sent), to: side(to, arrived) };
  }

  async transfer(a: Actor, i: z.infer<typeof transferSchema>, idempotencyKey?: string) {
    return retryOnKeyRace(idempotencyKey, () =>
      this.db.forTenant(a.tenantId, async (tx) => {
        if (idempotencyKey) {
          const again = (
            await tx.query(`SELECT id FROM transfers WHERE idempotency_key=$1`, [idempotencyKey])
          ).rows[0];
          if (again) return this.transferView(tx, again.id);
        }
        const amount = BigInt(i.amount);
        if (amount <= 0n) throw fail('INVALID_AMOUNT', 422, 'The amount must be above zero');
        if (i.fromAccountId === i.toAccountId)
          throw fail('SAME_ACCOUNT', 422, 'Choose two different accounts');
        const [from, to] = [
          await this.cashOrBank(tx, i.fromAccountId),
          await this.cashOrBank(tx, i.toAccountId),
        ];
        const sides = await this.transferSides(tx, i, amount, from.currency, to.currency);
        const id = randomUUID();
        const number = await nextNumber(tx, a.tenantId, 'transfer', 'TRF-');
        const entry = await this.posting.post(tx, a.tenantId, {
          entryDate: i.date,
          sourceType: 'transfer',
          sourceId: id,
          currency: 'NGN',
          memo: `Transfer ${number}: ${from.name} to ${to.name}${i.reference ? ` (${i.reference})` : ''}`,
          postedBy: a.userId,
          lines: [
            { accountCode: to.code, debit: sides.naira, fx: sides.to },
            { accountCode: from.code, credit: sides.naira, fx: sides.from },
          ],
        });
        await tx.query(
          `INSERT INTO transfers (id, tenant_id, number, transfer_date, from_account_id, to_account_id, amount, reference, entry_id, idempotency_key, created_by, from_fx_amount, to_fx_amount) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
          [
            id,
            a.tenantId,
            number,
            i.date,
            from.id,
            to.id,
            sides.naira.toString(),
            i.reference ?? null,
            entry.id,
            idempotencyKey ?? null,
            a.userId,
            sides.from?.amount.toString() ?? null,
            sides.to?.amount.toString() ?? null,
          ],
        );
        await this.audit.record(tx, {
          module: 'accounting',
          action: 'transfer_recorded',
          category: 'financial',
          entityType: 'transfer',
          entityId: id,
          summary: `Transfer ${number}: ${from.name} to ${to.name}`,
          changes: { amount: { from: null, to: sides.naira.toString() } },
        });
        return this.transferView(tx, id);
      }),
    );
  }

  private async transferView(tx: Tx, id: string) {
    const t = (
      await tx.query(
        `SELECT t.*, t.transfer_date::text AS d, f.name AS from_name, f.code AS from_code, f.currency AS from_currency, o.name AS to_name, o.code AS to_code, o.currency AS to_currency FROM transfers t JOIN accounts f ON f.id = t.from_account_id AND f.tenant_id = t.tenant_id JOIN accounts o ON o.id = t.to_account_id AND o.tenant_id = t.tenant_id WHERE t.id=$1`,
        [id],
      )
    ).rows[0];
    if (!t) throw fail('TRANSFER_NOT_FOUND', 404, 'Transfer not found');
    return {
      id: t.id,
      number: t.number,
      date: t.d,
      from: {
        id: t.from_account_id,
        code: t.from_code,
        name: t.from_name,
        currency: t.from_currency ?? 'NGN',
        amount: String(t.from_fx_amount ?? t.amount),
      },
      to: {
        id: t.to_account_id,
        code: t.to_code,
        name: t.to_name,
        currency: t.to_currency ?? 'NGN',
        amount: String(t.to_fx_amount ?? t.amount),
      },
      amount: String(t.amount),
      reference: t.reference,
      entryId: t.entry_id,
    };
  }

  async listTransfers(a: Actor, q: { limit?: number; offset?: number }) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const r = await tx.query(
        `SELECT id FROM transfers ORDER BY transfer_date DESC, created_at DESC LIMIT $1 OFFSET $2`,
        [Math.min(q.limit ?? 50, 200), q.offset ?? 0],
      );
      return { transfers: await Promise.all(r.rows.map((x) => this.transferView(tx, x.id))) };
    });
  }

  // =========================================================== cash and bank

  async cashAndBank(a: Actor) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      await this.ensureDefault(tx, a.tenantId);
      const r = await tx.query(
        `SELECT x.id, x.code, x.name, x.subtype, x.is_active, b.id AS bank_account_id, x.currency, COALESCE((SELECT SUM(debit - credit) FROM journal_lines WHERE account_id = x.id),0) AS balance,
                COALESCE((SELECT SUM(${SIGNED_AMOUNT}) FROM journal_lines jl JOIN accounts acc ON acc.id = jl.account_id WHERE jl.account_id = x.id),0) AS own
           FROM accounts x LEFT JOIN bank_accounts b ON b.ledger_account_id = x.id AND b.tenant_id = x.tenant_id WHERE x.type='asset' AND x.subtype IN ('cash','bank') ORDER BY x.code`,
      );
      const rows = r.rows.map((x) => ({
        accountId: x.id,
        code: x.code,
        name: x.name,
        kind: x.subtype,
        active: x.is_active,
        bankAccountId: x.bank_account_id,
        balance: String(x.balance),
        currency: (x.currency as string | null) ?? 'NGN',
        ownBalance: String(x.own),
      }));
      return { accounts: rows, total: rows.reduce((s, x) => s + BigInt(x.balance), 0n).toString() };
    });
  }

  async cashBook(a: Actor, accountId: string, from?: string, to?: string) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const x = await this.cashOrBank(tx, accountId).catch(() => {
        throw fail('NOT_CASH_OR_BANK', 404, 'Cash or bank account not found');
      });
      const opening = from
        ? BigInt(
            (
              await tx.query(
                `SELECT COALESCE(SUM(${SIGNED_AMOUNT}),0) AS v FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id JOIN accounts acc ON acc.id = jl.account_id WHERE jl.account_id=$1 AND je.entry_date < $2::date`,
                [accountId, from],
              )
            ).rows[0].v,
          )
        : 0n;
      const r = await tx.query(
        `SELECT je.entry_date::text AS date, je.entry_no, je.source_type, COALESCE(jl.memo, je.memo) AS memo, je.reversal_of_id IS NOT NULL AS reversal, ${SIGNED_AMOUNT} AS amount
           FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id JOIN accounts acc ON acc.id = jl.account_id
          WHERE jl.account_id=$1 AND jl.fx_amount IS DISTINCT FROM 0 AND ($2::date IS NULL OR je.entry_date >= $2::date) AND ($3::date IS NULL OR je.entry_date <= $3::date)
          ORDER BY je.entry_date, je.entry_no, jl.line_no`,
        [accountId, from ?? null, to ?? null],
      );
      let bal = opening;
      let received = 0n;
      let paid = 0n;
      const rows = r.rows.map((l) => {
        const amount = BigInt(l.amount);
        const [into, out] = amount > 0n ? [amount, 0n] : [0n, -amount];
        bal += amount;
        received += into;
        paid += out;
        return {
          date: l.date,
          entryNo: Number(l.entry_no),
          type: l.source_type,
          memo: l.memo,
          reversal: l.reversal,
          received: into.toString(),
          paid: out.toString(),
          balance: bal.toString(),
        };
      });
      return {
        account: { id: x.id, code: x.code, name: x.name, currency: x.currency },
        from: from ?? null,
        to: to ?? null,
        openingBalance: opening.toString(),
        totalReceived: received.toString(),
        totalPaid: paid.toString(),
        closingBalance: bal.toString(),
        rows,
      };
    });
  }
}
