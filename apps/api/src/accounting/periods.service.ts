import { RevaluationService } from './revaluation.service.js';
import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { CloseCheck } from '@barakah/contracts';
import { AuditService } from '../audit/audit.service.js';
import { Clock } from '../common/clock.js';
import { DomainError } from '../common/domain-error.js';
import { PostingEngine } from '../core/ledger/posting.engine.js';
import type { PostingLine } from '../core/ledger/domain/posting.js';
import { DbService, type Tx } from '../db/db.service.js';
import { addDays, addMonths } from '../reports/statement-rows.js';
import { CLOSING_SOURCE, StatementsService } from '../reports/statements.service.js';
import { fiscalYearStart } from '../reports/statements.logic.js';
import { ControlChecksService } from './control-checks.service.js';
import { EntryReviewService } from './entry-review.service.js';
import { ensureMapped, type LaterMapping, fail, lagosDate } from './shared.js';
import { fundResultKey } from '../islamic/fund-accounts.js';

interface Actor {
  tenantId: string;
  userId: string;
}
export interface Period {
  id: string;
  name: string;
  start: string;
  end: string;
  status: 'open' | 'closed';
}
const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Closing months and years: what to check first, the lock, the year-end transfer, and undoing either with a reason. */
@Injectable()
export class PeriodsService {
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(PostingEngine) private readonly posting: PostingEngine,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(Clock) private readonly clock: Clock,
    @Inject(StatementsService) private readonly statements: StatementsService,
    @Inject(ControlChecksService) private readonly controls: ControlChecksService,
    @Inject(EntryReviewService) private readonly reviews: EntryReviewService,
    @Inject(RevaluationService) private readonly revaluation: RevaluationService,
  ) {}
  private today = () => lagosDate(this.clock.now());

  private async yearMonth(tx: Tx): Promise<number> {
    return (await tx.query(`SELECT fiscal_year_start_month AS m FROM tenants LIMIT 1`)).rows[0].m;
  }
  private async period(tx: Tx, id: string, lock = false): Promise<Period> {
    const p = (
      await tx.query(
        `SELECT id, name, start_date::text AS start, end_date::text AS "end", status FROM fiscal_periods WHERE id=$1 ${lock ? 'FOR UPDATE' : ''}`,
        [id],
      )
    ).rows[0];
    if (!p) throw fail('FISCAL_PERIOD_NOT_FOUND', 404, 'Fiscal period not found');
    return p as Period;
  }
  /** Closing and reopening one company's periods and years happen one at a time. */
  private lock = (tx: Tx, tenantId: string) =>
    tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`fiscal-close:${tenantId}`]);

  async list(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const month = await this.yearMonth(tx);
      const periods = (
        await tx.query(
          `SELECT p.id, p.name, p.start_date::text, p.end_date::text, p.status, p.closed_at::text, p.closed_by, u.name AS closed_by_name,
                  (SELECT json_build_object('action', e.action, 'note', e.note, 'at', e.created_at, 'by', eu.name)
                     FROM period_events e LEFT JOIN users eu ON eu.id = e.actor_id WHERE e.period_id = p.id ORDER BY e.created_at DESC LIMIT 1) AS last_event
             FROM fiscal_periods p LEFT JOIN users u ON u.id = p.closed_by ORDER BY p.start_date DESC`,
        )
      ).rows;
      const closings = (
        await tx.query(
          `SELECT y.year_end::text AS year_end, y.status, y.result::text, y.entry_id, y.note, y.closed_at, y.reopened_at, y.reopen_reason, c.name AS closed_by, r.name AS reopened_by
             FROM year_closings y LEFT JOIN users c ON c.id = y.closed_by LEFT JOIN users r ON r.id = y.reopened_by ORDER BY y.closed_at DESC`,
        )
      ).rows;
      const years = new Map<
        string,
        { start: string; end: string; open: number; periods: number }
      >();
      for (const p of periods) {
        const start = fiscalYearStart(p.end_date, month);
        const y = years.get(start) ?? {
          start,
          end: addDays(addMonths(start, 12), -1),
          open: 0,
          periods: 0,
        };
        y.periods++;
        if (p.status === 'open') y.open++;
        years.set(start, y);
      }
      return {
        periods,
        years: [...years.values()].map((y) => {
          const history = closings.filter((c) => c.year_end === y.end);
          return { ...y, closing: history.find((c) => c.status === 'closed') ?? null, history };
        }),
      };
    });
  }

  // ------------------------------------------------------------- checklist

  /** Everything worth looking at before a period is locked. `blocked` cannot be accepted, `attention` needs a reason. */
  async checklist(tenantId: string, id: string) {
    const p = await this.db.forTenant(tenantId, (tx) => this.period(tx, id));
    const tb = (await this.statements.trialBalance(tenantId, { from: p.start, asOf: p.end })).json;
    const bs = (await this.statements.balanceSheet(tenantId, { asOf: p.end })).json;
    const cf = (await this.statements.cashFlow(tenantId, { from: p.start, to: p.end })).json;
    const eq = (await this.statements.changesInEquity(tenantId, { from: p.start, to: p.end })).json;
    const control = await this.controls.run(tenantId);
    const checks: CloseCheck[] = [];
    const add = (
      key: string,
      label: string,
      problem: string | null,
      ok: string,
      href?: string,
      status: CloseCheck['status'] = 'attention',
    ) =>
      checks.push({
        key,
        label,
        status: problem ? status : 'ok',
        detail: problem ?? ok,
        ...(href ? { href } : {}),
      });
    const agree = tb.balanced && bs.balanced && cf.reconciles && eq.agrees;
    add(
      'statements',
      'The statements agree with each other',
      agree
        ? null
        : 'The trial balance, balance sheet, cash flow or equity do not agree. Please contact support',
      'Debits equal credits, and the balance sheet, cash flow and equity agree',
      '/accounting/reports?r=trial-balance',
      'blocked',
    );
    await this.db.forTenant(tenantId, async (tx) => {
      const n = async (sql: string, params: unknown[] = [p.start, p.end]) =>
        Number((await tx.query(sql, params)).rows[0].n);
      const drafts = [
        [
          'invoice',
          `SELECT COUNT(*) AS n FROM sales_invoices WHERE status='draft' AND issue_date BETWEEN $1::date AND $2::date`,
        ],
        [
          'credit note',
          `SELECT COUNT(*) AS n FROM credit_notes WHERE status='draft' AND issue_date BETWEEN $1::date AND $2::date`,
        ],
        [
          'bill',
          `SELECT COUNT(*) AS n FROM bills WHERE status='draft' AND bill_date BETWEEN $1::date AND $2::date`,
        ],
        [
          'supplier payment',
          `SELECT COUNT(*) AS n FROM supplier_payments p LEFT JOIN workflow_instances w ON w.id = p.workflow_id WHERE p.status='draft' AND COALESCE(w.state,'draft') NOT IN ('cancelled','rejected') AND p.payment_date BETWEEN $1::date AND $2::date`,
        ],
        [
          'journal',
          `SELECT COUNT(*) AS n FROM manual_journals m JOIN workflow_instances w ON w.id = m.workflow_id WHERE m.entry_id IS NULL AND w.state NOT IN ('cancelled','rejected') AND m.entry_date BETWEEN $1::date AND $2::date`,
        ],
        [
          'bad debt or dispute waiting for approval',
          `SELECT COUNT(*) AS n FROM document_adjustments WHERE status='requested' AND adjust_date BETWEEN $1::date AND $2::date`,
        ],
        [
          'till difference',
          `SELECT COUNT(*) AS n FROM till_sessions WHERE status='counted' AND (closed_at AT TIME ZONE 'Africa/Lagos')::date BETWEEN $1::date AND $2::date`,
        ],
        [
          // one with no date of its own counts from the day it was asked for
          'entry waiting for a second person',
          `SELECT COUNT(*) AS n FROM posting_requests r
            WHERE r.status = 'requested' AND $1::date IS NOT NULL
              AND COALESCE(r.payload->>'date', r.payload->'input'->>'date', r.payload->>'commencementDate', r.payload->>'acquisitionDate',
                           r.payload->>'asOfDate', (r.created_at AT TIME ZONE 'Africa/Lagos')::date::text) <= $2::date::text`,
        ],
      ] as const;
      const waiting: string[] = [];
      for (const [name, sql] of drafts) {
        const c = await n(sql);
        if (c) waiting.push(count(c, name));
      }
      add(
        'drafts',
        'Everything in the period is posted',
        waiting.length ? `Not posted yet: ${waiting.join(', ')}` : null,
        'No drafts are left in the period',
        '/accounting/journal-entries',
      );
      const dueOf = (kind: 'invoice' | 'bill') =>
        n(
          `SELECT COUNT(*) AS n FROM recurring_documents WHERE is_active AND next_date <= $1::date AND kind = '${kind}'`,
          [p.end],
        );
      const dueJournals = await n(
        `SELECT COUNT(*) AS n FROM journal_templates WHERE is_active AND next_date <= $1::date`,
        [p.end],
      );
      const dueInvoices = await dueOf('invoice');
      const due = dueJournals + dueInvoices + (await dueOf('bill'));
      add(
        'recurring',
        'Recurring journals, invoices and bills are done',
        due ? `${count(due, 'recurring item')} due in or before this period` : null,
        'None are due',
        // where the first of them is waiting
        dueJournals || !due
          ? '/accounting/recurring'
          : dueInvoices
            ? '/accounting/recurring-invoices'
            : '/accounting/recurring-bills',
      );
      const stuck = (
        await tx.query(
          `SELECT title FROM posting_exceptions WHERE status = 'open' ORDER BY first_at LIMIT 11`,
        )
      ).rows.map((x) => x.title as string);
      add(
        'exceptions',
        'Nothing is waiting because it could not be posted',
        stuck.length
          ? `Not posted: ${stuck.slice(0, 10).join(', ')}${stuck.length > 10 ? ' and others' : ''}`
          : null,
        '/accounting/reconciliation',
      );
      const dueLines = (
        await tx.query(
          `SELECT s.number, COUNT(*) AS n FROM accounting_schedule_lines l JOIN accounting_schedules s ON s.id = l.schedule_id AND s.tenant_id = l.tenant_id
            WHERE l.status = 'pending' AND s.status <> 'cancelled' AND l.due_date <= $1::date GROUP BY s.number ORDER BY s.number`,
          [p.end],
        )
      ).rows;
      add(
        'schedules',
        'Prepayments, accruals and deferred income are up to date',
        dueLines.length
          ? `Due and not posted: ${dueLines
              .slice(0, 10)
              .map((x) => `${x.number} (${count(Number(x.n), 'period')})`)
              .join(', ')}${dueLines.length > 10 ? ` and ${dueLines.length - 10} more` : ''}`
          : null,
        'Everything due is posted',
        '/accounting/schedules',
      );
      const banks = (
        await tx.query(
          `SELECT b.name FROM bank_accounts b
            WHERE EXISTS (SELECT 1 FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
                           WHERE jl.account_id = b.ledger_account_id AND je.entry_date BETWEEN $1::date AND $2::date)
              AND NOT EXISTS (SELECT 1 FROM bank_reconciliations r WHERE r.bank_account_id = b.id AND r.status = 'finished' AND r.as_of >= $2::date)
            ORDER BY b.name`,
          [p.start, p.end],
        )
      ).rows.map((x) => x.name as string);
      add(
        'banks',
        'Bank accounts are reconciled to the end of the period',
        banks.length ? `Not reconciled to ${p.end}: ${banks.join(', ')}` : null,
        'Every account with movements is reconciled',
        '/banking',
      );
      add(
        'exchange',
        'Balances in other currencies are at the rates of the last day',
        (await this.revaluation.waiting(tx, p.end))
          ? `Money held or owed in other currencies is not revalued to ${p.end}`
          : null,
        'Revalued, or nothing is held in another currency',
        '/accounting/currencies',
      );
      const wrong = control.checks.filter((c) => !c.agrees).map((c) => c.label.toLowerCase());
      add(
        'controls',
        'Registers agree with the books',
        wrong.length ? `Different today: ${wrong.join('; ')}` : null,
        'Customers, suppliers, stock, assets and payroll agree with the books today',
        '/accounting/reconciliation',
      );
      const sorted = new Set(
        (await this.reviews.waitingIn(tx, { from: p.start, to: p.end })).map((e) => e.entryId),
      ).size;
      add(
        'classification',
        'Money sorted by hand is in the right account',
        sorted
          ? `${sorted === 1 ? 'One entry puts' : `${sorted} entries put`} money received straight into capital, financing or income`
          : null,
        'Nothing is waiting to be checked',
        '/accounting/reconciliation',
      );
      const flagged = (
        await tx.query(
          `SELECT m.movement_no, f.name FROM islamic_fund_movements m JOIN islamic_funds f ON f.id = m.fund_id
            WHERE m.flagged AND m.status = 'approved' AND m.move_date BETWEEN $1::date AND $2::date ORDER BY m.move_date`,
          [p.start, p.end],
        )
      ).rows.map((x) => `${x.movement_no} (${x.name})`);
      const capitalUsed = await n(
        `SELECT COUNT(*) AS n FROM waqf_transactions WHERE authority IS NOT NULL AND entry_id IS NOT NULL AND txn_date BETWEEN $1::date AND $2::date`,
      );
      add(
        'restricted_funds',
        'Restricted funds were used for their purpose',
        flagged.length || capitalUsed
          ? [
              flagged.length
                ? `Used outside their purpose, with authority: ${flagged.join(', ')}`
                : '',
              capitalUsed ? `${count(capitalUsed, 'Waqf payment')} relied on an authority` : '',
            ]
              .filter(Boolean)
              .join('. ')
          : null,
        'No restricted fund was used for anything else',
        '/halal-finance/fund-accounts',
      );
      const payouts = await n(
        `SELECT (SELECT COUNT(*) FROM islamic_disbursements WHERE status IN ('pending_approval','approved') AND disbursement_date BETWEEN $1::date AND $2::date)
              + (SELECT COUNT(*) FROM islamic_fund_movements WHERE status = 'pending_approval' AND move_date BETWEEN $1::date AND $2::date) AS n`,
      );
      add(
        'fund_payments',
        'Fund payments are finished',
        payouts ? `${count(payouts, 'fund payment')} asked for and not finished` : null,
        'None are waiting',
        '/halal-finance/fund-accounts',
      );
      const sharing = await n(
        `SELECT COUNT(*) AS n FROM profit_bases WHERE status = 'pending' AND from_date <= $2::date AND to_date >= $1::date`,
      );
      add(
        'profit_sharing',
        'Profit shared with financiers is decided',
        sharing ? `${count(sharing, 'profit sharing')} waiting for approval` : null,
        'None are waiting',
        '/halal-finance/profit-sharing',
      );
      const outside = await n(
        `SELECT (SELECT COUNT(*) FROM qard_hasan_loans WHERE status = 'active' AND entry_id IS NULL)
              + (SELECT COUNT(*) FROM waqf_assets WHERE status = 'active' AND fund_id IS NULL)
              + (SELECT COUNT(*) FROM islamic_funds WHERE posting = 'shared') AS n`,
        [],
      );
      add(
        'fund_accounts',
        'Funds, loans and Waqf assets are in the books',
        outside
          ? `${count(outside, 'fund, loan or Waqf asset')} recorded before funds had their own accounts`
          : null,
        'All of them are',
        '/halal-finance/fund-accounts',
        'info',
      );
      const suspense = BigInt(
        (
          await tx.query(
            `SELECT COALESCE(SUM(jl.credit - jl.debit),0) AS v FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
               JOIN account_mappings m ON m.account_id = jl.account_id AND m.key = 'UNIDENTIFIED_RECEIPTS' WHERE je.entry_date <= $1::date`,
            [p.end],
          )
        ).rows[0].v,
      );
      add(
        'suspense',
        'Money received is matched to its sender',
        suspense !== 0n ? 'Some money received still has no known sender' : null,
        'Nothing is waiting to be identified',
        '/banking',
      );
      const undepreciated = (
        await tx.query(
          `SELECT to_char(m, 'YYYY-MM') AS month FROM generate_series(date_trunc('month', $1::date), $2::date, '1 month') m
            WHERE EXISTS (SELECT 1 FROM fixed_assets f WHERE f.status IN ('active','under_maintenance') AND f.capitalisation_date <= m
                            AND f.accumulated_depreciation < f.purchase_cost + f.revaluation_kobo - f.impairment_kobo - f.residual_value)
              AND m <= $3::date
              AND NOT EXISTS (SELECT 1 FROM depreciation_runs d WHERE d.period_year = EXTRACT(YEAR FROM m) AND d.period_month = EXTRACT(MONTH FROM m))`,
          [p.start, p.end, this.today()],
        )
      ).rows.map((x) => x.month as string);
      add(
        'depreciation',
        'Depreciation is recorded',
        undepreciated.length ? `Not run for ${undepreciated.join(', ')}` : null,
        'Nothing is left to depreciate',
        '/assets',
      );
      // A balanced entry can still be in the wrong place: a sale written up as capital, for one.
      const odd = (
        await tx.query(
          `SELECT DISTINCT je.entry_no FROM journal_entries je JOIN journal_lines jl ON jl.entry_id = je.id JOIN accounts a ON a.id = jl.account_id
            WHERE je.entry_date BETWEEN $1::date AND $2::date AND je.source_type = 'manual_journal' AND je.reversal_of_id IS NULL
              AND je.journal_type IS DISTINCT FROM 'J02' AND a.type IN ('equity','income')
              AND NOT EXISTS (SELECT 1 FROM journal_entries r WHERE r.reversal_of_id = je.id) ORDER BY 1`,
          [p.start, p.end],
        )
      ).rows.map((x) => String(x.entry_no));
      add(
        'classification',
        'Journals written straight to capital or income',
        odd.length
          ? `Check that these belong there: ${odd
              .slice(0, 10)
              .map((x) => `entry ${x}`)
              .join(', ')}${odd.length > 10 ? ` and ${odd.length - 10} more` : ''}`
          : null,
        'There are none to check',
        '/accounting/journal-entries',
      );
      const earlier = await n(
        `SELECT COUNT(*) AS n FROM fiscal_periods WHERE status='open' AND end_date < $1::date`,
        [p.start],
      );
      add(
        'earlier',
        'Earlier periods are closed',
        earlier ? `${count(earlier, 'earlier period')} still open` : null,
        'No earlier period is open',
        undefined,
        'info',
      );
      add(
        'ended',
        'The period is over',
        p.end >= this.today()
          ? `It runs to ${p.end}. Nothing dated in it can be recorded once it is closed`
          : null,
        'The period is over',
        undefined,
        'info',
      );
    });
    return {
      period: p,
      checks,
      blocked: checks.some((c) => c.status === 'blocked'),
      needsReason: checks.some((c) => c.status === 'attention'),
    };
  }

  // ------------------------------------------------------- closing a period

  private async setStatus(tx: Tx, id: string, status: 'open' | 'closed', userId: string) {
    return (
      await tx.query(
        `UPDATE fiscal_periods
            SET status = $2,
                closed_at = CASE WHEN $2 = 'closed' THEN $4::timestamptz END,
                closed_by = CASE WHEN $2 = 'closed' THEN $3::uuid END
          WHERE id = $1
          RETURNING id, name, start_date::text, end_date::text, status, closed_at::text`,
        [id, status, userId, this.clock.now().toISOString()],
      )
    ).rows[0];
  }
  private event(
    tx: Tx,
    a: Actor,
    periodId: string,
    action: 'closed' | 'reopened',
    note: string | null,
    checks: CloseCheck[] | null,
  ) {
    return tx.query(
      `INSERT INTO period_events (id, tenant_id, period_id, action, note, checklist, actor_id, created_at) VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8)`,
      [
        randomUUID(),
        a.tenantId,
        periodId,
        action,
        note,
        checks ? JSON.stringify(checks) : null,
        a.userId,
        this.clock.now().toISOString(),
      ],
    );
  }

  async close(a: Actor, id: string, i: { note?: string; acceptIssues?: boolean }) {
    const list = await this.checklist(a.tenantId, id);
    if (list.period.status === 'closed')
      throw fail('PERIOD_ALREADY_CLOSED', 409, `${list.period.name} is already closed`);
    const open = list.checks.filter((c) => c.status === 'attention' || c.status === 'blocked');
    if (list.blocked || (open.length && !(i.acceptIssues && i.note)))
      throw new DomainError(
        'CHECKLIST_NOT_CLEAR',
        409,
        list.blocked
          ? 'This period cannot be closed until its statements agree'
          : 'There is still something to look at. Deal with it, or accept it and say why',
        open.map((c) => ({ path: c.key, message: c.detail, code: c.status })),
      );
    return this.db.forTenant(a.tenantId, async (tx) => {
      await this.lock(tx, a.tenantId);
      const p = await this.period(tx, id, true);
      if (p.status === 'closed')
        throw fail('PERIOD_ALREADY_CLOSED', 409, `${p.name} is already closed`);
      const row = await this.setStatus(tx, id, 'closed', a.userId);
      await this.event(tx, a, id, 'closed', i.note ?? null, list.checks);
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'fiscal_period.closed',
        category: 'financial',
        entityType: 'fiscal_period',
        entityId: id,
        summary: `Closed fiscal period ${p.name}${open.length ? ` with ${count(open.length, 'item')} accepted: ${i.note}` : ''}`,
      });
      return row;
    });
  }

  async reopen(a: Actor, id: string, reason: string) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      await this.lock(tx, a.tenantId);
      const p = await this.period(tx, id, true);
      if (p.status === 'open') throw fail('PERIOD_NOT_CLOSED', 409, `${p.name} is already open`);
      const year = (
        await tx.query(
          `SELECT year_end::text AS e FROM year_closings WHERE status='closed' AND year_end >= $1::date ORDER BY year_end LIMIT 1`,
          [p.start],
        )
      ).rows[0];
      if (year)
        throw fail(
          'YEAR_CLOSED',
          409,
          `The year to ${year.e} is closed. Reopen the year first, then this period`,
        );
      const row = await this.setStatus(tx, id, 'open', a.userId);
      await this.event(tx, a, id, 'reopened', reason, null);
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'fiscal_period.reopened',
        category: 'financial',
        entityType: 'fiscal_period',
        entityId: id,
        summary: `Reopened fiscal period ${p.name}: ${reason}`,
      });
      return row;
    });
  }

  async history(tenantId: string, id: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      await this.period(tx, id);
      const r = await tx.query(
        `SELECT e.id, e.action, e.note, e.checklist, e.created_at AS at, u.name AS by FROM period_events e LEFT JOIN users u ON u.id = e.actor_id WHERE e.period_id=$1 ORDER BY e.created_at DESC`,
        [id],
      );
      return { events: r.rows };
    });
  }

  // --------------------------------------------------------- closing a year

  /** The closed period holding a year's last day, opened just long enough to post the transfer in it. */
  private async inLastPeriod<T>(tx: Tx, yearEnd: string, work: () => Promise<T>): Promise<T> {
    const p = (
      await tx.query(
        `SELECT id FROM fiscal_periods WHERE $1::date BETWEEN start_date AND end_date FOR UPDATE`,
        [yearEnd],
      )
    ).rows[0];
    if (!p) throw fail('PERIOD_NOT_FOUND', 422, `No fiscal period covers ${yearEnd}`);
    await tx.query(`UPDATE fiscal_periods SET status='open' WHERE id=$1`, [p.id]);
    const out = await work();
    await tx.query(`UPDATE fiscal_periods SET status='closed' WHERE id=$1`, [p.id]);
    return out;
  }

  async closeYear(a: Actor, i: { yearEnd: string; note?: string }) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      await this.lock(tx, a.tenantId);
      const month = await this.yearMonth(tx);
      const start = fiscalYearStart(i.yearEnd, month);
      if (addDays(addMonths(start, 12), -1) !== i.yearEnd)
        throw fail(
          'NOT_A_YEAR_END',
          422,
          `${i.yearEnd} is not the last day of your financial year`,
        );
      if (i.yearEnd >= this.today())
        throw fail('YEAR_NOT_OVER', 422, 'The year can be closed once it is over');
      if (
        (
          await tx.query(
            `SELECT 1 FROM year_closings WHERE status='closed' AND year_end >= $1::date`,
            [i.yearEnd],
          )
        ).rowCount
      )
        throw fail('YEAR_ALREADY_CLOSED', 409, 'This year, or a later one, is already closed');
      const open = (
        await tx.query(
          `SELECT name FROM fiscal_periods WHERE status='open' AND start_date <= $1::date ORDER BY start_date`,
          [i.yearEnd],
        )
      ).rows.map((x) => x.name as string);
      if (open.length)
        throw fail(
          'PERIODS_STILL_OPEN',
          409,
          `Close every period up to the year end first. Still open: ${open.slice(0, 5).join(', ')}${open.length > 5 ? ` and ${open.length - 5} more` : ''}`,
        );

      // Each branch, project and fund is moved on its own, so its statements still agree after the close.
      await ensureMapped(tx, a.tenantId, ['RETAINED_EARNINGS']);
      const fundAccount = (
        await tx.query(
          `SELECT 1 FROM account_mappings m JOIN accounts x ON x.id = m.account_id WHERE m.key='FUND_RESTRICTED_NET' AND x.type='equity'`,
        )
      ).rowCount;
      const rows = (
        await tx.query(
          `SELECT a.code, COALESCE(jl.branch_id, je.branch_id) AS branch_id, jl.project_id, jl.fund_id, COALESCE(f.restricted, false) AS restricted, f.fund_type, f.treatment, f.posting, SUM(jl.debit - jl.credit) AS net
             FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id JOIN accounts a ON a.id = jl.account_id
             LEFT JOIN islamic_funds f ON f.id = jl.fund_id
            WHERE a.type IN ('income','expense') AND je.entry_date <= $1::date
            GROUP BY 1,2,3,4,5,6,7,8 HAVING SUM(jl.debit - jl.credit) <> 0 ORDER BY 1,2,3,4`,
          [i.yearEnd],
        )
      ).rows;
      const lines: PostingLine[] = [];
      const moved = new Map<string, { own: PostingLine; net: bigint }>();
      for (const r of rows) {
        const own = {
          ...(r.branch_id ? { branchId: r.branch_id as string } : {}),
          ...(r.project_id ? { projectId: r.project_id as string } : {}),
          ...(r.fund_id ? { fundId: r.fund_id as string } : {}),
        };
        const net = BigInt(r.net);
        lines.push({
          accountCode: r.code,
          ...own,
          ...(net > 0n ? { credit: net } : { debit: -net }),
        });
        const shared = r.restricted && fundAccount ? 'FUND_RESTRICTED_NET' : 'RETAINED_EARNINGS';
        // a fund with its own accounts keeps its own result, and never adds to the owner's profit
        const accountKey = r.posting === 'dedicated' ? fundResultKey(r) : shared;
        if (accountKey !== shared) await ensureMapped(tx, a.tenantId, [accountKey as LaterMapping]);
        const k = JSON.stringify([accountKey, own]);
        const m = moved.get(k) ?? { own: { accountKey, ...own }, net: 0n };
        m.net += net;
        moved.set(k, m);
      }
      for (const { own, net } of moved.values())
        if (net !== 0n) lines.push({ ...own, ...(net > 0n ? { debit: net } : { credit: -net }) });
      const result = -rows.reduce((t, r) => t + BigInt(r.net), 0n);

      const id = randomUUID();
      const entryId = lines.length
        ? (
            await this.inLastPeriod(tx, i.yearEnd, () =>
              this.posting.post(tx, a.tenantId, {
                entryDate: i.yearEnd,
                sourceType: CLOSING_SOURCE,
                sourceId: id,
                journalType: 'J23',
                currency: 'NGN',
                memo: `Year to ${i.yearEnd} closed: income and expenses moved to retained earnings`,
                postedBy: a.userId,
                lines,
              }),
            )
          ).id
        : null;
      await tx.query(
        `INSERT INTO year_closings (id, tenant_id, year_start, year_end, result, entry_id, note, closed_by, closed_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          id,
          a.tenantId,
          start,
          i.yearEnd,
          result.toString(),
          entryId,
          i.note ?? null,
          a.userId,
          this.clock.now().toISOString(),
        ],
      );
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'fiscal_year.closed',
        category: 'financial',
        entityType: 'year_closing',
        entityId: id,
        summary: `Closed the year to ${i.yearEnd}`,
        changes: { result: { from: null, to: result.toString() } },
      });
      return { id, yearEnd: i.yearEnd, status: 'closed', result: result.toString(), entryId };
    });
  }

  async reopenYear(a: Actor, i: { yearEnd: string; reason: string }) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      await this.lock(tx, a.tenantId);
      const y = (
        await tx.query(
          `SELECT id, entry_id FROM year_closings WHERE status='closed' AND year_end=$1::date FOR UPDATE`,
          [i.yearEnd],
        )
      ).rows[0];
      if (!y) throw fail('YEAR_NOT_CLOSED', 409, 'This year is not closed');
      if (
        (
          await tx.query(
            `SELECT 1 FROM year_closings WHERE status='closed' AND year_end > $1::date`,
            [i.yearEnd],
          )
        ).rowCount
      )
        throw fail(
          'LATER_YEAR_CLOSED',
          409,
          'A later year is closed. Reopen the latest year first',
        );
      const reversal = y.entry_id
        ? await this.inLastPeriod(tx, i.yearEnd, () =>
            this.posting.reverse(tx, a.tenantId, y.entry_id, {
              entryDate: i.yearEnd,
              memo: `Year to ${i.yearEnd} reopened: ${i.reason}`,
              postedBy: a.userId,
            }),
          )
        : null;
      await tx.query(
        `UPDATE year_closings SET status='reopened', reversal_entry_id=$2, reopened_by=$3, reopened_at=$4, reopen_reason=$5 WHERE id=$1`,
        [y.id, reversal?.id ?? null, a.userId, this.clock.now().toISOString(), i.reason],
      );
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'fiscal_year.reopened',
        category: 'financial',
        entityType: 'year_closing',
        entityId: y.id,
        summary: `Reopened the year to ${i.yearEnd}: ${i.reason}`,
      });
      return { id: y.id as string, yearEnd: i.yearEnd, status: 'reopened' };
    });
  }

  /** Opening balance migration & subledger tie-out verification (PRD v2 §2, §22). */
  migrationCheck(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const [openingRow, bankRow, arRow, apRow, invRow] = await Promise.all([
        tx.query<{ dr: string; cr: string; entries: number }>(
          `SELECT COALESCE(SUM(l.debit), 0)::text AS dr,
                  COALESCE(SUM(l.credit), 0)::text AS cr,
                  COUNT(DISTINCT e.id)::int AS entries
             FROM journal_entries e
             JOIN journal_lines l ON l.entry_id = e.id AND l.tenant_id = e.tenant_id
            WHERE COALESCE(e.journal_type, default_journal_type(e.source_type, false)) IN ('J02', 'J48')`,
        ),
        tx.query<{ gl: string }>(
          `SELECT COALESCE(SUM(l.debit - l.credit), 0)::text AS gl
             FROM journal_lines l
             JOIN accounts a ON a.id = l.account_id AND a.tenant_id = l.tenant_id
            WHERE a.subtype IN ('cash', 'bank')`,
        ),
        tx.query<{ gl: string }>(
          `SELECT COALESCE(SUM(l.debit - l.credit), 0)::text AS gl
             FROM journal_lines l
             JOIN account_mappings m ON m.account_id = l.account_id AND m.tenant_id = l.tenant_id
            WHERE m.key = 'AR_CONTROL'`,
        ),
        tx.query<{ gl: string }>(
          `SELECT COALESCE(SUM(l.credit - l.debit), 0)::text AS gl
             FROM journal_lines l
             JOIN account_mappings m ON m.account_id = l.account_id AND m.tenant_id = l.tenant_id
            WHERE m.key = 'AP_CONTROL'`,
        ),
        tx.query<{ gl: string; sub: string }>(
          `SELECT COALESCE((SELECT SUM(l.debit - l.credit) FROM journal_lines l JOIN account_mappings m ON m.account_id = l.account_id AND m.tenant_id = l.tenant_id WHERE m.key = 'INVENTORY'), 0)::text AS gl,
                  COALESCE((SELECT SUM(value) FROM stock_balances), 0)::text AS sub`,
        ),
      ]);

      const dr = BigInt(openingRow.rows[0]?.dr ?? '0');
      const cr = BigInt(openingRow.rows[0]?.cr ?? '0');
      const invGl = BigInt(invRow.rows[0]?.gl ?? '0');
      const invSub = BigInt(invRow.rows[0]?.sub ?? '0');

      return {
        openingEntriesCount: openingRow.rows[0]?.entries ?? 0,
        openingDebitKobo: dr.toString(),
        openingCreditKobo: cr.toString(),
        openingDifferenceKobo: (dr - cr).toString(),
        openingBalanced: dr === cr,
        controls: {
          cashAndBankGlKobo: bankRow.rows[0]?.gl ?? '0',
          arControlGlKobo: arRow.rows[0]?.gl ?? '0',
          apControlGlKobo: apRow.rows[0]?.gl ?? '0',
          inventoryGlKobo: invGl.toString(),
          inventorySubledgerKobo: invSub.toString(),
          inventoryAgrees: invGl === invSub,
        },
      };
    });
  }
}
