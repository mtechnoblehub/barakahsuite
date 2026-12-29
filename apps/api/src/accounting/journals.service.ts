import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { FreeTierQuotaService } from '../billing/free-tier-quota.service.js';
import type { z } from 'zod';
import { JOURNAL_TYPES, type JournalType, type journalSchema } from '@barakah/contracts';
import { AuditService } from '../audit/audit.service.js';
import { Clock } from '../common/clock.js';
import { PostingEngine } from '../core/ledger/posting.engine.js';
import { DbService, type Tx } from '../db/db.service.js';
import { currentContext } from '../common/request-context.js';
import { type WorkflowActor, WorkflowService } from '../workflow/workflow.service.js';
import { fail, lagosDate, likePattern, nextNumber } from './shared.js';
import type { Actor } from './sales.service.js';

// entries posted before journal types were kept read the type their source normally has
const ENTRY_TYPE = `COALESCE(e.journal_type, default_journal_type(e.source_type, e.reversal_of_id IS NOT NULL))`;
const typeView = (t: unknown) => ({
  type: t as JournalType,
  typeName: JOURNAL_TYPES[t as JournalType],
});

@Injectable()
export class JournalsService {
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(PostingEngine) private readonly posting: PostingEngine,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(Clock) private readonly clock: Clock,
    @Inject(WorkflowService) private readonly wf: WorkflowService,
    @Optional() @Inject(FreeTierQuotaService) private readonly freeQuota?: FreeTierQuotaService,
  ) {}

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
      limit?: number;
      offset?: number;
    },
  ) {
    const limit = Math.min(q.limit ?? 20, 100);
    return this.db.forTenant(tenantId, async (tx) => {
      const r = await tx.query(
        `SELECT COUNT(*) OVER()::int AS _total, e.id, e.entry_no, e.entry_date::text AS d, e.source_type, e.memo, e.reversal_of_id, ${ENTRY_TYPE} AS journal_type,
                (SELECT COALESCE(SUM(debit),0) FROM journal_lines WHERE entry_id = e.id) AS total
           FROM journal_entries e
          WHERE ($1::text IS NULL OR e.memo ILIKE $1 OR e.source_type ILIKE $1 OR e.entry_no::text = $4)
            AND ($2::date IS NULL OR e.entry_date >= $2::date) AND ($3::date IS NULL OR e.entry_date <= $3::date)
            AND ($7::text IS NULL OR ${ENTRY_TYPE} = $7)
          ORDER BY e.entry_date DESC, e.entry_no DESC LIMIT $5 OFFSET $6`,
        [
          likePattern(q.search),
          q.from ?? null,
          q.to ?? null,
          q.search?.trim() ?? '',
          limit + 1,
          q.offset ?? 0,
          q.type ?? null,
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
          total: String(x.total),
        })),
        more: r.rows.length > limit,
      };
    });
  }

  async get(tenantId: string, id: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const e = (
        await tx.query(
          `SELECT e.id, e.entry_no, e.entry_date::text AS d, e.source_type, e.memo, e.reversal_of_id, ${ENTRY_TYPE} AS journal_type, u.name AS by,
                (SELECT r.id FROM journal_entries r WHERE r.reversal_of_id = e.id) AS reversed_by,
                (SELECT m.id FROM manual_journals m WHERE m.entry_id = e.id) AS journal_id FROM journal_entries e LEFT JOIN users u ON u.id = e.posted_by WHERE e.id=$1`,
          [id],
        )
      ).rows[0];
      if (!e) throw fail('ENTRY_NOT_FOUND', 404, 'Entry not found');
      const l = await tx.query(
        `SELECT l.line_no, a.code, a.name, l.debit, l.credit, l.memo, c.name AS contact
           FROM journal_lines l JOIN accounts a ON a.id = l.account_id LEFT JOIN contacts c ON c.id = l.contact_id AND c.tenant_id = l.tenant_id
          WHERE l.entry_id=$1 ORDER BY l.line_no`,
        [id],
      );
      return {
        id: e.id as string,
        number: Number(e.entry_no),
        date: e.d as string,
        source: e.source_type as string,
        ...typeView(e.journal_type),
        memo: (e.memo as string | null) ?? null,
        postedBy: (e.by as string | null) ?? null,
        journalId: (e.journal_id as string | null) ?? null,
        reversedBy: (e.reversed_by as string | null) ?? null,

        reversible:
          ['manual_journal', 'bank_statement_line'].includes(e.source_type) &&
          !e.reversal_of_id &&
          !e.reversed_by,
        lines: l.rows.map((x) => ({
          code: x.code as string,
          account: x.name as string,
          debit: String(x.debit),
          credit: String(x.credit),
          memo: (x.memo as string | null) ?? null,
          contact: (x.contact as string | null) ?? null,
        })),
      };
    });
  }

  // ------------------------------------------------- manual journals (documents)

  private async docView(tx: Tx, id: string) {
    const j = (
      await tx.query(
        `SELECT m.*, m.entry_date::text AS d, w.state, w.version AS wf_version, w.required_approvals, u.name AS by,
                e.entry_no AS rev_no, e.memo AS rev_memo
           FROM manual_journals m JOIN workflow_instances w ON w.id = m.workflow_id JOIN users u ON u.id = m.created_by
           LEFT JOIN journal_entries e ON e.id = m.reverses_entry_id AND e.tenant_id = m.tenant_id
          WHERE m.id=$1`,
        [id],
      )
    ).rows[0];
    if (!j) throw fail('JOURNAL_NOT_FOUND', 404, 'Journal not found');
    // a reversal shows the mirror of the entry it undoes
    const raw: Array<{ accountId: string; debit?: string; credit?: string; memo?: string }> =
      j.reverses_entry_id
        ? (
            await tx.query(
              `SELECT account_id, debit, credit, memo FROM journal_lines WHERE entry_id=$1 ORDER BY line_no`,
              [j.reverses_entry_id],
            )
          ).rows.map((l) => ({
            accountId: l.account_id as string,
            debit: String(l.credit),
            credit: String(l.debit),
            memo: (l.memo as string | null) ?? undefined,
          }))
        : (j.lines ?? []);
    const accts = new Map(
      (
        await tx.query(`SELECT id, code, name FROM accounts WHERE id = ANY($1::uuid[])`, [
          raw.map((l) => l.accountId),
        ])
      ).rows.map((a) => [a.id as string, a]),
    );
    const lines = raw.map((l) => ({
      accountId: l.accountId,
      code: accts.get(l.accountId)?.code as string,
      account: accts.get(l.accountId)?.name as string,
      debit: l.debit && l.debit !== '0' ? l.debit : '0',
      credit: l.credit && l.credit !== '0' ? l.credit : '0',
      memo: l.memo ?? null,
    }));
    return {
      id: j.id as string,
      number: j.number as string,
      date: j.d as string,
      memo: j.memo as string,
      ...typeView(j.reverses_entry_id ? 'J22' : j.journal_type),
      state: j.state as string,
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
    const live = new Map(
      (
        await tx.query(
          `SELECT id, code, name, is_control FROM accounts WHERE id = ANY($1::uuid[]) AND is_active AND subtype IS DISTINCT FROM 'header'`,
          [ids],
        )
      ).rows.map((x) => [
        x.id as string,
        { label: `${x.code} ${x.name}`, control: x.is_control as boolean },
      ]),
    );
    const lines = i.lines.map((l, n) => {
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
      debits += d;
      credits += c;
      return {
        accountId: l.accountId,
        ...(d > 0n ? { debit: d.toString() } : { credit: c.toString() }),
        ...(l.memo ? { memo: l.memo } : {}),
      };
    });
    if (debits !== credits)
      throw fail('UNBALANCED_ENTRY', 422, `Debits (${debits}) must equal credits (${credits})`);
    return { lines, total: debits };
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
      `INSERT INTO manual_journals (id, tenant_id, number, entry_date, memo, lines, workflow_id, created_by, journal_type) VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9)`,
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
        `UPDATE manual_journals SET entry_date=$2, memo=$3, lines=$4::jsonb, journal_type=$5 WHERE id=$1`,
        [id, i.date, i.memo, JSON.stringify(lines), i.type],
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

  async reverse(a: Actor, entryId: string, i: { date?: string; reason: string }) {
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
      if (!['manual_journal', 'bank_statement_line'].includes(e.source_type))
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

  async postIn(tx: Tx, a: Actor, id: string) {
    const j = (
      await tx.query(
        `SELECT m.*, m.entry_date::text AS d FROM manual_journals m WHERE m.id=$1 FOR UPDATE`,
        [id],
      )
    ).rows[0];
    if (!j) throw fail('JOURNAL_NOT_FOUND', 404, 'Journal not found');
    if (j.entry_id) throw fail('ALREADY_POSTED', 409, 'This journal is already in the books');
    this.checkDate(j.d);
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
      const lines = j.lines as Array<{
        accountId: string;
        debit?: string;
        credit?: string;
        memo?: string;
      }>;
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
}
