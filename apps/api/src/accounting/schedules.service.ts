import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  PROVISION_KINDS,
  SCHEDULE_KINDS,
  type JournalType,
  type ProvisionKind,
  type ScheduleKind,
  type createProvisionSchema,
  type cancelScheduleSchema,
  type changeScheduleSchema,
  type clearAccrualSchema,
  type createScheduleSchema,
  type provisionMovementSchema,
  scheduleMonthlyDates,
  splitScheduleAmounts,
} from '@barakah/contracts';
import type { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { Clock } from '../common/clock.js';
import {
  EntryUndoRegistry,
  freshSource,
  usedSince,
  type UndoEntry,
} from '../core/ledger/entry-undo.js';
import { PostingEngine } from '../core/ledger/posting.engine.js';
import { DomainError } from '../common/domain-error.js';
import { DbService, type Tx } from '../db/db.service.js';
import { membersWithPermission } from '../notifications/recipients.js';
import { PostingExceptionsService } from './posting-exceptions.service.js';
import { PostingRequestsService } from './posting-requests.service.js';
import { bankCodeFor, fail, lagosDate, nextNumber } from './shared.js';
import { formatNaira } from '../notifications/format.js';

interface Actor {
  tenantId: string;
  userId: string;
}

const SCHEDULE_RULES: Record<
  ScheduleKind,
  {
    balanceType: 'asset' | 'liability';
    recognitionType: 'expense' | 'income';
    journalType: JournalType;
    /** On periodic recognition, which side is debited: 'recognition' or 'balance' */
    debitOnRecognise: 'recognition' | 'balance';
    initialAllowed: boolean;
  }
> = {
  prepayment: {
    balanceType: 'asset',
    recognitionType: 'expense',
    journalType: 'J20',
    debitOnRecognise: 'recognition',
    initialAllowed: true,
  },
  deferred_revenue: {
    balanceType: 'liability',
    recognitionType: 'income',
    journalType: 'J47',
    debitOnRecognise: 'balance',
    initialAllowed: true,
  },
  deferred_grant: {
    balanceType: 'liability',
    recognitionType: 'income',
    journalType: 'J49',
    debitOnRecognise: 'balance',
    initialAllowed: true,
  },
  accrued_expense: {
    balanceType: 'liability',
    recognitionType: 'expense',
    journalType: 'J19',
    debitOnRecognise: 'recognition',
    initialAllowed: false,
  },
  accrued_income: {
    balanceType: 'asset',
    recognitionType: 'income',
    journalType: 'J19',
    debitOnRecognise: 'balance',
    initialAllowed: false,
  },
};

/** Automated accounting schedules (prepayments, deferred revenue, accruals, grants) and provisions/warranties. */
@Injectable()
export class SchedulesService {
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(PostingEngine) private readonly posting: PostingEngine,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(Clock) private readonly clock: Clock,
    @Inject(PostingRequestsService) private readonly requests: PostingRequestsService,
    @Inject(PostingExceptionsService) private readonly exceptions: PostingExceptionsService,
    @Inject(EntryUndoRegistry) undo: EntryUndoRegistry,
  ) {
    this.exceptions.handle('schedule_line', async (a, lineId) => {
      const l = await this.db.forTenant(
        a.tenantId,
        async (tx) =>
          (
            await tx.query(`SELECT schedule_id FROM accounting_schedule_lines WHERE id=$1`, [
              lineId,
            ])
          ).rows[0],
      );
      if (!l) throw fail('SCHEDULE_LINE_NOT_FOUND', 404, 'Schedule line not found');
      return this.postLine(a, l.schedule_id as string, lineId);
    });
    undo.handle('accounting_schedule_cancel', { undo: (tx, _a, e) => this.undoCancel(tx, e) });
    undo.handle('accounting_provision', { undo: (tx, _a, e) => this.undoProvision(tx, e) });
    this.requests.handle('provision', (tx, a, i: z.infer<typeof createProvisionSchema>) =>
      this.createProvisionIn(tx, a, i),
    );
    this.requests.handle(
      'provision_movement',
      (tx, a, p: { id: string; input: z.infer<typeof provisionMovementSchema> }) =>
        this.recordProvisionMovementIn(tx, a, p.id, p.input),
    );
  }

  private async resolveActiveAccount(
    tx: Tx,
    accountId: string,
    expectedTypes: Array<'asset' | 'liability' | 'equity' | 'income' | 'expense'>,
    label: string,
  ) {
    const r = (
      await tx.query(
        `SELECT id, code, name, type, is_active, COALESCE((flags->>'header')::boolean, false) AS is_header
           FROM accounts WHERE id = $1`,
        [accountId],
      )
    ).rows[0];
    if (!r || !r.is_active || r.is_header || !expectedTypes.includes(r.type)) {
      throw fail(
        'INVALID_ACCOUNT',
        422,
        `${label} must be an active ${expectedTypes.join(' or ')} account`,
      );
    }
    return r as { id: string; code: string; name: string; type: string };
  }

  private async resolveBankAccount(tx: Tx, bankAccountId?: string) {
    const bankCode = await bankCodeFor(tx, 'bank_transfer', bankAccountId);
    const bankAcc = bankCode
      ? (await tx.query(`SELECT id, code FROM accounts WHERE code = $1`, [bankCode])).rows[0]
      : (
          await tx.query(
            `SELECT a.id, a.code FROM account_mappings m
               JOIN accounts a ON a.id = m.account_id AND a.tenant_id = m.tenant_id
              WHERE m.key = 'BANK_DEFAULT'`,
          )
        ).rows[0];
    if (!bankAcc) throw fail('BANK_ACCOUNT_MISSING', 422, 'No bank account found');
    return bankAcc as { id: string; code: string };
  }

  overview(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const schedules = (
        await tx.query(
          `SELECT s.*, s.start_date::text AS start_d, s.end_date::text AS end_d, s.cancelled_on::text AS cancelled_d,
                  au.name AS auto_name,
                  ba.code AS balance_code, ba.name AS balance_name,
                  ra.code AS rec_code, ra.name AS rec_name
             FROM accounting_schedules s
             JOIN accounts ba ON ba.id = s.balance_account_id AND ba.tenant_id = s.tenant_id
             JOIN accounts ra ON ra.id = s.recognition_account_id AND ra.tenant_id = s.tenant_id
             LEFT JOIN users au ON au.id = s.auto_post_by
            ORDER BY s.status ASC, s.start_date DESC, s.created_at DESC
            LIMIT 100`,
        )
      ).rows;

      const schedIds = schedules.map((s) => s.id as string);
      const lines = schedIds.length
        ? (
            await tx.query(
              `SELECT l.*, l.due_date::text AS due_d
                 FROM accounting_schedule_lines l
                WHERE l.schedule_id = ANY($1::uuid[])
                ORDER BY l.period_index ASC`,
              [schedIds],
            )
          ).rows
        : [];
      const linesBySched = new Map<string, Array<Record<string, unknown>>>();
      for (const l of lines) {
        const sid = l.schedule_id as string;
        const arr = linesBySched.get(sid) ?? [];
        arr.push(l);
        linesBySched.set(sid, arr);
      }

      const provisions = (
        await tx.query(
          `SELECT p.*, p.recognition_date::text AS rec_d,
                  pa.code AS prov_code, pa.name AS prov_name,
                  ea.code AS exp_code, ea.name AS exp_name
             FROM accounting_provisions p
             JOIN accounts pa ON pa.id = p.provision_account_id AND pa.tenant_id = p.tenant_id
             JOIN accounts ea ON ea.id = p.expense_account_id AND ea.tenant_id = p.tenant_id
            ORDER BY p.status ASC, p.recognition_date DESC, p.created_at DESC
            LIMIT 100`,
        )
      ).rows;

      const provIds = provisions.map((p) => p.id as string);
      const movements = provIds.length
        ? (
            await tx.query(
              `SELECT m.*, m.movement_date::text AS mov_d, oa.code AS offset_code, oa.name AS offset_name
                 FROM accounting_provision_movements m
                 JOIN accounts oa ON oa.id = m.offset_account_id AND oa.tenant_id = m.tenant_id
                WHERE m.provision_id = ANY($1::uuid[])
                ORDER BY m.movement_date DESC, m.created_at DESC`,
              [provIds],
            )
          ).rows
        : [];
      const movsByProv = new Map<string, Array<Record<string, unknown>>>();
      for (const m of movements) {
        const pid = m.provision_id as string;
        const arr = movsByProv.get(pid) ?? [];
        arr.push(m);
        movsByProv.set(pid, arr);
      }

      return {
        schedules: schedules.map((s) => {
          const total = BigInt(s.total_kobo);
          const recognised = BigInt(s.recognised_kobo);
          const remaining = total > recognised ? total - recognised : 0n;
          const kind = s.kind as ScheduleKind;
          return {
            id: s.id as string,
            number: s.number as string,
            kind,
            kindLabel: SCHEDULE_KINDS[kind],
            title: s.title as string,
            balanceAccountCode: s.balance_code as string,
            balanceAccountName: s.balance_name as string,
            recognitionAccountCode: s.rec_code as string,
            recognitionAccountName: s.rec_name as string,
            totalKobo: total.toString(),
            recognisedKobo: recognised.toString(),
            remainingKobo: remaining.toString(),
            startDate: s.start_d as string,
            endDate: s.end_d as string,
            periods: Number(s.periods),
            status: s.status as 'active' | 'completed' | 'cancelled',
            initialEntryId: (s.initial_entry_id as string | null) ?? null,
            notes: (s.notes as string | null) ?? null,
            postsItself: s.auto_post_by !== null,
            allowedBy: (s.auto_name as string | null) ?? null,
            cancelledOn: (s.cancelled_d as string | null) ?? null,
            cancelReason: (s.cancel_reason as string | null) ?? null,
            /** an accrual has no money in or out to give back */
            mayRefund: SCHEDULE_RULES[kind].initialAllowed,
            lines: (linesBySched.get(s.id as string) ?? []).map((l) => ({
              id: l.id as string,
              periodIndex: Number(l.period_index),
              dueDate: l.due_d as string,
              amountKobo: String(l.amount_kobo),
              // periods left when the schedule was cancelled will never post
              status: (s.status === 'cancelled' && l.status === 'pending'
                ? 'cancelled'
                : l.status) as 'pending' | 'posted' | 'reversed' | 'cancelled',
              entryId: (l.entry_id as string | null) ?? null,
            })),
          };
        }),
        provisions: provisions.map((p) => {
          const kind = p.kind as ProvisionKind;
          return {
            id: p.id as string,
            number: p.number as string,
            kind,
            kindLabel: PROVISION_KINDS[kind],
            title: p.title as string,
            provisionAccountCode: p.prov_code as string,
            provisionAccountName: p.prov_name as string,
            expenseAccountCode: p.exp_code as string,
            expenseAccountName: p.exp_name as string,
            initialKobo: String(p.initial_kobo),
            carryingKobo: String(p.carrying_kobo),
            recognitionDate: p.rec_d as string,
            status: p.status as 'open' | 'settled' | 'released',
            notes: (p.notes as string | null) ?? null,
            movements: (movsByProv.get(p.id as string) ?? []).map((m) => ({
              id: m.id as string,
              kind: m.kind as 'recognise' | 'increase' | 'utilise' | 'release',
              date: m.mov_d as string,
              amountKobo: String(m.amount_kobo),
              offsetAccountCode: m.offset_code as string,
              offsetAccountName: m.offset_name as string,
              description: m.description as string,
              entryId: m.entry_id as string,
            })),
          };
        }),
      };
    });
  }

  async createSchedule(a: Actor, input: z.infer<typeof createScheduleSchema>) {
    const id = await this.db.forTenant(a.tenantId, async (tx) => {
      const rule = SCHEDULE_RULES[input.kind];
      const balAcc = await this.resolveActiveAccount(
        tx,
        input.balanceAccountId,
        [rule.balanceType],
        'Balance sheet account',
      );
      await this.resolveActiveAccount(
        tx,
        input.recognitionAccountId,
        [rule.recognitionType],
        'Recognition account',
      );

      if (input.postByItself) await this.mayAllow(tx, a.userId);
      const schedId = randomUUID();
      const number = await nextNumber(tx, a.tenantId, 'accounting_schedule', 'SCH-');
      const total = BigInt(input.totalKobo);
      const amounts = splitScheduleAmounts(total, input.periods);
      const dates = scheduleMonthlyDates(input.startDate, input.periods);
      const endDate = dates[dates.length - 1]!;

      let initialEntryId: string | null = null;
      if (input.postInitial) {
        if (!rule.initialAllowed) {
          throw fail(
            'INITIAL_NOT_ALLOWED',
            422,
            `An initial bank posting is not used for ${SCHEDULE_KINDS[input.kind]}`,
          );
        }
        const bank = await this.resolveBankAccount(tx, input.bankAccountId);
        const initDate = input.initialDate ?? input.startDate;
        const lines =
          rule.balanceType === 'asset'
            ? [
                { accountCode: balAcc.code, debit: total },
                { accountCode: bank.code, credit: total },
              ]
            : [
                { accountCode: bank.code, debit: total },
                { accountCode: balAcc.code, credit: total },
              ];
        const entry = await this.posting.post(tx, a.tenantId, {
          entryDate: initDate,
          sourceType: 'accounting_schedule_init',
          sourceId: schedId,
          currency: 'NGN',
          memo: `${SCHEDULE_KINDS[input.kind]} ${number}: ${input.title}`,
          postedBy: a.userId,
          journalType: rule.journalType,
          lines,
        });
        initialEntryId = entry.id;
      }

      await tx.query(
        `INSERT INTO accounting_schedules
           (id, tenant_id, number, kind, title, contact_id, balance_account_id, recognition_account_id,
            total_kobo, start_date, end_date, periods, initial_entry_id, notes, created_by, auto_post_by, auto_post_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
        [
          schedId,
          a.tenantId,
          number,
          input.kind,
          input.title,
          input.contactId ?? null,
          input.balanceAccountId,
          input.recognitionAccountId,
          total.toString(),
          input.startDate,
          endDate,
          input.periods,
          initialEntryId,
          input.notes ?? null,
          a.userId,
          input.postByItself ? a.userId : null,
          input.postByItself ? this.clock.now().toISOString() : null,
        ],
      );

      for (let i = 0; i < input.periods; i++) {
        await tx.query(
          `INSERT INTO accounting_schedule_lines
             (id, tenant_id, schedule_id, period_index, due_date, amount_kobo)
           VALUES ($1,$2,$3,$4,$5,$6)`,
          [randomUUID(), a.tenantId, schedId, i + 1, dates[i]!, amounts[i]!.toString()],
        );
      }

      await this.audit.record(tx, {
        module: 'accounting',
        action: 'schedule_created',
        category: 'financial',
        entityType: 'accounting_schedule',
        entityId: schedId,
        summary: `${SCHEDULE_KINDS[input.kind]} schedule ${number}: ${input.title}`,
        changes: { totalKobo: { from: null, to: total.toString() } },
      });

      return schedId;
    });
    const list = await this.overview(a.tenantId);
    return list.schedules.find((s) => s.id === id)!;
  }

  private async postLineInTx(tx: Tx, a: Actor, scheduleId: string, lineId: string) {
    const row = (
      await tx.query(
        `SELECT l.*, l.due_date::text AS due_d,
                s.number, s.kind, s.title, s.total_kobo, s.recognised_kobo, s.status AS sched_status,
                ba.code AS balance_code, ra.code AS rec_code
           FROM accounting_schedule_lines l
           JOIN accounting_schedules s ON s.id = l.schedule_id AND s.tenant_id = l.tenant_id
           JOIN accounts ba ON ba.id = s.balance_account_id AND ba.tenant_id = s.tenant_id
           JOIN accounts ra ON ra.id = s.recognition_account_id AND ra.tenant_id = s.tenant_id
          WHERE l.id = $1 AND l.schedule_id = $2
          FOR UPDATE OF l, s`,
        [lineId, scheduleId],
      )
    ).rows[0];
    if (!row) throw fail('SCHEDULE_LINE_NOT_FOUND', 404, 'Schedule line not found');
    if (row.sched_status === 'cancelled') {
      throw fail('SCHEDULE_CANCELLED', 409, 'This schedule has been cancelled');
    }
    if (row.status !== 'pending') {
      throw fail('LINE_ALREADY_POSTED', 409, `Period ${row.period_index} is already ${row.status}`);
    }

    const kind = row.kind as ScheduleKind;
    const rule = SCHEDULE_RULES[kind];
    const amount = BigInt(row.amount_kobo);
    const debitCode =
      rule.debitOnRecognise === 'recognition'
        ? (row.rec_code as string)
        : (row.balance_code as string);
    const creditCode =
      rule.debitOnRecognise === 'recognition'
        ? (row.balance_code as string)
        : (row.rec_code as string);

    const entry = await this.posting.post(tx, a.tenantId, {
      entryDate: row.due_d as string,
      sourceType: 'accounting_schedule_line',
      sourceId: lineId,
      currency: 'NGN',
      memo: `${row.number} period ${row.period_index}: ${row.title}`,
      postedBy: a.userId,
      journalType: rule.journalType,
      lines: [
        { accountCode: debitCode, debit: amount },
        { accountCode: creditCode, credit: amount },
      ],
    });

    await tx.query(
      `UPDATE accounting_schedule_lines
          SET status = 'posted', entry_id = $2, posted_at = now(), posted_by = $3
        WHERE id = $1`,
      [lineId, entry.id, a.userId],
    );

    const nextRecognised = BigInt(row.recognised_kobo) + amount;
    const completed = nextRecognised >= BigInt(row.total_kobo);
    await tx.query(
      `UPDATE accounting_schedules
          SET recognised_kobo = $2,
              status = CASE WHEN $3 THEN 'completed' ELSE status END,
              updated_at = now()
        WHERE id = $1`,
      [scheduleId, nextRecognised.toString(), completed],
    );
    await this.exceptions.clear(tx, 'schedule_line', lineId, a.userId);

    return {
      lineId,
      scheduleId,
      periodIndex: Number(row.period_index),
      amountKobo: amount.toString(),
      entryId: entry.id,
    };
  }

  postLine(a: Actor, scheduleId: string, lineId: string) {
    return this.db.forTenant(a.tenantId, (tx) => this.postLineInTx(tx, a, scheduleId, lineId));
  }

  runDue(a: Actor, upTo?: string) {
    const cutoff = upTo ?? lagosDate(this.clock.now());
    return this.db.forTenant(a.tenantId, async (tx) => {
      const due = (
        await tx.query(
          `SELECT l.id, l.schedule_id
             FROM accounting_schedule_lines l
             JOIN accounting_schedules s ON s.id = l.schedule_id AND s.tenant_id = l.tenant_id
            WHERE l.status = 'pending' AND s.status = 'active' AND l.due_date <= $1::date
            ORDER BY l.due_date ASC, l.period_index ASC`,
          [cutoff],
        )
      ).rows;
      const posted: Array<{ lineId: string; scheduleId: string; entryId: string }> = [];
      for (const d of due) {
        const res = await this.postLineInTx(tx, a, d.schedule_id as string, d.id as string);
        posted.push({ lineId: res.lineId, scheduleId: res.scheduleId, entryId: res.entryId });
      }
      return { upTo: cutoff, count: posted.length, posted };
    });
  }

  // ------------------------------------------------------------------ posting by itself, changing and cancelling

  private async mayAllow(tx: Tx, userId: string) {
    const able = await membersWithPermission(tx, 'accounting:journal:approve');
    if (!able.some((m) => m.userId === userId))
      throw fail('FORBIDDEN', 403, 'Someone who may approve journals has to allow this');
  }

  private async lockSchedule(tx: Tx, id: string) {
    const s = (
      await tx.query(
        `SELECT s.*, ba.code AS balance_code, ra.code AS rec_code,
                (SELECT MAX(l.due_date)::text FROM accounting_schedule_lines l WHERE l.schedule_id = s.id AND l.status = 'posted') AS last_posted
           FROM accounting_schedules s
           JOIN accounts ba ON ba.id = s.balance_account_id AND ba.tenant_id = s.tenant_id
           JOIN accounts ra ON ra.id = s.recognition_account_id AND ra.tenant_id = s.tenant_id
          WHERE s.id = $1 FOR UPDATE OF s`,
        [id],
      )
    ).rows[0];
    if (!s) throw fail('SCHEDULE_NOT_FOUND', 404, 'Schedule not found');
    if (s.status === 'cancelled')
      throw fail('SCHEDULE_CANCELLED', 409, 'This schedule has been cancelled');
    return s;
  }

  private log(tx: Tx, id: string, action: string, summary: string) {
    return this.audit.record(tx, {
      module: 'accounting',
      action: `schedule_${action}`,
      category: 'financial',
      entityType: 'accounting_schedule',
      entityId: id,
      summary,
    });
  }

  private async one(tenantId: string, id: string) {
    return (await this.overview(tenantId)).schedules.find((s) => s.id === id)!;
  }

  /** Whether the due periods post without being asked for. It is the approval of the one who allows it. */
  async setAuto(a: Actor, id: string, allow: boolean) {
    await this.db.forTenant(a.tenantId, async (tx) => {
      const s = await this.lockSchedule(tx, id);
      if (allow) await this.mayAllow(tx, a.userId);
      await tx.query(
        `UPDATE accounting_schedules SET auto_post_by=$2, auto_post_at=$3, updated_at=now() WHERE id=$1`,
        [id, allow ? a.userId : null, allow ? this.clock.now().toISOString() : null],
      );
      await this.log(
        tx,
        id,
        allow ? 'allowed' : 'review_required',
        `Schedule ${s.number} ${allow ? 'may post by itself' : 'needs a person to post each period'}`,
      );
    });
    return this.one(a.tenantId, id);
  }

  /** Posts what is due on the schedules that may post by themselves. What cannot be posted goes to the exceptions list. */
  async postDueByItself(tenantId: string) {
    const due = (
      await this.db.forTenantJob(tenantId, (tx) =>
        tx.query(
          `SELECT l.id, l.schedule_id, l.period_index, l.amount_kobo, s.number, s.title, s.auto_post_by
             FROM accounting_schedule_lines l
             JOIN accounting_schedules s ON s.id = l.schedule_id AND s.tenant_id = l.tenant_id
            WHERE l.status = 'pending' AND s.status = 'active' AND s.auto_post_by IS NOT NULL AND l.due_date <= $1::date
            ORDER BY s.id, l.period_index`,
          [lagosDate(this.clock.now())],
        ),
      )
    ).rows;
    const out = { posted: 0, failed: 0 };
    const stuck = new Set<string>();
    for (const d of due) {
      // the periods after one that will not post wait for it
      if (stuck.has(d.schedule_id)) continue;
      const by = { tenantId, userId: d.auto_post_by as string };
      try {
        await this.db.forTenantJob(tenantId, async (tx) => {
          await this.mayAllow(tx, by.userId);
          await this.postLineInTx(tx, by, d.schedule_id, d.id);
        });
        out.posted++;
      } catch (e) {
        if (!(e instanceof DomainError)) throw e;
        stuck.add(d.schedule_id);
        out.failed++;
        await this.db.forTenantJob(tenantId, (tx) =>
          this.exceptions.report(tx, tenantId, {
            source: 'schedule_line',
            sourceId: d.id as string,
            title: `${d.number} period ${d.period_index}: ${d.title}`,
            reason: e.message,
            amount: BigInt(d.amount_kobo),
          }),
        );
      }
    }
    return out;
  }

  private async clearPending(tx: Tx, scheduleId: string, by: string) {
    const r = await tx.query(
      `SELECT id FROM accounting_schedule_lines WHERE schedule_id=$1 AND status='pending'`,
      [scheduleId],
    );
    for (const l of r.rows) await this.exceptions.clear(tx, 'schedule_line', l.id, by);
  }

  /** Ends a schedule early: money back where there is any, and the rest is cost or income on that day. */
  async cancelSchedule(a: Actor, id: string, i: z.infer<typeof cancelScheduleSchema>) {
    await this.db.forTenant(a.tenantId, async (tx) => {
      const s = await this.lockSchedule(tx, id);
      const rule = SCHEDULE_RULES[s.kind as ScheduleKind];
      const left = BigInt(s.total_kobo) - BigInt(s.recognised_kobo);
      if (left <= 0n)
        throw fail(
          'SCHEDULE_COMPLETED',
          409,
          'Every period is posted, so nothing is left to cancel',
        );
      if (s.last_posted && i.date < s.last_posted)
        throw fail('INVALID_DATE', 422, `A period dated ${s.last_posted} is already posted`);
      const refund = BigInt(i.refundKobo ?? '0');
      if (refund > 0n && !rule.initialAllowed)
        throw fail('REFUND_NOT_ALLOWED', 422, 'An accrual has no payment to give back');
      if (refund > left)
        throw fail('MORE_THAN_LEFT', 422, `Only ${formatNaira(left)} is left on this schedule`);
      let entryId: string | null = null;
      // an accrual has recorded only what has already happened, so stopping it needs no entry
      if (rule.initialAllowed) {
        const asset = rule.balanceType === 'asset';
        const side = (amount: bigint, debit: boolean) =>
          debit ? { debit: amount } : { credit: amount };
        const entry = await this.posting.post(tx, a.tenantId, {
          entryDate: i.date,
          sourceType: 'accounting_schedule_cancel',
          sourceId: await freshSource(tx, 'accounting_schedule_cancel', id),
          currency: 'NGN',
          memo: `${s.number} ended early: ${i.reason}`,
          postedBy: a.userId,
          journalType: rule.journalType,
          lines: [
            ...(refund > 0n
              ? [
                  {
                    accountCode: (await this.resolveBankAccount(tx, i.bankAccountId)).code,
                    ...side(refund, asset),
                  },
                ]
              : []),
            ...(left > refund
              ? [{ accountCode: s.rec_code as string, ...side(left - refund, asset) }]
              : []),
            { accountCode: s.balance_code as string, ...side(left, !asset) },
          ],
        });
        entryId = entry.id;
      }
      await this.clearPending(tx, id, a.userId);
      await tx.query(
        `UPDATE accounting_schedules SET status='cancelled', cancelled_on=$2, cancel_reason=$3, cancel_entry_id=$4, updated_at=now() WHERE id=$1`,
        [id, i.date, i.reason, entryId],
      );
      await this.log(tx, id, 'cancelled', `Schedule ${s.number} ended early: ${i.reason}`);
    });
    return this.one(a.tenantId, id);
  }

  private async undoCancel(tx: Tx, e: UndoEntry) {
    await tx.query(
      `UPDATE accounting_schedules SET status='active', cancelled_on=NULL, cancel_reason=NULL, cancel_entry_id=NULL, updated_at=now() WHERE cancel_entry_id=$1`,
      [e.id],
    );
    return {};
  }

  /** Spreads what is left over new months. Periods already posted stay as they are. */
  async changeSchedule(a: Actor, id: string, i: z.infer<typeof changeScheduleSchema>) {
    await this.db.forTenant(a.tenantId, async (tx) => {
      const s = await this.lockSchedule(tx, id);
      if (i.totalKobo && s.initial_entry_id)
        throw fail(
          'TOTAL_IS_PAID',
          409,
          'The total was recorded with the opening payment. End this schedule and start another for a new amount',
        );
      const total = BigInt(i.totalKobo ?? s.total_kobo);
      const left = total - BigInt(s.recognised_kobo);
      if (left <= 0n)
        throw fail(
          'NOTHING_LEFT',
          422,
          `${formatNaira(BigInt(s.recognised_kobo))} is already posted, so nothing is left to spread`,
        );
      if (s.last_posted && i.startDate <= s.last_posted)
        throw fail('INVALID_DATE', 422, `Choose a day after ${s.last_posted}, the last one posted`);
      await this.clearPending(tx, id, a.userId);
      await tx.query(
        `UPDATE accounting_schedule_lines SET status='cancelled' WHERE schedule_id=$1 AND status='pending'`,
        [id],
      );
      const done = (
        await tx.query(
          `SELECT COALESCE(MAX(period_index),0) AS last, COUNT(*) FILTER (WHERE status='posted') AS posted FROM accounting_schedule_lines WHERE schedule_id=$1`,
          [id],
        )
      ).rows[0];
      const periods = Number(done.posted) + i.periods;
      if (periods > 120)
        throw fail('TOO_MANY_PERIODS', 422, 'A schedule can have 120 periods at most');
      const dates = scheduleMonthlyDates(i.startDate, i.periods);
      const amounts = splitScheduleAmounts(left, i.periods);
      for (let n = 0; n < i.periods; n++)
        await tx.query(
          `INSERT INTO accounting_schedule_lines (id, tenant_id, schedule_id, period_index, due_date, amount_kobo) VALUES ($1,$2,$3,$4,$5,$6)`,
          [
            randomUUID(),
            a.tenantId,
            id,
            Number(done.last) + n + 1,
            dates[n]!,
            amounts[n]!.toString(),
          ],
        );
      await tx.query(
        `UPDATE accounting_schedules SET total_kobo=$2, periods=$3, end_date=$4, status='active', updated_at=now() WHERE id=$1`,
        [id, total.toString(), periods, dates[dates.length - 1]!],
      );
      await this.log(
        tx,
        id,
        'changed',
        `Schedule ${s.number}: ${formatNaira(left)} spread over ${i.periods} months from ${i.startDate} (${i.reason})`,
      );
    });
    return this.one(a.tenantId, id);
  }

  reverseLine(a: Actor, scheduleId: string, lineId: string, reason: string) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const row = (
        await tx.query(
          `SELECT l.*, s.number, s.recognised_kobo
             FROM accounting_schedule_lines l
             JOIN accounting_schedules s ON s.id = l.schedule_id AND s.tenant_id = l.tenant_id
            WHERE l.id = $1 AND l.schedule_id = $2
            FOR UPDATE OF l, s`,
          [lineId, scheduleId],
        )
      ).rows[0];
      if (!row) throw fail('SCHEDULE_LINE_NOT_FOUND', 404, 'Schedule line not found');
      if (row.status !== 'posted' || !row.entry_id) {
        throw fail('LINE_NOT_POSTED', 409, 'Only a posted schedule line can be reversed');
      }

      const rev = await this.posting.reverse(tx, a.tenantId, row.entry_id as string, {
        entryDate: lagosDate(this.clock.now()),
        memo: `Reversal of ${row.number} period ${row.period_index}: ${reason}`,
        postedBy: a.userId,
      });

      await tx.query(
        `UPDATE accounting_schedule_lines
            SET status = 'reversed', reversal_entry_id = $2, reversal_reason = $3
          WHERE id = $1`,
        [lineId, rev.id, reason],
      );

      const amount = BigInt(row.amount_kobo);
      const nextRecognised =
        BigInt(row.recognised_kobo) > amount ? BigInt(row.recognised_kobo) - amount : 0n;
      await tx.query(
        `UPDATE accounting_schedules
            SET recognised_kobo = $2, status = 'active', updated_at = now()
          WHERE id = $1`,
        [scheduleId, nextRecognised.toString()],
      );

      return { lineId, status: 'reversed' as const, reversalEntryId: rev.id };
    });
  }

  // ------------------------------------------------------------------ provisions & warranties (AT58)

  async createProvision(a: Actor, input: z.infer<typeof createProvisionSchema>) {
    const r = await this.requests.submit<{ id: string }>(a, 'provision', input, {
      title: input.title,
      amount: BigInt(input.amountKobo),
    });
    if ('requestId' in r) return r;
    const list = await this.overview(a.tenantId);
    return list.provisions.find((p) => p.id === r.id)!;
  }

  private async createProvisionIn(
    tx: Tx,
    a: Actor,
    input: z.infer<typeof createProvisionSchema>,
  ): Promise<{ id: string }> {
    const provAcc = await this.resolveActiveAccount(
      tx,
      input.provisionAccountId,
      ['liability'],
      'Provision liability account',
    );
    const expAcc = await this.resolveActiveAccount(
      tx,
      input.expenseAccountId,
      ['expense'],
      'Provision expense account',
    );

    const provId = randomUUID();
    const movId = randomUUID();
    const number = await nextNumber(tx, a.tenantId, 'accounting_provision', 'PRV-');
    const amount = BigInt(input.amountKobo);

    const entry = await this.posting.post(tx, a.tenantId, {
      entryDate: input.date,
      sourceType: 'accounting_provision',
      sourceId: movId,
      currency: 'NGN',
      memo: `${PROVISION_KINDS[input.kind]} ${number}: ${input.title}`,
      postedBy: a.userId,
      journalType: 'J44',
      lines: [
        { accountCode: expAcc.code, debit: amount },
        { accountCode: provAcc.code, credit: amount },
      ],
    });

    await tx.query(
      `INSERT INTO accounting_provisions
           (id, tenant_id, number, kind, title, provision_account_id, expense_account_id,
            initial_kobo, carrying_kobo, recognition_date, notes, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8,$9,$10,$11)`,
      [
        provId,
        a.tenantId,
        number,
        input.kind,
        input.title,
        provAcc.id,
        expAcc.id,
        amount.toString(),
        input.date,
        input.notes ?? null,
        a.userId,
      ],
    );

    await tx.query(
      `INSERT INTO accounting_provision_movements
           (id, tenant_id, provision_id, kind, movement_date, amount_kobo, offset_account_id, description, entry_id, created_by)
         VALUES ($1,$2,$3,'recognise',$4,$5,$6,$7,$8,$9)`,
      [
        movId,
        a.tenantId,
        provId,
        input.date,
        amount.toString(),
        expAcc.id,
        `Initial recognition: ${input.title}`,
        entry.id,
        a.userId,
      ],
    );

    await this.audit.record(tx, {
      module: 'accounting',
      action: 'provision_recognised',
      category: 'financial',
      entityType: 'accounting_provision',
      entityId: provId,
      summary: `${PROVISION_KINDS[input.kind]} ${number} recognised`,
      changes: { amountKobo: { from: null, to: amount.toString() } },
    });

    return { id: provId };
  }

  recordProvisionMovement(
    a: Actor,
    provisionId: string,
    input: z.infer<typeof provisionMovementSchema>,
  ) {
    return this.requests.submit(
      a,
      'provision_movement',
      { id: provisionId, input },
      { title: input.description, amount: BigInt(input.amountKobo) },
    );
  }

  private async recordProvisionMovementIn(
    tx: Tx,
    a: Actor,
    provisionId: string,
    input: z.infer<typeof provisionMovementSchema>,
  ) {
    const p = (
      await tx.query(
        `SELECT p.*, pa.code AS prov_code, ea.code AS exp_code
             FROM accounting_provisions p
             JOIN accounts pa ON pa.id = p.provision_account_id AND pa.tenant_id = p.tenant_id
             JOIN accounts ea ON ea.id = p.expense_account_id AND ea.tenant_id = p.tenant_id
            WHERE p.id = $1 FOR UPDATE OF p`,
        [provisionId],
      )
    ).rows[0];
    if (!p) throw fail('PROVISION_NOT_FOUND', 404, 'Provision not found');
    if (p.status === 'reversed')
      throw fail('PROVISION_REVERSED', 409, `${p.number} was reversed. Record a new provision`);

    const amount = BigInt(input.amountKobo);
    const carrying = BigInt(p.carrying_kobo);
    if ((input.kind === 'utilise' || input.kind === 'release') && amount > carrying) {
      throw fail(
        'EXCEEDS_PROVISION_BALANCE',
        409,
        `Amount exceeds remaining provision carrying balance of ${formatNaira(carrying)}`,
      );
    }

    const movId = randomUUID();
    let offsetAccountId: string;
    let lines: Array<{ accountCode: string; debit?: bigint; credit?: bigint }>;
    let nextCarrying = carrying;
    let nextStatus = p.status as 'open' | 'settled' | 'released';

    if (input.kind === 'increase') {
      offsetAccountId = p.expense_account_id as string;
      lines = [
        { accountCode: p.exp_code as string, debit: amount },
        { accountCode: p.prov_code as string, credit: amount },
      ];
      nextCarrying = carrying + amount;
      nextStatus = 'open';
    } else if (input.kind === 'utilise') {
      const offset = input.offsetAccountId
        ? await this.resolveActiveAccount(
            tx,
            input.offsetAccountId,
            ['asset', 'liability'],
            'Settlement account',
          )
        : await this.resolveBankAccount(tx, input.bankAccountId);
      offsetAccountId = offset.id;
      lines = [
        { accountCode: p.prov_code as string, debit: amount },
        { accountCode: offset.code, credit: amount },
      ];
      nextCarrying = carrying - amount;
      if (nextCarrying === 0n) nextStatus = 'settled';
    } else {
      // release unused provision back to expense reversal
      offsetAccountId = p.expense_account_id as string;
      lines = [
        { accountCode: p.prov_code as string, debit: amount },
        { accountCode: p.exp_code as string, credit: amount },
      ];
      nextCarrying = carrying - amount;
      if (nextCarrying === 0n) nextStatus = 'released';
    }

    const entry = await this.posting.post(tx, a.tenantId, {
      entryDate: input.date,
      sourceType: 'accounting_provision',
      sourceId: movId,
      currency: 'NGN',
      memo: `${p.number} (${input.kind}): ${input.description}`,
      postedBy: a.userId,
      journalType: 'J44',
      lines,
    });

    await tx.query(
      `INSERT INTO accounting_provision_movements
           (id, tenant_id, provision_id, kind, movement_date, amount_kobo, offset_account_id, description, entry_id, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [
        movId,
        a.tenantId,
        provisionId,
        input.kind,
        input.date,
        amount.toString(),
        offsetAccountId,
        input.description,
        entry.id,
        a.userId,
      ],
    );

    await tx.query(
      `UPDATE accounting_provisions
            SET carrying_kobo = $2, status = $3, updated_at = now()
          WHERE id = $1`,
      [provisionId, nextCarrying.toString(), nextStatus],
    );

    await this.audit.record(tx, {
      module: 'accounting',
      action: `provision_${input.kind}`,
      category: 'financial',
      entityType: 'accounting_provision',
      entityId: provisionId,
      summary: `Provision ${p.number} ${input.kind}: ${input.description}`,
      changes: { carryingKobo: { from: carrying.toString(), to: nextCarrying.toString() } },
    });

    return {
      movementId: movId,
      provisionId,
      kind: input.kind,
      carryingKobo: nextCarrying.toString(),
      status: nextStatus,
      entryId: entry.id,
    };
  }

  private async undoProvision(tx: Tx, e: UndoEntry) {
    const m = (
      await tx.query(
        `UPDATE accounting_provision_movements SET reversed_at = now() WHERE entry_id = $1 AND reversed_at IS NULL
         RETURNING provision_id, kind, amount_kobo`,
        [e.id],
      )
    ).rows[0];
    if (!m) throw fail('ALREADY_REVERSED', 409, 'This entry has already been reversed');
    const p = (
      await tx.query(`SELECT * FROM accounting_provisions WHERE id = $1 FOR UPDATE`, [
        m.provision_id,
      ])
    ).rows[0]!;
    if (m.kind === 'recognise') {
      const later = await tx.query(
        `SELECT 1 FROM accounting_provision_movements WHERE provision_id = $1 AND reversed_at IS NULL LIMIT 1`,
        [m.provision_id],
      );
      if (later.rowCount)
        throw usedSince(`Reverse the later changes to ${p.number} first, then the provision`);
    }
    const amount = BigInt(m.amount_kobo);
    const added = m.kind === 'recognise' || m.kind === 'increase';
    const next = BigInt(p.carrying_kobo) + (added ? -amount : amount);
    if (next < 0n)
      throw usedSince(`More of ${p.number} has been used or released than would be left`);
    // what is left decides: a provision with nothing in it was settled or released by its last change
    await tx.query(
      `UPDATE accounting_provisions
          SET carrying_kobo = $2::bigint, updated_at = now(),
              status = CASE WHEN $3 THEN 'reversed' WHEN $2::bigint > 0 THEN 'open' ELSE COALESCE((
                SELECT CASE WHEN x.kind = 'release' THEN 'released' ELSE 'settled' END FROM accounting_provision_movements x
                 WHERE x.provision_id = $1 AND x.reversed_at IS NULL AND x.kind IN ('utilise', 'release') ORDER BY x.created_at DESC LIMIT 1), 'open') END
        WHERE id = $1`,
      [m.provision_id, next.toString(), m.kind === 'recognise'],
    );
    return {};
  }

  /** TX054 (Accrued income -> AR) & TX052 (Accrued expense -> AP) clearing without double income/expense. */
  clearAccrual(a: Actor, scheduleId: string, input: z.infer<typeof clearAccrualSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const s = (
        await tx.query(
          `SELECT s.*, ba.code AS balance_code
             FROM accounting_schedules s
             JOIN accounts ba ON ba.id = s.balance_account_id AND ba.tenant_id = s.tenant_id
            WHERE s.id = $1 FOR UPDATE`,
          [scheduleId],
        )
      ).rows[0];
      if (!s) throw fail('SCHEDULE_NOT_FOUND', 404, 'Schedule not found');
      if (s.kind !== 'accrued_income' && s.kind !== 'accrued_expense') {
        throw fail(
          'NOT_AN_ACCRUAL',
          422,
          'Only accrued income and accrued expense schedules can be cleared to AR/AP',
        );
      }

      const amt = BigInt(input.amountKobo);
      const isIncome = s.kind === 'accrued_income';
      const clearId = randomUUID();
      const entry = await this.posting.post(tx, a.tenantId, {
        entryDate: input.date,
        sourceType: isIncome ? 'accrued_income_clear' : 'accrued_expense_clear',
        sourceId: clearId,
        currency: 'NGN',
        memo: `Clear ${s.number} (${input.reference})${input.notes ? ` — ${input.notes}` : ''}`,
        postedBy: a.userId,
        journalType: 'J19',
        lines: isIncome
          ? [
              { accountKey: 'AR_CONTROL', debit: amt, contactId: input.contactId },
              { accountCode: s.balance_code as string, credit: amt },
            ]
          : [
              { accountCode: s.balance_code as string, debit: amt },
              { accountKey: 'AP_CONTROL', credit: amt, contactId: input.contactId },
            ],
      });

      await this.audit.record(tx, {
        module: 'accounting',
        action: isIncome ? 'accrued_income_cleared' : 'accrued_expense_cleared',
        category: 'financial',
        entityType: 'accounting_schedule',
        entityId: scheduleId,
        summary: `Cleared ${s.number} (${formatNaira(amt)}) via ${input.reference}`,
      });

      return { scheduleId, entryId: entry.id, amountKobo: amt.toString() };
    });
  }
}
