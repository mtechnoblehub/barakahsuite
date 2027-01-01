import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { FreeTierQuotaService } from '../billing/free-tier-quota.service.js';
import type { z } from 'zod';
import {
  JOURNAL_TYPES,
  type JournalType,
  type journalLineSchema,
  type journalSchema,
  toKobo,
} from '@barakah/contracts';
import { AuditService } from '../audit/audit.service.js';
import { Clock } from '../common/clock.js';
import { EntryUndoRegistry } from '../core/ledger/entry-undo.js';
import { missingDimension, PostingEngine } from '../core/ledger/posting.engine.js';
import { DbService, type Tx } from '../db/db.service.js';
import { retryOnKeyRace } from '../common/idempotency.js';
import { currentContext } from '../common/request-context.js';
import { type WorkflowActor, WorkflowService } from '../workflow/workflow.service.js';
import {
  approversOf,
  DIMENSION_COLUMNS,
  DIMENSION_JOINS,
  dimensionView,
  sourceNumber,
} from './entry-details.js';
import { PostingRequestsService } from './posting-requests.service.js';
import { fail, lagosDate, likePattern, nextNumber } from './shared.js';
import type { Actor } from './sales.service.js';

// entries posted before journal types were kept read the type their source normally has
const ENTRY_TYPE = `COALESCE(e.journal_type, default_journal_type(e.source_type, e.reversal_of_id IS NOT NULL))`;
/** What a line may belong to: the field on it, where it is kept and what to call it. */
const DIMENSIONS = [
  ['contactId', 'contacts', 'customer or supplier', 'is_active'],
  ['projectId', 'projects', 'project', 'true'],
  ['fundId', 'islamic_funds', 'fund', 'true'],
  ['branchId', 'branches', 'branch', 'true'],
  ['departmentId', 'departments', 'department', 'is_active'],
] as const;
type LineInput = z.infer<typeof journalLineSchema>;
/** A line as it is kept: naira amounts, and the foreign amount they came from. */
type KeptLine = LineInput & { fx?: string };
const typeView = (t: unknown) => ({
  type: t as JournalType,
  typeName: JOURNAL_TYPES[t as JournalType],
});

/** Undone by a journal of their own, which goes through approval like any other. */
const BY_JOURNAL = ['manual_journal', 'bank_statement_line'];
interface UndoRequest {
  entryId: string;
  date: string;
  reason: string;
}

@Injectable()
export class JournalsService {
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(PostingEngine) private readonly posting: PostingEngine,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(Clock) private readonly clock: Clock,
    @Inject(WorkflowService) private readonly wf: WorkflowService,
    @Inject(EntryUndoRegistry) private readonly undo: EntryUndoRegistry,
    @Inject(PostingRequestsService) private readonly requests: PostingRequestsService,
    @Optional() @Inject(FreeTierQuotaService) private readonly freeQuota?: FreeTierQuotaService,
  ) {
    this.requests.handle('entry_reversal', (tx, a, p: UndoRequest) => this.undoIn(tx, a, p));
  }

  private wfActor(a: Actor): WorkflowActor {
    const c = currentContext();
    return {
      userId: a.userId,
      tenantId: a.tenantId,
      permissions: c?.permissions ?? new Set(),
      branchScope: c?.branchScope ?? 'all',
      roleId: c?.roleId,
      roleKey: c?.roleKey,
    };
  }

  async list(
    tenantId: string,
    q: {
      search?: string;
      from?: string;
      to?: string;
      type?: JournalType;
      userId?: string;
      status?: 'posted' | 'reversed' | 'reversal';
      min?: string;
      max?: string;
      fundId?: string;
      limit?: number;
      offset?: number;
    },
  ) {
    const limit = Math.min(q.limit ?? 20, 100);
    return this.db.forTenant(tenantId, async (tx) => {
      const r = await tx.query(
        `SELECT COUNT(*) OVER()::int AS _total, e.id, e.entry_no, e.entry_date::text AS d, e.source_type, e.memo, e.reversal_of_id, ${ENTRY_TYPE} AS journal_type, u.name AS by, s.total,
                EXISTS (SELECT 1 FROM journal_entries r WHERE r.reversal_of_id = e.id) AS reversed
           FROM journal_entries e LEFT JOIN users u ON u.id = e.posted_by
           CROSS JOIN LATERAL (SELECT COALESCE(SUM(debit),0) AS total FROM journal_lines WHERE entry_id = e.id) s
          WHERE ($1::text IS NULL OR e.memo ILIKE $1 OR e.source_type ILIKE $1 OR e.entry_no::text = $4)
            AND ($2::date IS NULL OR e.entry_date >= $2::date) AND ($3::date IS NULL OR e.entry_date <= $3::date)
            AND ($7::text IS NULL OR ${ENTRY_TYPE} = $7)
            AND ($8::uuid IS NULL OR e.posted_by = $8)
            AND ($9::text IS NULL OR $9 = CASE WHEN e.reversal_of_id IS NOT NULL THEN 'reversal'
                  WHEN EXISTS (SELECT 1 FROM journal_entries r WHERE r.reversal_of_id = e.id) THEN 'reversed' ELSE 'posted' END)
            AND ($10::bigint IS NULL OR s.total >= $10) AND ($11::bigint IS NULL OR s.total <= $11)
            AND ($12::uuid IS NULL OR EXISTS (SELECT 1 FROM journal_lines f WHERE f.entry_id = e.id AND f.fund_id = $12))
          ORDER BY e.entry_date DESC, e.entry_no DESC LIMIT $5 OFFSET $6`,
        [
          likePattern(q.search),
          q.from ?? null,
          q.to ?? null,
          q.search?.trim() ?? '',
          limit + 1,
          q.offset ?? 0,
          q.type ?? null,
          q.userId ?? null,
          q.status ?? null,
          q.min ?? null,
          q.max ?? null,
          q.fundId ?? null,
        ],
      );
      return {
        total: Number(r.rows[0]?._total ?? 0),
        entries: r.rows.slice(0, limit).map((x) => ({
          id: x.id as string,
          number: Number(x.entry_no),
          date: x.d as string,
          source: x.source_type as string,
          ...typeView(x.journal_type),
          memo: (x.memo as string | null) ?? null,
          reversal: x.reversal_of_id !== null,
          reversed: x.reversed as boolean,
          by: (x.by as string | null) ?? null,
          total: String(x.total),
        })),
        more: r.rows.length > limit,
      };
    });
  }

  /** What a journal line can belong to, and who has posted, for the pick lists. */
  async options(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const scope = currentContext()?.branchScope ?? 'all';
      const read = async (sql: string) =>
        (await tx.query(sql)).rows.map((x) => ({ id: x.id as string, name: x.name as string }));
      return {
        contacts: await read(
          `SELECT id, name FROM contacts WHERE is_active ORDER BY name, id LIMIT 2000`,
        ),
        projects: await read(`SELECT id, name FROM projects ORDER BY name LIMIT 500`),
        funds: await read(`SELECT id, name FROM islamic_funds ORDER BY name LIMIT 500`),
        branches: (
          await read(`SELECT id, name FROM branches ORDER BY is_default DESC, name`)
        ).filter((b) => scope === 'all' || scope.includes(b.id)),
        departments: await read(`SELECT id, name FROM departments WHERE is_active ORDER BY name`),
        people: await read(
          `SELECT u.id, u.name FROM users u WHERE u.id IN (SELECT posted_by FROM journal_entries) ORDER BY u.name`,
        ),
      };
    });
  }

  async departments(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => ({
      departments: (
        await tx.query(`SELECT id, name FROM departments WHERE is_active ORDER BY name`)
      ).rows as Array<{ id: string; name: string }>,
    }));
  }

  async get(tenantId: string, id: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const e = (
        await tx.query(
          `SELECT e.id, e.entry_no, e.entry_date::text AS d, e.source_type, e.source_id, e.posted_at, e.memo, e.reversal_of_id, ${ENTRY_TYPE} AS journal_type, u.name AS by, p.name AS period, p.status AS period_status,
                (SELECT r.id FROM journal_entries r WHERE r.reversal_of_id = e.id) AS reversed_by,
                (SELECT m.id FROM manual_journals m WHERE m.entry_id = e.id) AS journal_id FROM journal_entries e LEFT JOIN users u ON u.id = e.posted_by LEFT JOIN fiscal_periods p ON p.id = e.period_id WHERE e.id=$1`,
          [id],
        )
      ).rows[0];
      if (!e) throw fail('ENTRY_NOT_FOUND', 404, 'Entry not found');
      const l = await tx.query(
        `SELECT a.code, a.name, jl.debit, jl.credit, jl.memo, jl.currency, jl.fx_amount, trim_scale(jl.fx_rate)::text AS fx_rate, ${DIMENSION_COLUMNS}
           FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id JOIN accounts a ON a.id = jl.account_id ${DIMENSION_JOINS}
          WHERE jl.entry_id=$1 ORDER BY jl.line_no`,
        [id],
      );
      const undoable = Boolean(
        await this.undo.find(tx, { id, sourceType: e.source_type, sourceId: e.source_id }),
      );
      return {
        id: e.id as string,
        number: Number(e.entry_no),
        date: e.d as string,
        source: e.source_type as string,
        ...typeView(e.journal_type),
        memo: (e.memo as string | null) ?? null,
        sourceId: e.source_id as string,
        sourceNumber: await sourceNumber(tx, e.source_type, e.source_id),
        status: e.reversal_of_id ? 'reversal' : e.reversed_by ? 'reversed' : 'posted',
        period: { name: e.period as string, status: e.period_status as string },
        postedAt: e.posted_at as string,
        postedBy: (e.by as string | null) ?? null,
        // a reversal has an approval of its own, on the journal that made it
        approvedBy: await approversOf(tx, e.journal_id ?? e.source_id),
        journalId: (e.journal_id as string | null) ?? null,
        reversedBy: (e.reversed_by as string | null) ?? null,

        reversible:
          !e.reversal_of_id && !e.reversed_by && (BY_JOURNAL.includes(e.source_type) || undoable),
        // undone together with the record behind it, rather than by a journal
        undoesRecord: undoable,
        lines: l.rows.map((x) => ({
          code: x.code as string,
          account: x.name as string,
          debit: String(x.debit),
          credit: String(x.credit),
          memo: (x.memo as string | null) ?? null,
          currency: (x.currency as string | null) ?? null,
          foreign: x.fx_amount === null ? null : String(x.fx_amount),
          rate: (x.fx_rate as string | null) ?? null,
          ...dimensionView(x),
        })),
      };
    });
  }

  // ------------------------------------------------- manual journals (documents)

  private async docView(tx: Tx, id: string) {
    const j = (
      await tx.query(
        `SELECT m.*, m.entry_date::text AS d, trim_scale(m.fx_rate)::text AS rate, w.state, w.version AS wf_version, w.required_approvals, u.name AS by,
                e.entry_no AS rev_no, e.memo AS rev_memo
           FROM manual_journals m JOIN workflow_instances w ON w.id = m.workflow_id JOIN users u ON u.id = m.created_by
           LEFT JOIN journal_entries e ON e.id = m.reverses_entry_id AND e.tenant_id = m.tenant_id
          WHERE m.id=$1`,
        [id],
      )
    ).rows[0];
    if (!j) throw fail('JOURNAL_NOT_FOUND', 404, 'Journal not found');
    // a reversal shows the mirror of the entry it undoes
    const raw: KeptLine[] = j.reverses_entry_id
      ? (
          await tx.query(
            `SELECT account_id, debit, credit, memo, contact_id, project_id, fund_id, branch_id, department_id FROM journal_lines WHERE entry_id=$1 ORDER BY line_no`,
            [j.reverses_entry_id],
          )
        ).rows.map((l) => ({
          accountId: l.account_id as string,
          debit: String(l.credit),
          credit: String(l.debit),
          memo: (l.memo as string | null) ?? undefined,
          contactId: (l.contact_id as string | null) ?? undefined,
          projectId: (l.project_id as string | null) ?? undefined,
          fundId: (l.fund_id as string | null) ?? undefined,
          branchId: (l.branch_id as string | null) ?? undefined,
          departmentId: (l.department_id as string | null) ?? undefined,
        }))
      : (j.lines ?? []);
    const accts = new Map(
      (
        await tx.query(`SELECT id, code, name FROM accounts WHERE id = ANY($1::uuid[])`, [
          raw.map((l) => l.accountId),
        ])
      ).rows.map((a) => [a.id as string, a]),
    );
    const names = new Map<string, string>();
    for (const [field, table] of DIMENSIONS) {
      const ids = [...new Set(raw.map((l) => l[field]).filter((x): x is string => !!x))];
      if (ids.length)
        for (const x of (
          await tx.query(`SELECT id, name FROM ${table} WHERE id = ANY($1::uuid[])`, [ids])
        ).rows)
          names.set(x.id, x.name);
    }
    const files = (
      await tx.query(
        `SELECT count(*)::int AS n FROM attachments WHERE entity_type='manual_journal' AND entity_id=$1`,
        [id],
      )
    ).rows[0].n as number;
    const lines = raw.map((l) => ({
      accountId: l.accountId,
      code: accts.get(l.accountId)?.code as string,
      account: accts.get(l.accountId)?.name as string,
      debit: l.debit && l.debit !== '0' ? l.debit : '0',
      credit: l.credit && l.credit !== '0' ? l.credit : '0',
      memo: l.memo ?? null,
      /** in the journal's own currency, when that is not naira */
      foreign: l.fx ?? null,
      ...Object.fromEntries(DIMENSIONS.map(([field]) => [field, l[field] ?? null])),
      ...dimensionView({
        contact: names.get(l.contactId ?? ''),
        project: names.get(l.projectId ?? ''),
        department: names.get(l.departmentId ?? ''),
        fund: names.get(l.fundId ?? ''),
        branch: names.get(l.branchId ?? ''),
      }),
    }));
    return {
      id: j.id as string,
      number: j.number as string,
      date: j.d as string,
      memo: j.memo as string,
      ...typeView(j.reverses_entry_id ? 'J22' : j.journal_type),
      state: j.state as string,
      currency: j.currency as string,
      fxRate: (j.rate as string | null) ?? null,
      evidence: files,
      evidenceRequired: !j.reverses_entry_id && (await this.evidenceRequired(tx)),
      workflowId: j.workflow_id as string,
      createdBy: { id: j.created_by as string, name: j.by as string },
      entryId: (j.entry_id as string | null) ?? null,
      reverses: j.reverses_entry_id
        ? {
            id: j.reverses_entry_id as string,
            number: Number(j.rev_no),
            memo: j.rev_memo as string | null,
          }
        : null,
      lines,
      total: lines.reduce((t, l) => t + BigInt(l.debit), 0n).toString(),
    };
  }

  private async evidenceRequired(tx: Tx): Promise<boolean> {
    return Boolean(
      (await tx.query(`SELECT journal_evidence_required AS on FROM tenant_settings`)).rows[0]?.on,
    );
  }

  getDoc(tenantId: string, id: string) {
    return this.db.forTenant(tenantId, (tx) => this.docView(tx, id));
  }

  async listDocs(tenantId: string, q: { limit?: number; offset?: number }) {
    return this.db.forTenant(tenantId, async (tx) => {
      const r = await tx.query(
        `SELECT m.id, m.number, m.entry_date::text AS d, m.memo, CASE WHEN m.reverses_entry_id IS NULL THEN m.journal_type ELSE 'J22' END AS journal_type, w.state, u.name AS by, m.reverses_entry_id IS NOT NULL AS is_reversal,
                (SELECT COALESCE(SUM((l->>'debit')::bigint),0) FROM jsonb_array_elements(COALESCE(m.lines,'[]'::jsonb)) l) AS total
           FROM manual_journals m JOIN workflow_instances w ON w.id = m.workflow_id JOIN users u ON u.id = m.created_by
          ORDER BY m.created_at DESC, m.id LIMIT $1 OFFSET $2`,
        [Math.min(q.limit ?? 20, 100), q.offset ?? 0],
      );
      return {
        journals: r.rows.map((x) => ({
          id: x.id as string,
          number: x.number as string,
          date: x.d as string,
          memo: x.memo as string,
          ...typeView(x.journal_type),
          state: x.state as string,
          by: x.by as string,
          reversal: x.is_reversal as boolean,
          total: String(x.total),
        })),
      };
    });
  }

  async cleanLines(tx: Tx, i: z.infer<typeof journalSchema>) {
    let debits = 0n;
    let credits = 0n;
    const ids = [...new Set(i.lines.map((l) => l.accountId))];
    const rate = i.fxRate;
    const currency = i.currency ?? 'NGN';
    const live = new Map(
      (
        await tx.query(
          `SELECT id, code, name, is_control, currency, fund_id, valid_from::text, valid_to::text, required_dimensions FROM accounts WHERE id = ANY($1::uuid[]) AND is_active AND subtype IS DISTINCT FROM 'header'`,
          [ids],
        )
      ).rows.map((x) => [
        x.id as string,
        {
          label: `${x.code} ${x.name}`,
          control: x.is_control as boolean,
          currency: x.currency as string | null,
          fundId: x.fund_id as string | null,
          from: x.valid_from as string | null,
          to: x.valid_to as string | null,
          must: x.required_dimensions as string[],
        },
      ]),
    );
    await this.checkDimensions(tx, i.lines);
    const lines = i.lines.map((l, n): KeptLine => {
      const d = BigInt(l.debit ?? 0);
      const c = BigInt(l.credit ?? 0);
      if (d > 0n === c > 0n)
        throw fail(
          'INVALID_AMOUNT',
          422,
          `Line ${n + 1}: use either a debit or a credit, above zero`,
        );
      if (!live.has(l.accountId))
        throw fail(
          'ACCOUNT_NOT_FOUND',
          422,
          `Line ${n + 1}: choose an active account that can be posted to`,
        );
      // An opening balance is the one journal that may set these; after that their own records keep them.
      if (live.get(l.accountId)!.control && i.type !== 'J02')
        throw fail(
          'CONTROL_ACCOUNT',
          422,
          `Line ${n + 1}: ${live.get(l.accountId)!.label} is kept by its own records. Use a credit note, a payment or a stock adjustment, or make this an opening balance journal`,
        );
      const acct = live.get(l.accountId)!;
      if ((acct.from && i.date < acct.from) || (acct.to && i.date > acct.to))
        throw fail(
          'ACCOUNT_NOT_IN_USE',
          422,
          `Line ${n + 1}: ${acct.label} is not in use on ${i.date}`,
        );
      if (acct.currency && acct.currency !== currency)
        throw fail(
          'ACCOUNT_CURRENCY',
          422,
          `Line ${n + 1}: ${acct.label} only takes ${acct.currency}`,
        );
      if (acct.fundId && l.fundId && l.fundId !== acct.fundId)
        throw fail('ACCOUNT_FUND', 422, `Line ${n + 1}: ${acct.label} is kept for another fund`);
      const missing = missingDimension(acct.must, { ...l, fundId: l.fundId ?? acct.fundId });
      if (missing)
        throw fail('DIMENSION_REQUIRED', 422, `Line ${n + 1}: ${acct.label} needs a ${missing}`);
      debits += d;
      credits += c;
      const amount = rate ? toKobo(d + c, rate) : d + c;
      if (amount === 0n)
        throw fail('INVALID_AMOUNT', 422, `Line ${n + 1}: that is less than one kobo`);
      return {
        accountId: l.accountId,
        ...(d > 0n ? { debit: amount.toString() } : { credit: amount.toString() }),
        ...(rate ? { fx: (d + c).toString() } : {}),
        ...(l.memo ? { memo: l.memo } : {}),
        ...(l.contactId ? { contactId: l.contactId } : {}),
        ...(l.projectId ? { projectId: l.projectId } : {}),
        // money in an account kept for one fund is that fund's, said or not
        ...((l.fundId ?? acct.fundId) ? { fundId: (l.fundId ?? acct.fundId)! } : {}),
        ...(l.branchId ? { branchId: l.branchId } : {}),
        ...(l.departmentId ? { departmentId: l.departmentId } : {}),
      };
    });
    if (debits !== credits)
      throw fail('UNBALANCED_ENTRY', 422, `Debits (${debits}) must equal credits (${credits})`);
    const side = (k: 'debit' | 'credit', of: KeptLine[] = lines) =>
      of.reduce((t, l) => t + BigInt(l[k] ?? 0), 0n);
    // equal in dollars can be a kobo or two apart in naira once each line is rounded
    const gap = side('debit') - side('credit');
    if (gap !== 0n) {
      const k = gap > 0n ? 'credit' : 'debit';
      const most = lines
        .filter((l) => l[k])
        .reduce((m, l) => (BigInt(l[k]!) > BigInt(m[k]!) ? l : m));
      most[k] = (BigInt(most[k]!) + (gap > 0n ? gap : -gap)).toString();
    }
    // a fund's own books must balance too, or its statement would show money from nowhere
    for (const fund of new Set(lines.map((l) => l.fundId).filter(Boolean))) {
      const own = lines.filter((l) => l.fundId === fund);
      if (side('debit', own) !== side('credit', own))
        throw fail(
          'FUND_UNBALANCED',
          422,
          'The lines of each fund must balance on their own. Choose the fund on both sides, or use a fund transfer',
        );
    }
    return { lines, total: side('debit') };
  }

  /** Everything a line names must exist here, and a person limited to some branches stays in them. */
  private async checkDimensions(tx: Tx, lines: LineInput[]) {
    const scope = currentContext()?.branchScope;
    for (const [field, table, label, live] of DIMENSIONS) {
      const ids = [...new Set(lines.map((l) => l[field]).filter((x): x is string => !!x))];
      if (!ids.length) continue;
      const found = await tx.query(
        `SELECT id FROM ${table} WHERE id = ANY($1::uuid[]) AND ${live}`,
        [ids],
      );
      const ok = new Set(found.rows.map((x) => x.id as string));
      lines.forEach((l, n) => {
        const v = l[field];
        if (!v) return;
        if (!ok.has(v))
          throw fail('DIMENSION_NOT_FOUND', 422, `Line ${n + 1}: choose an active ${label}`);
        if (field === 'branchId' && scope && scope !== 'all' && !scope.includes(v))
          throw fail('BRANCH_FORBIDDEN', 403, `Line ${n + 1}: you do not work in that branch`);
      });
    }
  }

  private checkDate(date: string) {
    if (date > lagosDate(this.clock.now()))
      throw fail('FUTURE_DATE', 422, 'A journal cannot be dated in the future');
  }

  /** The number of a journal already written for the same day with the very same lines, if there is one. */
  async duplicateOf(tx: Tx, date: string, lines: unknown): Promise<string | null> {
    const r = await tx.query(
      `SELECT m.number FROM manual_journals m JOIN workflow_instances w ON w.id = m.workflow_id
        WHERE m.entry_date=$1::date AND m.lines = $2::jsonb AND w.state NOT IN ('rejected','cancelled')
          AND NOT EXISTS (SELECT 1 FROM journal_entries r WHERE r.reversal_of_id = m.entry_id)
        ORDER BY m.created_at LIMIT 1`,
      [date, JSON.stringify(lines)],
    );
    return (r.rows[0]?.number as string | undefined) ?? null;
  }

  async create(a: Actor, i: z.infer<typeof journalSchema>) {
    return this.db.forTenant(a.tenantId, (tx) => this.createIn(tx, a, i));
  }

  /** From another program, which may send the same journal twice: the key makes the second a repeat of the first. */
  async createOnce(a: Actor, i: z.infer<typeof journalSchema>, key: string) {
    return retryOnKeyRace(key, () =>
      this.db.forTenant(a.tenantId, async (tx) => {
        const seen = (
          await tx.query(`SELECT id FROM manual_journals WHERE idempotency_key=$1`, [key])
        ).rows[0];
        if (seen) return this.docView(tx, seen.id as string);
        const made = await this.createIn(tx, a, i);
        await tx.query(`UPDATE manual_journals SET idempotency_key=$2 WHERE id=$1`, [made.id, key]);
        return made;
      }),
    );
  }

  /** Sends a draft for approval, as its author does in the app. */
  async submit(a: Actor, id: string) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const j = (await tx.query(`SELECT workflow_id FROM manual_journals WHERE id=$1`, [id]))
        .rows[0];
      if (!j) throw fail('JOURNAL_NOT_FOUND', 404, 'Journal not found');
      await this.wf.transition(tx, this.wfActor(a), j.workflow_id as string, 'submit');
      return this.docView(tx, id);
    });
  }

  async createIn(tx: Tx, a: Actor, i: z.infer<typeof journalSchema>) {
    this.checkDate(i.date);
    await this.freeQuota?.assertWithinDocumentLimit(tx, a.tenantId);
    const { lines, total } = await this.cleanLines(tx, i);
    const same = i.allowDuplicate ? null : await this.duplicateOf(tx, i.date, lines);
    if (same)
      throw fail(
        'DUPLICATE_JOURNAL',
        409,
        `${same} already has the same date and lines. Save it again only if you mean to record it twice`,
      );
    const id = randomUUID();
    const number = await nextNumber(tx, a.tenantId, 'journal', 'JE-');
    const w = await this.wf.create(tx, a, {
      docType: 'journal',
      docId: id,
      title: `${number}: ${i.memo}`,
      amount: total,
    });
    await tx.query(
      `INSERT INTO manual_journals (id, tenant_id, number, entry_date, memo, lines, workflow_id, created_by, journal_type, currency, fx_rate) VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10,$11)`,
      [
        id,
        a.tenantId,
        number,
        i.date,
        i.memo,
        JSON.stringify(lines),
        w.id,
        a.userId,
        i.type ?? 'J01',
        i.currency ?? 'NGN',
        i.fxRate ?? null,
      ],
    );
    await this.audit.record(tx, {
      module: 'accounting',
      action: 'journal_drafted',
      category: 'financial',
      entityType: 'manual_journal',
      entityId: id,
      summary: `Manual journal ${number} drafted: ${i.memo}`,
      changes: { total: { from: null, to: total.toString() } },
    });
    return this.docView(tx, id);
  }

  async update(a: Actor, id: string, input: z.infer<typeof journalSchema>) {
    this.checkDate(input.date);
    return this.db.forTenant(a.tenantId, async (tx) => {
      const j = (
        await tx.query(
          `SELECT m.*, w.state FROM manual_journals m JOIN workflow_instances w ON w.id = m.workflow_id WHERE m.id=$1 FOR UPDATE OF m`,
          [id],
        )
      ).rows[0];
      if (!j) throw fail('JOURNAL_NOT_FOUND', 404, 'Journal not found');
      if (j.created_by !== a.userId)
        throw fail('NOT_YOURS', 403, 'Only the person who wrote a journal can change it');
      if (j.state !== 'draft') throw fail('NOT_A_DRAFT', 409, 'Only a draft can be changed');
      if (j.reverses_entry_id)
        throw fail(
          'REVERSAL_FIXED',
          409,
          'A reversal copies the entry it undoes. Change its date or reason by cancelling it and starting again',
        );
      const i = { ...input, type: input.type ?? (j.journal_type as typeof input.type) };
      const { lines, total } = await this.cleanLines(tx, i);
      await tx.query(
        `UPDATE manual_journals SET entry_date=$2, memo=$3, lines=$4::jsonb, journal_type=$5, currency=$6, fx_rate=$7 WHERE id=$1`,
        [id, i.date, i.memo, JSON.stringify(lines), i.type, i.currency ?? 'NGN', i.fxRate ?? null],
      );
      await tx.query(`UPDATE workflow_instances SET title=$2, amount=$3 WHERE id=$1`, [
        j.workflow_id,
        `${j.number}: ${i.memo}`,
        total.toString(),
      ]);
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'journal_edited',
        category: 'financial',
        entityType: 'manual_journal',
        entityId: id,
        summary: `Manual journal ${j.number} edited`,
      });
      return this.docView(tx, id);
    });
  }

  /** An entry with a register behind it: both go back together, once a second person agrees. */
  private async undoIn(tx: Tx, a: Actor, p: UndoRequest) {
    await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`reverse:${p.entryId}`]);
    const e = await this.undoTarget(tx, p.entryId);
    if (!e) throw fail('ENTRY_NOT_FOUND', 404, 'Entry not found');
    if (p.date < e.day)
      throw fail('BEFORE_ENTRY', 422, `Choose ${e.day} or later, the date of the entry itself`);
    if (e.reversed) throw fail('ALREADY_REVERSED', 409, 'This entry has already been reversed');
    const handler = await this.undo.find(tx, e);
    if (!handler) throw fail('NOT_REVERSIBLE', 409, 'This entry can no longer be reversed here');
    const { also = [] } = await handler.undo(tx, a, e, { date: p.date });
    let reversalId = '';
    for (const id of [e.id, ...also]) {
      const r = await this.posting.reverse(tx, a.tenantId, id, {
        entryDate: p.date,
        memo: `Reversal of entry ${id === e.id ? e.number : 'recorded with it'}: ${p.reason}`.slice(
          0,
          300,
        ),
        postedBy: a.userId,
      });
      if (id === e.id) reversalId = r.id;
    }
    await this.audit.record(tx, {
      module: 'accounting',
      action: 'entry_reversed',
      category: 'financial',
      entityType: 'journal_entry',
      entityId: e.id,
      summary: `Entry ${e.number} reversed: ${p.reason}`,
    });
    return { reversalEntryId: reversalId };
  }

  private async undoTarget(tx: Tx, entryId: string) {
    const e = (
      await tx.query(
        `SELECT e.id, e.entry_no, e.entry_date::text AS day, e.source_type, e.source_id, e.reversal_of_id, e.memo,
                EXISTS (SELECT 1 FROM journal_entries r WHERE r.reversal_of_id = e.id) AS reversed,
                (SELECT COALESCE(SUM(debit), 0) FROM journal_lines WHERE entry_id = e.id) AS total
           FROM journal_entries e WHERE e.id = $1`,
        [entryId],
      )
    ).rows[0];
    return e
      ? {
          id: e.id as string,
          number: Number(e.entry_no),
          day: e.day as string,
          memo: (e.memo as string | null) ?? '',
          sourceType: e.source_type as string,
          sourceId: e.source_id as string,
          isReversal: e.reversal_of_id !== null,
          reversed: e.reversed === true,
          total: BigInt(e.total),
        }
      : null;
  }

  async reverse(a: Actor, entryId: string, i: { date?: string; reason: string }) {
    const target = await this.db.forTenant(a.tenantId, async (tx) => {
      const e = await this.undoTarget(tx, entryId);
      if (!e || e.isReversal || !(await this.undo.find(tx, e))) return null;
      const asked = await tx.query(
        `SELECT 1 FROM posting_requests WHERE kind = 'entry_reversal' AND status = 'requested' AND payload->>'entryId' = $1`,
        [entryId],
      );
      if (asked.rowCount)
        throw fail('REVERSAL_WAITING', 409, 'A reversal of this entry is waiting for approval');
      return e;
    });
    if (target) {
      const on = i.date ?? lagosDate(this.clock.now());
      this.checkDate(on);
      return this.requests.submit<{ reversalEntryId: string }>(
        a,
        'entry_reversal',
        { entryId, date: on, reason: i.reason } satisfies UndoRequest,
        {
          title: `Entry ${target.number}: ${target.memo}. Reason: ${i.reason}`.slice(0, 300),
          amount: target.total,
        },
      );
    }
    let date = i.date ?? lagosDate(this.clock.now());
    this.checkDate(date);
    return this.db.forTenant(a.tenantId, async (tx) => {
      await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`reverse:${entryId}`]);
      const e = (
        await tx.query(
          `SELECT id, entry_no, entry_date::text AS day, source_type, reversal_of_id FROM journal_entries WHERE id=$1`,
          [entryId],
        )
      ).rows[0];
      if (!e) throw fail('ENTRY_NOT_FOUND', 404, 'Entry not found');
      if (!BY_JOURNAL.includes(e.source_type))
        throw fail(
          'NOT_A_MANUAL_JOURNAL',
          409,
          'Only a manual journal or a bank statement entry can be reversed here. Cancel or credit a document from its own page',
        );
      if (e.reversal_of_id)
        throw fail(
          'CANNOT_REVERSE_REVERSAL',
          409,
          'A reversal cannot be reversed. Write a new journal instead',
        );
      if (e.source_type === 'bank_statement_line') {
        // the bank's own date does not change, so the money leaves the books on the day it came in
        date = e.day;
        await this.freeable(tx, entryId);
      }
      const busy = await tx.query(
        `SELECT 1 FROM journal_entries r WHERE r.reversal_of_id=$1
         UNION ALL SELECT 1 FROM manual_journals m JOIN workflow_instances w ON w.id = m.workflow_id
          WHERE m.reverses_entry_id=$1 AND w.state NOT IN ('rejected','cancelled')`,
        [entryId],
      );
      if (busy.rowCount)
        throw fail(
          'ALREADY_REVERSED',
          409,
          'This entry has already been reversed, or a reversal is waiting for approval',
        );
      const id = randomUUID();
      const number = await nextNumber(tx, a.tenantId, 'journal', 'JE-');
      const total = BigInt(
        (
          await tx.query(
            `SELECT COALESCE(SUM(debit),0) AS t FROM journal_lines WHERE entry_id=$1`,
            [entryId],
          )
        ).rows[0].t,
      );
      const memo = `Reversal of entry ${e.entry_no}: ${i.reason}`.slice(0, 300);
      const w = await this.wf.create(tx, a, {
        docType: 'journal',
        docId: id,
        title: `${number}: ${memo}`,
        amount: total,
      });
      await tx.query(
        `INSERT INTO manual_journals (id, tenant_id, number, entry_date, memo, reverses_entry_id, workflow_id, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [id, a.tenantId, number, date, memo, entryId, w.id, a.userId],
      );
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'journal_reversal_drafted',
        category: 'financial',
        entityType: 'manual_journal',
        entityId: id,
        summary: `Reversal of entry ${e.entry_no} drafted: ${i.reason}`,
      });
      return this.docView(tx, id);
    });
  }

  /** The statement line an entry was recorded from, when nothing already settled stands on it. */
  private async freeable(tx: Tx, entryId: string): Promise<string | null> {
    const l = (
      await tx.query(
        `SELECT s.id, EXISTS (SELECT 1 FROM bank_reconciliations r WHERE r.bank_account_id = s.bank_account_id AND r.status = 'finished' AND r.as_of >= s.txn_date) AS settled,
                EXISTS (SELECT 1 FROM fiscal_periods p WHERE s.txn_date BETWEEN p.start_date AND p.end_date AND p.status = 'closed') AS closed
           FROM bank_statement_lines s WHERE s.booked_entry_id = $1 FOR UPDATE OF s`,
        [entryId],
      )
    ).rows[0];
    if (l?.settled || l?.closed)
      throw fail(
        l.closed ? 'PERIOD_CLOSED' : 'PERIOD_RECONCILED',
        409,
        `${l.closed ? 'That period is closed' : 'That day is already reconciled'}. Write a journal that moves the amount to the right account instead`,
      );
    return (l?.id as string | undefined) ?? null;
  }

  async post(a: Actor, id: string) {
    return this.db.forTenant(a.tenantId, (tx) => this.postIn(tx, a, id));
  }

  /** `auto`: posted by a schedule, which has no one to attach a document to each journal it makes. */
  async postIn(tx: Tx, a: Actor, id: string, auto = false) {
    const j = (
      await tx.query(
        `SELECT m.*, m.entry_date::text AS d, trim_scale(m.fx_rate)::text AS rate,
                (SELECT count(*)::int FROM attachments t WHERE t.entity_type='manual_journal' AND t.entity_id = m.id) AS files
           FROM manual_journals m WHERE m.id=$1 FOR UPDATE`,
        [id],
      )
    ).rows[0];
    if (!j) throw fail('JOURNAL_NOT_FOUND', 404, 'Journal not found');
    if (j.entry_id) throw fail('ALREADY_POSTED', 409, 'This journal is already in the books');
    this.checkDate(j.d);
    if (!auto && !j.reverses_entry_id && j.files === 0 && (await this.evidenceRequired(tx)))
      throw fail(
        'EVIDENCE_REQUIRED',
        409,
        'Your company asks for evidence on every journal. Attach the document behind it, then post it',
      );
    await this.wf.transitionSystem(tx, a.tenantId, j.workflow_id, 'post'); // refuses unless approved
    let entryId: string;
    if (j.reverses_entry_id) {
      const line = await this.freeable(tx, j.reverses_entry_id);
      entryId = (
        await this.posting.reverse(tx, a.tenantId, j.reverses_entry_id, {
          entryDate: j.d,
          memo: j.memo,
          postedBy: a.userId,
        })
      ).id;
      // the bank's line is free again, to be recorded in the right place
      if (line)
        await tx.query(
          `UPDATE bank_statement_lines SET matched_journal_line_id=NULL, matched_at=NULL, matched_by=NULL, booked_entry_id=NULL WHERE id=$1`,
          [line],
        );
    } else {
      const lines = j.lines as KeptLine[];
      const codes = new Map(
        (
          await tx.query(`SELECT id, code FROM accounts WHERE id = ANY($1::uuid[]) AND is_active`, [
            [...new Set(lines.map((l) => l.accountId))],
          ])
        ).rows.map((x) => [x.id as string, x.code as string]),
      );
      entryId = (
        await this.posting.post(tx, a.tenantId, {
          entryDate: j.d,
          sourceType: 'manual_journal',
          sourceId: id,
          journalType: j.journal_type as JournalType,
          currency: 'NGN',
          memo: `${j.number}: ${j.memo}`,
          postedBy: a.userId,
          lines: lines.map((l, n) => {
            const code = codes.get(l.accountId);
            if (!code)
              throw fail(
                'ACCOUNT_NOT_FOUND',
                422,
                `Line ${n + 1}: that account is no longer active`,
              );
            return {
              accountCode: code,
              ...(l.debit ? { debit: BigInt(l.debit) } : {}),
              ...(l.credit ? { credit: BigInt(l.credit) } : {}),
              ...(l.fx
                ? { fx: { currency: j.currency as string, amount: BigInt(l.fx), rate: j.rate } }
                : {}),
              contactId: l.contactId,
              projectId: l.projectId,
              fundId: l.fundId,
              branchId: l.branchId,
              departmentId: l.departmentId,
              memo: l.memo,
            };
          }),
        })
      ).id;
    }
    await tx.query(`UPDATE manual_journals SET entry_id=$2, posted_at=$3 WHERE id=$1`, [
      id,
      entryId,
      this.clock.now().toISOString(),
    ]);
    await this.audit.record(tx, {
      module: 'accounting',
      action: 'journal_posted',
      category: 'financial',
      entityType: 'manual_journal',
      entityId: id,
      summary: `Manual journal ${j.number} posted: ${j.memo}`,
    });
    return this.docView(tx, id);
  }

  /** Batch post multiple approved/draft manual journals atomically per journal (PRD v2 §4). */
  async batchPost(a: Actor, journalIds: string[]) {
    const posted: Array<{ id: string; number: string; entryId: string | null }> = [];
    const failed: Array<{ id: string; error: string }> = [];
    for (const id of journalIds) {
      try {
        const res = await this.post(a, id);
        posted.push({
          id,
          number: res.number as string,
          entryId: (res.entryId as string | null) ?? null,
        });
      } catch (err) {
        failed.push({ id, error: (err as Error).message });
      }
    }
    return { posted, failed };
  }
}
