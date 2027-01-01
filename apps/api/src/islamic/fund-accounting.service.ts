import { randomBytes, randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type {
  bringIntoBooksSchema,
  decideFundMovementSchema,
  fundSettingsSchema,
  qardAllowanceSchema,
  receiveQardSchema,
  recordCharitySchema,
  requestFundMovementSchema,
  rescheduleQardSchema,
  setUpFundAccountsSchema,
  settleQardReceivedSchema,
  waiveQardSchema,
} from '@barakah/contracts';
import type { z } from 'zod';
import { ensureMapped, fail } from '../accounting/shared.js';
import { AuditService } from '../audit/audit.service.js';
import type { PostingRequest } from '../core/ledger/domain/posting.js';
import { PostingEngine } from '../core/ledger/posting.engine.js';
import { DbService, type Tx } from '../db/db.service.js';
import {
  changeFund,
  type Fund,
  FUND_JOURNAL,
  fundKey,
  fundMoney,
  fundPosition,
  fundResultKey,
  lockFund,
  ownMoney,
  waqfIncomeLeft,
} from './fund-accounts.js';
import { spendableFor } from './foundation-logic.js';
import { loadFundAvailability } from './fund-availability.js';
import { generateQardHasanScheduleByRate } from './islamic-logic.js';
import { IslamicService } from './islamic.service.js';
import { qardCost, qardLent, setQardAllowance } from './qard-accounts.js';

const refNo = (prefix: string) =>
  `${prefix}-${new Date().getUTCFullYear()}-${randomBytes(3).toString('hex').toUpperCase()}`;
const naira = (v: bigint) =>
  `₦${(v / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',')}.${(v % 100n).toString().padStart(2, '0')}`;

/** Fund accounting for Zakah, Waqf, Qard Hasan and Sadaqah: management framework, sections 11 and 12. */
@Injectable()
export class FundAccountingService {
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(PostingEngine) private readonly posting: PostingEngine,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(IslamicService) private readonly islamic: IslamicService,
  ) {}

  private async post(
    tx: Tx,
    tenantId: string,
    userId: string,
    req: Omit<PostingRequest, 'currency' | 'postedBy'>,
  ): Promise<string> {
    return (await this.posting.post(tx, tenantId, { ...req, currency: 'NGN', postedBy: userId }))
      .id;
  }
  private log(tx: Tx, action: string, entityType: string, entityId: string, summary: string) {
    return this.audit.record(tx, {
      module: 'islamic',
      action,
      category: 'financial',
      entityType,
      entityId,
      summary,
    });
  }

  // ------------------------------------------------------------- how funds are treated

  async saveSettings(tenantId: string, input: z.infer<typeof fundSettingsSchema>) {
    return this.db.forTenant(tenantId, async (tx) => {
      await tx.query(
        `INSERT INTO tenant_settings (tenant_id, fund_treatment) VALUES ($1,$2)
         ON CONFLICT (tenant_id) DO UPDATE SET fund_treatment = EXCLUDED.fund_treatment`,
        [tenantId, input.defaultTreatment],
      );
      await this.log(
        tx,
        'fund.default_treatment',
        'tenant_settings',
        tenantId,
        `New funds are ${input.defaultTreatment === 'own' ? 'the organisation’s own' : 'held for others'} unless said otherwise`,
      );
      return { defaultTreatment: input.defaultTreatment };
    });
  }

  /** What the ledger holds under a fund's name in one account, credit positive. */
  private async ledgerFund(tx: Tx, fundId: string, key: string): Promise<bigint> {
    const r = await tx.query(
      `SELECT COALESCE(SUM(jl.credit - jl.debit), 0)::text AS v FROM journal_lines jl
         JOIN account_mappings m ON m.account_id = jl.account_id AND m.key = $2 WHERE jl.fund_id = $1`,
      [fundId, key],
    );
    return BigInt(r.rows[0].v);
  }

  /**
   * Gives an older fund accounts of its own. What the shared account holds for it moves across, and so does what was
   * never posted: an opening balance, and the value given to donated goods.
   */
  async setUp(
    tenantId: string,
    userId: string,
    fundId: string,
    input: z.infer<typeof setUpFundAccountsSchema>,
  ) {
    return this.db.forTenant(tenantId, async (tx) => {
      const old = await lockFund(tx, tenantId, fundId);
      if (old.posting === 'dedicated')
        throw fail('ALREADY_SET_UP', 409, `${old.name} already has its own accounts.`);
      if (input.bankAccountId) await ownMoney(tx, 'bank_transfer', input.bankAccountId);
      const has = await fundPosition(tx, fundId);
      const inBooks = await this.ledgerFund(tx, fundId, 'FUND_RESTRICTED_NET');
      // costs already charged to the fund this year stay where they are until the year is closed
      const result = BigInt(
        (
          await tx.query(
            `SELECT COALESCE(SUM(jl.credit - jl.debit), 0)::text AS v FROM journal_lines jl
               JOIN accounts a ON a.id = jl.account_id WHERE jl.fund_id = $1 AND a.type IN ('income', 'expense')`,
            [fundId],
          )
        ).rows[0].v,
      );
      const holds = has.balance - result;
      const neverPosted = holds - has.inKind - inBooks;
      await tx.query(
        `UPDATE islamic_funds SET posting = 'dedicated', treatment = $2, bank_account_id = $3,
                administrator = COALESCE($4, administrator), owner_name = COALESCE($5, owner_name), updated_at = now() WHERE id = $1`,
        [
          fundId,
          input.treatment,
          input.bankAccountId ?? null,
          input.administrator || null,
          input.ownerName || null,
        ],
      );
      const fund = await lockFund(tx, tenantId, fundId);
      const lines: PostingRequest['lines'] = [];
      const put = (line: Omit<PostingRequest['lines'][number], 'debit' | 'credit'>, v: bigint) => {
        if (v > 0n) lines.push({ ...line, debit: v });
        if (v < 0n) lines.push({ ...line, credit: -v });
      };
      if (has.inKind > 0n) await ensureMapped(tx, tenantId, ['IN_KIND_ASSETS']);
      if (fundKey(fund) !== 'FUND_RESTRICTED_NET') {
        put({ accountKey: 'FUND_RESTRICTED_NET', fundId }, inBooks);
        put({ accountKey: fundKey(fund), fundId }, -holds);
      } else put({ accountKey: fundKey(fund), fundId }, inBooks - holds);
      put({ accountKey: 'OWNER_CAPITAL' }, neverPosted);
      put({ accountKey: 'IN_KIND_ASSETS', fundId }, has.inKind);
      const money = fundMoney(fund);
      if (money.accountKey !== 'BANK_DEFAULT') {
        put({ ...money, fundId }, has.cash);
        put({ accountKey: 'BANK_DEFAULT' }, -has.cash);
      }
      const entryId = lines.length
        ? await this.post(tx, tenantId, userId, {
            entryDate: input.date,
            sourceType: 'fund_setup',
            sourceId: fundId,
            journalType: 'J41',
            memo: `${fund.name} given its own accounts`,
            lines,
          })
        : null;
      await tx.query(`UPDATE islamic_funds SET setup_entry_id = $2 WHERE id = $1`, [
        fundId,
        entryId,
      ]);
      await this.log(
        tx,
        'fund.set_up',
        'islamic_fund',
        fundId,
        `${fund.name} set up as ${input.treatment === 'own' ? 'the organisation’s own fund' : 'money held for others'}`,
      );
      return { id: fundId, entryId };
    });
  }

  // ------------------------------------------------------------- transfers and running costs

  async listMovements(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => ({
      movements: (
        await tx.query(
          `SELECT m.id, m.movement_no, m.kind, m.fund_id, f.name AS fund_name, m.to_fund_id, t.name AS to_fund_name, m.amount_kobo::text,
                  m.move_date::text, m.reason, m.authority, m.flagged, m.status, m.requested_by, u.name AS requested_by_name,
                  d.name AS decided_by_name, m.decision_note
             FROM islamic_fund_movements m JOIN islamic_funds f ON f.id = m.fund_id LEFT JOIN islamic_funds t ON t.id = m.to_fund_id
             LEFT JOIN users u ON u.id = m.requested_by LEFT JOIN users d ON d.id = m.decided_by
            ORDER BY m.created_at DESC LIMIT 200`,
        )
      ).rows,
    }));
  }

  /** Whether this is a use the fund was not given for, which needs someone's written authority. */
  private outsidePurpose(from: Fund, to: Fund | null): boolean {
    if (!from.restricted && from.fund_type !== 'zakah' && from.treatment === 'own') return false;
    return !to || to.fund_type !== from.fund_type || to.treatment !== from.treatment;
  }

  private async checkMovement(
    tx: Tx,
    tenantId: string,
    m: { fundId: string; toFundId?: string | null; amount: bigint },
  ) {
    // always in the same order, so two transfers in opposite directions cannot wait for each other
    const locked = new Map<string, Fund>();
    for (const id of [m.fundId, m.toFundId].filter((x): x is string => Boolean(x)).sort())
      locked.set(id, await lockFund(tx, tenantId, id));
    const from = locked.get(m.fundId)!;
    const to = m.toFundId ? locked.get(m.toFundId)! : null;
    for (const f of locked.values())
      if (f.posting !== 'dedicated')
        throw fail('FUND_NOT_SET_UP', 409, `Set up the accounts of ${f.name} first.`);
    if (from.fund_type === 'waqf' && from.treatment === 'own')
      throw fail('WAQF_CAPITAL_PROTECTED', 409, 'Waqf capital cannot be moved or spent.');
    if (from.fund_type === 'zakah' && to && to.fund_type !== 'zakah')
      throw fail(
        'ZAKAH_STAYS_ZAKAH',
        422,
        'Zakah can only be moved to another Zakah fund. Pay it to eligible people from Disbursements.',
      );
    const free = spendableFor(await loadFundAvailability(tx, from.id), null);
    if (m.amount > free)
      throw fail(
        'INSUFFICIENT_FUND_BALANCE',
        409,
        `${from.name} has ${naira(free)} that is free to use.`,
      );
    return { from, to };
  }

  async requestMovement(
    tenantId: string,
    userId: string,
    input: z.infer<typeof requestFundMovementSchema>,
  ) {
    return this.db.forTenant(tenantId, async (tx) => {
      if (input.toFundId === input.fundId)
        throw fail('SAME_FUND', 422, 'Choose two different funds.');
      const { from, to } = await this.checkMovement(tx, tenantId, {
        fundId: input.fundId,
        toFundId: input.toFundId,
        amount: BigInt(input.amountKobo),
      });
      const flagged = this.outsidePurpose(from, to);
      if (flagged && !input.authority)
        throw fail(
          'AUTHORITY_REQUIRED',
          422,
          `${from.name} is restricted. Say what allows it to be used this way, such as a ruling or the donor’s permission.`,
        );
      const id = randomUUID();
      const no = refNo('FMV');
      await tx.query(
        `INSERT INTO islamic_fund_movements (id, tenant_id, movement_no, kind, fund_id, to_fund_id, amount_kobo, move_date, reason, authority, flagged, requested_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7::bigint,$8::date,$9,$10,$11,$12)`,
        [
          id,
          tenantId,
          no,
          input.kind,
          input.fundId,
          input.toFundId ?? null,
          input.amountKobo,
          input.date,
          input.reason,
          input.authority ?? null,
          flagged,
          userId,
        ],
      );
      await this.log(
        tx,
        'fund.movement_requested',
        'islamic_fund_movement',
        id,
        `${no}: ${naira(BigInt(input.amountKobo))} from ${from.name}${flagged ? ', outside its restriction' : ''}`,
      );
      return { id, movementNo: no, flagged, status: 'pending_approval' };
    });
  }

  async decideMovement(
    tenantId: string,
    userId: string,
    id: string,
    input: z.infer<typeof decideFundMovementSchema>,
  ) {
    return this.db.forTenant(tenantId, async (tx) => {
      const m = (
        await tx.query(
          `SELECT id, movement_no, kind, fund_id, to_fund_id, amount_kobo::text, move_date::text, reason, status, requested_by, flagged
             FROM islamic_fund_movements WHERE id = $1 FOR UPDATE`,
          [id],
        )
      ).rows[0];
      if (!m) throw fail('NOT_FOUND', 404, 'Request not found.');
      if (m.status !== 'pending_approval')
        throw fail('INVALID_STATE', 409, 'This request has already been decided.');
      if (m.requested_by === userId)
        throw fail('SAME_PERSON', 403, 'Someone else has to approve what you asked for.');
      let entryId: string | null = null;
      if (input.decision === 'approved') {
        const amount = BigInt(m.amount_kobo);
        const { from, to } = await this.checkMovement(tx, tenantId, {
          fundId: m.fund_id,
          toFundId: m.to_fund_id,
          amount,
        });
        const lines: PostingRequest['lines'] = [];
        if (to)
          lines.push(
            { accountKey: fundKey(from), debit: amount, fundId: from.id },
            { accountKey: fundKey(to), credit: amount, fundId: to.id },
            { ...fundMoney(to), debit: amount, fundId: to.id },
            { ...fundMoney(from), credit: amount, fundId: from.id },
          );
        else {
          // the organisation's own fund shows the cost; money held for others is simply owed less
          const own = from.treatment === 'own';
          if (own) await ensureMapped(tx, tenantId, ['SOCIAL_FINANCE_ADMIN']);
          lines.push(
            {
              accountKey: own ? 'SOCIAL_FINANCE_ADMIN' : fundKey(from),
              debit: amount,
              fundId: from.id,
            },
            { ...fundMoney(from), credit: amount, fundId: from.id },
          );
        }
        entryId = await this.post(tx, tenantId, userId, {
          entryDate: m.move_date,
          sourceType: to ? 'fund_transfer' : 'fund_administration',
          sourceId: id,
          journalType: to ? 'J41' : FUND_JOURNAL[from.fund_type],
          memo: `${m.movement_no}: ${m.reason}`,
          lines,
        });
        const note = {
          date: m.move_date as string,
          sourceId: id,
          entryId,
          userId,
        };
        await changeFund(tx, tenantId, {
          ...note,
          fundId: from.id,
          kind: to ? 'transfer_out' : 'administration',
          amount: -amount,
          description: to ? `To ${to.name}: ${m.reason}` : m.reason,
        });
        if (to)
          await changeFund(tx, tenantId, {
            ...note,
            fundId: to.id,
            kind: 'transfer_in',
            amount,
            description: `From ${from.name}: ${m.reason}`,
          });
      }
      await tx.query(
        `UPDATE islamic_fund_movements SET status = $2, decided_by = $3, decided_at = now(), decision_note = $4, entry_id = $5 WHERE id = $1`,
        [id, input.decision, userId, input.note ?? null, entryId],
      );
      await this.log(
        tx,
        `fund.movement_${input.decision}`,
        'islamic_fund_movement',
        id,
        `${m.movement_no}${m.flagged ? ' (outside the fund’s restriction)' : ''}`,
      );
      return { status: input.decision, entryId };
    });
  }

  // ------------------------------------------------------------- fund statement

  /** Everything a fund received, paid and holds, and whether the books say the same. */
  async statement(tenantId: string, fundId: string, from: string, to: string) {
    if (from > to) throw fail('INVALID_RANGE', 422, 'The start date is after the end date.');
    return this.db.forTenant(tenantId, async (tx) => {
      const fund = await lockFund(tx, tenantId, fundId);
      const more = (
        await tx.query(
          `SELECT f.code, f.purpose, f.currency, f.administrator, f.owner_name, f.opening_balance_kobo::text AS opening,
                  COALESCE(f.opening_date, f.created_at::date)::text AS opening_date, b.name AS bank_name
             FROM islamic_funds f LEFT JOIN bank_accounts b ON b.id = f.bank_account_id WHERE f.id = $1`,
          [fundId],
        )
      ).rows[0];
      const rows = (
        await tx.query(
          `SELECT date::text, kind, label, ref, amount::text FROM (
             SELECT donation_date AS date, CASE WHEN method = 'in_kind' THEN 'donation_in_kind' ELSE 'donation' END AS kind,
                    CASE WHEN dn.anonymous THEN 'Anonymous donor' ELSE COALESCE(dn.name, 'General donor') END AS label, d.receipt_no AS ref, d.amount_kobo AS amount, d.created_at
               FROM islamic_donations d LEFT JOIN islamic_donors dn ON dn.id = d.donor_id WHERE d.fund_id = $1 AND d.amount_kobo > 0
             UNION ALL SELECT d.disbursement_date, 'disbursement', b.name || ': ' || d.purpose, d.disbursement_no, -d.amount_kobo, d.created_at
               FROM islamic_disbursements d JOIN islamic_beneficiaries b ON b.id = d.beneficiary_id WHERE d.fund_id = $1 AND d.status = 'paid'
             UNION ALL SELECT entry_date, kind, description, NULL, amount_kobo, created_at FROM islamic_fund_entries WHERE fund_id = $1
           ) x WHERE date <= $2::date ORDER BY date, created_at`,
          [fundId, to],
        )
      ).rows as Array<{
        date: string;
        kind: string;
        label: string;
        ref: string | null;
        amount: string;
      }>;
      let opening = more.opening_date < from ? BigInt(more.opening) : 0n;
      const lines: Array<(typeof rows)[number] & { balance: string }> = [];
      const totals = new Map<string, bigint>();
      if (more.opening_date >= from && more.opening_date <= to && BigInt(more.opening) > 0n)
        rows.unshift({
          date: more.opening_date,
          kind: 'opening',
          label: 'Opening balance',
          ref: null,
          amount: more.opening,
        });
      for (const x of rows) if (x.date < from) opening += BigInt(x.amount);
      let running = opening;
      for (const x of rows) {
        if (x.date < from) continue;
        running += BigInt(x.amount);
        totals.set(x.kind, (totals.get(x.kind) ?? 0n) + BigInt(x.amount));
        lines.push({ ...x, balance: running.toString() });
      }
      const now = await fundPosition(tx, fundId);
      const owed = (
        await tx.query(
          `SELECT COALESCE(SUM(amount_kobo) FILTER (WHERE status = 'approved'), 0)::text AS approved,
                  COALESCE(SUM(amount_kobo) FILTER (WHERE status = 'pending_approval'), 0)::text AS asked FROM islamic_disbursements WHERE fund_id = $1`,
          [fundId],
        )
      ).rows[0];
      const waqfOwn = fund.fund_type === 'waqf' && fund.treatment === 'own';
      const income = waqfOwn ? await waqfIncomeLeft(tx, fundId) : null;
      const books = await this.booksFor(tx, fund);
      return {
        fund: {
          id: fundId,
          code: more.code,
          name: fund.name,
          fundType: fund.fund_type,
          restricted: fund.restricted,
          treatment: fund.treatment,
          posting: fund.posting,
          purpose: more.purpose,
          currency: more.currency,
          administrator: more.administrator,
          ownerName: more.owner_name,
          bankName: more.bank_name,
        },
        from,
        to,
        openingKobo: opening.toString(),
        closingKobo: running.toString(),
        totals: [...totals].map(([kind, v]) => ({ kind, amountKobo: v.toString() })),
        lines,
        // as things stand today, whatever the dates above
        today: {
          balanceKobo: now.balance.toString(),
          cashKobo: (now.cash + (income ?? 0n)).toString(),
          lentKobo: now.lent.toString(),
          inKindKobo: now.inKind.toString(),
          assetsKobo: now.assets.toString(),
          incomeLeftKobo: income?.toString() ?? null,
          approvedNotPaidKobo: owed.approved,
          askedForKobo: owed.asked,
          booksKobo: books.toString(),
          agrees: books === now.balance + (income ?? 0n),
        },
      };
    });
  }

  /** What the ledger says the fund holds: its own account, and income and costs not yet closed into it. */
  private async booksFor(tx: Tx, fund: Fund): Promise<bigint> {
    const r = await tx.query(
      `SELECT COALESCE(SUM(jl.credit - jl.debit), 0)::text AS v FROM journal_lines jl JOIN accounts a ON a.id = jl.account_id
        WHERE jl.fund_id = $1 AND (a.type IN ('income', 'expense')
          OR a.id IN (SELECT account_id FROM account_mappings WHERE key = ANY($2::text[])))`,
      [fund.id, [fundKey(fund), fundResultKey(fund)]],
    );
    return BigInt(r.rows[0].v);
  }

  // ------------------------------------------------------------- Sadaqah and Waqf the business gives

  async listCharity(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => ({
      payments: (
        await tx.query(
          `SELECT id, payment_no, kind, recipient, amount_kobo::text, paid_date::text, method, reference, notes
             FROM charity_payments ORDER BY paid_date DESC, created_at DESC LIMIT 500`,
        )
      ).rows,
    }));
  }

  async recordCharity(
    tenantId: string,
    userId: string,
    input: z.infer<typeof recordCharitySchema>,
  ) {
    return this.db.forTenant(tenantId, async (tx) => {
      const key = input.kind === 'waqf' ? 'WAQF_CONTRIBUTION' : 'CHARITY_DISTRIBUTION';
      if (key === 'WAQF_CONTRIBUTION') await ensureMapped(tx, tenantId, [key]);
      const id = randomUUID();
      const no = refNo(input.kind === 'waqf' ? 'WQC' : 'SDQ');
      const amount = BigInt(input.amountKobo);
      const entryId = await this.post(tx, tenantId, userId, {
        entryDate: input.date,
        sourceType: 'charity_payment',
        sourceId: id,
        journalType: input.kind === 'waqf' ? 'J33' : 'J34',
        memo: `${input.kind === 'waqf' ? 'Waqf' : 'Sadaqah'} given to ${input.recipient}`,
        lines: [
          { accountKey: key, debit: amount },
          { ...(await ownMoney(tx, input.method, input.bankAccountId)), credit: amount },
        ],
      });
      await tx.query(
        `INSERT INTO charity_payments (id, tenant_id, payment_no, kind, recipient, amount_kobo, paid_date, method, reference, notes, entry_id, created_by)
         VALUES ($1,$2,$3,$4,$5,$6::bigint,$7::date,$8,$9,$10,$11,$12)`,
        [
          id,
          tenantId,
          no,
          input.kind,
          input.recipient,
          input.amountKobo,
          input.date,
          input.method,
          input.reference || null,
          input.notes || null,
          entryId,
          userId,
        ],
      );
      await this.log(tx, 'charity.given', 'charity_payment', id, `${no}: ${naira(amount)}`);
      return { id, paymentNo: no, entryId };
    });
  }

  // ------------------------------------------------------------- Qard Hasan lent

  private async loan(tx: Tx, id: string) {
    const l = (
      await tx.query(
        `SELECT id, loan_no, employee_id, fund_id, entry_id, status, purpose, first_due_date::text, monthly_repayment_kobo::text, tenure_months,
                (principal_kobo - repaid_kobo - waived_kobo)::text AS owed, allowance_kobo::text
           FROM qard_hasan_loans WHERE id = $1 FOR UPDATE`,
        [id],
      )
    ).rows[0];
    if (!l) throw fail('NOT_FOUND', 404, 'Qard Hasan loan not found.');
    if (l.status !== 'active') throw fail('INVALID_STATE', 409, 'This loan is already settled.');
    return l;
  }
  private mustBePosted(l: { entry_id: string | null }) {
    if (!l.entry_id)
      throw fail(
        'NOT_IN_BOOKS',
        409,
        'This loan was made before loans to beneficiaries were in the books. Bring it into the books first.',
      );
  }
  private loanEvent(
    tx: Tx,
    tenantId: string,
    userId: string,
    e: {
      id: string;
      loanId: string;
      kind: string;
      amount: bigint;
      date: string;
      reason: string;
      entryId: string | null;
      details?: unknown;
    },
  ) {
    return tx.query(
      `INSERT INTO qard_hasan_events (id, tenant_id, loan_id, kind, amount_kobo, event_date, reason, details, entry_id, created_by)
       VALUES ($1,$2,$3,$4,$5::bigint,$6::date,$7,$8::jsonb,$9,$10)`,
      [
        e.id,
        tenantId,
        e.loanId,
        e.kind,
        e.amount.toString(),
        e.date,
        e.reason,
        JSON.stringify(e.details ?? {}),
        e.entryId,
        userId,
      ],
    );
  }

  async loanHistory(tenantId: string, loanId: string) {
    return this.db.forTenant(tenantId, async (tx) => ({
      history: (
        await tx.query(
          `SELECT date::text, kind, amount::text, note, by FROM (
             SELECT r.paid_date AS date, 'repayment' AS kind, r.amount_kobo AS amount, r.reference AS note, u.name AS by, r.created_at
               FROM qard_hasan_repayments r LEFT JOIN users u ON u.id = r.created_by WHERE r.loan_id = $1
             UNION ALL SELECT e.event_date, e.kind, e.amount_kobo, e.reason, u.name, e.created_at
               FROM qard_hasan_events e LEFT JOIN users u ON u.id = e.created_by WHERE e.loan_id = $1) x ORDER BY date, created_at`,
          [loanId],
        )
      ).rows,
    }));
  }

  /** Forgives part or all of a loan. What was already set aside for it is used first, so it is never a cost twice. */
  async waive(
    tenantId: string,
    userId: string,
    loanId: string,
    input: z.infer<typeof waiveQardSchema>,
  ) {
    return this.db.forTenant(tenantId, async (tx) => {
      const l = await this.loan(tx, loanId);
      this.mustBePosted(l);
      const amount = BigInt(input.amountKobo);
      const owed = BigInt(l.owed);
      if (amount > owed)
        throw fail('VALIDATION_ERROR', 422, `Only ${naira(owed)} is still owed on this loan.`);
      const held = BigInt(l.allowance_kobo);
      const used = held < amount ? held : amount;
      const cost = amount - used;
      const fund = l.fund_id ? await lockFund(tx, tenantId, l.fund_id) : null;
      const id = randomUUID();
      const entryId = await this.post(tx, tenantId, userId, {
        entryDate: input.date,
        sourceType: 'qard_hasan_waiver',
        sourceId: id,
        journalType: 'J31',
        memo: `Qard Hasan ${l.loan_no} forgiven: ${input.reason}`,
        lines: [
          ...(used > 0n
            ? [{ accountKey: 'QARD_ALLOWANCE' as const, debit: used, fundId: fund?.id }]
            : []),
          ...(cost > 0n
            ? [{ accountKey: await qardCost(tx, tenantId, fund), debit: cost, fundId: fund?.id }]
            : []),
          {
            ...(await qardLent(tx, tenantId, Boolean(l.employee_id))),
            credit: amount,
            fundId: fund?.id,
          },
        ],
      });
      const left = owed - amount;
      await tx.query(
        `UPDATE qard_hasan_loans SET waived_kobo = waived_kobo + $2::bigint, allowance_kobo = allowance_kobo - $3::bigint, status = $4 WHERE id = $1`,
        [loanId, amount.toString(), used.toString(), left === 0n ? 'written_off' : 'active'],
      );
      if (fund)
        await changeFund(tx, tenantId, {
          fundId: fund.id,
          kind: 'qard_waiver',
          amount: -cost,
          date: input.date,
          description: `${l.loan_no}: ${input.reason}`,
          sourceId: id,
          entryId,
          userId,
        });
      await this.loanEvent(tx, tenantId, userId, {
        id,
        loanId,
        kind: 'waiver',
        amount,
        date: input.date,
        reason: input.reason,
        entryId,
      });
      await this.log(
        tx,
        'qard_hasan.waived',
        'qard_hasan_loan',
        loanId,
        `${l.loan_no}: ${naira(amount)} forgiven`,
      );
      return { outstandingKobo: left.toString(), entryId };
    });
  }

  async setAllowance(
    tenantId: string,
    userId: string,
    loanId: string,
    input: z.infer<typeof qardAllowanceSchema>,
  ) {
    return this.db.forTenant(tenantId, async (tx) => {
      const l = await this.loan(tx, loanId);
      this.mustBePosted(l);
      const target = BigInt(input.allowanceKobo);
      if (target > BigInt(l.owed))
        throw fail(
          'VALIDATION_ERROR',
          422,
          `Only ${naira(BigInt(l.owed))} is still owed on this loan.`,
        );
      const entryId = await setQardAllowance(tx, this.posting, tenantId, userId, l, target, input);
      await this.log(
        tx,
        'qard_hasan.allowance',
        'qard_hasan_loan',
        loanId,
        `${l.loan_no}: ${naira(target)} not expected back`,
      );
      return { allowanceKobo: target.toString(), entryId };
    });
  }

  /** New dates and instalments for what is still owed. The amount never grows. */
  async reschedule(
    tenantId: string,
    userId: string,
    loanId: string,
    input: z.infer<typeof rescheduleQardSchema>,
  ) {
    return this.db.forTenant(tenantId, async (tx) => {
      const l = await this.loan(tx, loanId);
      const owed = BigInt(l.owed);
      const monthly = BigInt(input.monthlyRepaymentKobo);
      if (monthly > owed)
        throw fail('VALIDATION_ERROR', 422, `Only ${naira(owed)} is still owed on this loan.`);
      if ((owed + monthly - 1n) / monthly > 120n)
        throw fail(
          'VALIDATION_ERROR',
          422,
          'At this monthly repayment the loan would take more than 120 months',
        );
      const schedule = generateQardHasanScheduleByRate({
        principalKobo: owed,
        monthlyKobo: monthly,
        firstDueDate: input.firstDueDate,
      });
      await tx.query(
        `UPDATE qard_hasan_loans SET schedule = $2::jsonb, tenure_months = $3, first_due_date = $4::date, monthly_repayment_kobo = $5::bigint WHERE id = $1`,
        [loanId, JSON.stringify(schedule), schedule.length, input.firstDueDate, monthly.toString()],
      );
      await this.loanEvent(tx, tenantId, userId, {
        id: randomUUID(),
        loanId,
        kind: 'reschedule',
        amount: owed,
        date: input.firstDueDate,
        reason: input.reason,
        entryId: null,
        details: {
          before: {
            firstDueDate: l.first_due_date,
            monthlyRepaymentKobo: l.monthly_repayment_kobo,
            tenureMonths: l.tenure_months,
          },
        },
      });
      await this.log(
        tx,
        'qard_hasan.rescheduled',
        'qard_hasan_loan',
        loanId,
        `${l.loan_no}: ${input.reason}`,
      );
      return { schedule };
    });
  }

  /** A loan given before beneficiary loans were posted: what is still owed is brought in as an opening balance. */
  async loanIntoBooks(tenantId: string, userId: string, loanId: string, date: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const l = await this.loan(tx, loanId);
      if (l.entry_id) throw fail('ALREADY_IN_BOOKS', 409, 'This loan is already in the books.');
      const owed = BigInt(l.owed);
      const id = randomUUID();
      const entryId = await this.post(tx, tenantId, userId, {
        entryDate: date,
        sourceType: 'qard_hasan_opening',
        sourceId: loanId,
        journalType: 'J02',
        memo: `Qard Hasan loan ${l.loan_no} brought into the books`,
        lines: [
          { ...(await qardLent(tx, tenantId, Boolean(l.employee_id))), debit: owed },
          { accountKey: 'OWNER_CAPITAL', credit: owed },
        ],
      });
      // it was never taken out of a fund, so it is not a loan of one
      await tx.query(`UPDATE qard_hasan_loans SET entry_id = $2, fund_id = NULL WHERE id = $1`, [
        loanId,
        entryId,
      ]);
      await this.loanEvent(tx, tenantId, userId, {
        id,
        loanId,
        kind: 'into_books',
        amount: owed,
        date,
        reason: 'Brought into the books',
        entryId,
        details: { fundBefore: l.fund_id },
      });
      return { entryId };
    });
  }

  async waqfIntoBooks(
    tenantId: string,
    userId: string,
    assetId: string,
    input: z.infer<typeof bringIntoBooksSchema>,
  ) {
    if (!input.fundId)
      throw fail('FUND_REQUIRED', 422, 'Choose the Waqf fund this asset belongs to.');
    const fundId = input.fundId;
    return this.db.forTenant(tenantId, async (tx) => {
      const entryId = await this.islamic.waqfAssetIntoBooks(tx, tenantId, userId, assetId, {
        fundId,
        date: input.date,
        bringingIn: true,
      });
      await this.log(tx, 'waqf.into_books', 'waqf_asset', assetId, 'Brought into the books');
      return { entryId };
    });
  }

  // ------------------------------------------------------------- Qard Hasan the business received

  async listReceived(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const loans = (
        await tx.query(
          `SELECT id, loan_no, lender_name, principal_kobo::text, repaid_kobo::text, waived_kobo::text,
                  (principal_kobo - repaid_kobo - waived_kobo)::text AS owed_kobo, received_date::text, due_date::text, purpose
             FROM qard_received ORDER BY received_date DESC, created_at DESC`,
        )
      ).rows;
      const entries = (
        await tx.query(
          `SELECT id, loan_id, kind, amount_kobo::text, entry_date::text, note FROM qard_received_entries ORDER BY entry_date, created_at`,
        )
      ).rows;
      return { loans, entries };
    });
  }

  async receive(tenantId: string, userId: string, input: z.infer<typeof receiveQardSchema>) {
    return this.db.forTenant(tenantId, async (tx) => {
      await ensureMapped(tx, tenantId, ['QARD_PAYABLE']);
      const id = randomUUID();
      const no = refNo('QHR');
      const amount = BigInt(input.amountKobo);
      const entryId = await this.post(tx, tenantId, userId, {
        entryDate: input.receivedDate,
        sourceType: 'qard_received',
        sourceId: id,
        journalType: 'J31',
        memo: `Qard Hasan ${no} received from ${input.lenderName}`,
        lines: [
          { ...(await ownMoney(tx, input.method, input.bankAccountId)), debit: amount },
          { accountKey: 'QARD_PAYABLE', credit: amount },
        ],
      });
      await tx.query(
        `INSERT INTO qard_received (id, tenant_id, loan_no, lender_name, principal_kobo, received_date, due_date, purpose, entry_id, created_by, party_id)
         VALUES ($1,$2,$3,$4,$5::bigint,$6::date,$7::date,$8,$9,$10,$11)`,
        [
          id,
          tenantId,
          no,
          input.lenderName,
          input.amountKobo,
          input.receivedDate,
          input.dueDate ?? null,
          input.purpose,
          entryId,
          userId,
          input.partyId ?? null,
        ],
      );
      await this.log(tx, 'qard_received.recorded', 'qard_received', id, `${no}: ${naira(amount)}`);
      return { id, loanNo: no, entryId };
    });
  }

  async settleReceived(
    tenantId: string,
    userId: string,
    loanId: string,
    input: z.infer<typeof settleQardReceivedSchema>,
  ) {
    return this.db.forTenant(tenantId, async (tx) => {
      const l = (
        await tx.query(
          `SELECT id, loan_no, lender_name, (principal_kobo - repaid_kobo - waived_kobo)::text AS owed FROM qard_received WHERE id = $1 FOR UPDATE`,
          [loanId],
        )
      ).rows[0];
      if (!l) throw fail('NOT_FOUND', 404, 'Loan not found.');
      const amount = BigInt(input.amountKobo);
      const owed = BigInt(l.owed);
      if (amount > owed)
        throw fail('VALIDATION_ERROR', 422, `Only ${naira(owed)} is still owed on this loan.`);
      const id = randomUUID();
      const waiver = input.kind === 'waiver';
      const entryId = await this.post(tx, tenantId, userId, {
        entryDate: input.date,
        sourceType: waiver ? 'qard_received_waiver' : 'qard_received_repayment',
        sourceId: id,
        journalType: 'J31',
        memo: waiver
          ? `Qard Hasan ${l.loan_no} forgiven by ${l.lender_name}`
          : `Qard Hasan ${l.loan_no} repaid to ${l.lender_name}`,
        lines: [
          { accountKey: 'QARD_PAYABLE', debit: amount },
          {
            ...(waiver
              ? { accountKey: 'OTHER_INCOME' as const }
              : await ownMoney(tx, input.method, input.bankAccountId)),
            credit: amount,
          },
        ],
      });
      await tx.query(
        `INSERT INTO qard_received_entries (id, tenant_id, loan_id, kind, amount_kobo, entry_date, note, entry_id, created_by)
         VALUES ($1,$2,$3,$4,$5::bigint,$6::date,$7,$8,$9)`,
        [
          id,
          tenantId,
          loanId,
          input.kind,
          input.amountKobo,
          input.date,
          input.note || null,
          entryId,
          userId,
        ],
      );
      await tx.query(
        `UPDATE qard_received SET ${waiver ? 'waived_kobo = waived_kobo' : 'repaid_kobo = repaid_kobo'} + $2::bigint WHERE id = $1`,
        [loanId, input.amountKobo],
      );
      await this.log(
        tx,
        `qard_received.${input.kind}`,
        'qard_received',
        loanId,
        `${l.loan_no}: ${naira(amount)}`,
      );
      return { owedKobo: (owed - amount).toString(), entryId };
    });
  }

  /** Edit fund metadata/restrictions or close/archive a fund once its balance is zero. */
  async updateFund(
    tenantId: string,
    fundId: string,
    input: {
      name?: string;
      purpose?: string;
      administrator?: string;
      status?: 'active' | 'closed' | 'archived';
    },
  ) {
    return this.db.forTenant(tenantId, async (tx) => {
      const f = (
        await tx.query<{ id: string; name: string; current_balance_kobo: string }>(
          `SELECT id, name, current_balance_kobo::text FROM islamic_funds WHERE id = $1 FOR UPDATE`,
          [fundId],
        )
      ).rows[0];
      if (!f) throw fail('FUND_NOT_FOUND', 404, 'Fund not found');
      if (
        (input.status === 'closed' || input.status === 'archived') &&
        BigInt(f.current_balance_kobo) !== 0n
      ) {
        throw fail(
          'FUND_NOT_EMPTY',
          409,
          `Cannot close or archive ${f.name} while it still holds a non-zero balance`,
        );
      }
      await tx.query(
        `UPDATE islamic_funds
            SET name = COALESCE($2, name),
                purpose = COALESCE($3, purpose),
                administrator = COALESCE($4, administrator),
                status = COALESCE($5, status)
          WHERE id = $1`,
        [
          fundId,
          input.name ?? null,
          input.purpose ?? null,
          input.administrator ?? null,
          input.status ?? null,
        ],
      );
      await this.log(
        tx,
        'fund.updated',
        'islamic_fund',
        fundId,
        `Updated fund ${input.name ?? f.name}`,
      );
      return { id: fundId, status: input.status ?? 'active' };
    });
  }
}
