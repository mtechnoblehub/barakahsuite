import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  PROVISION_KINDS,
  SCHEDULE_KINDS,
  type JournalType,
  type ProvisionKind,
  type ScheduleKind,
  type createProvisionSchema,
  type createScheduleSchema,
  type provisionMovementSchema,
  scheduleMonthlyDates,
  splitScheduleAmounts,
} from '@barakah/contracts';
import type { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { Clock } from '../common/clock.js';
import { PostingEngine } from '../core/ledger/posting.engine.js';
import { DbService, type Tx } from '../db/db.service.js';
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
  ) {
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
          `SELECT s.*, s.start_date::text AS start_d, s.end_date::text AS end_d,
                  ba.code AS balance_code, ba.name AS balance_name,
                  ra.code AS rec_code, ra.name AS rec_name
             FROM accounting_schedules s
             JOIN accounts ba ON ba.id = s.balance_account_id AND ba.tenant_id = s.tenant_id
             JOIN accounts ra ON ra.id = s.recognition_account_id AND ra.tenant_id = s.tenant_id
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
            lines: (linesBySched.get(s.id as string) ?? []).map((l) => ({
              id: l.id as string,
              periodIndex: Number(l.period_index),
              dueDate: l.due_d as string,
              amountKobo: String(l.amount_kobo),
              status: l.status as 'pending' | 'posted' | 'reversed' | 'cancelled',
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
            total_kobo, start_date, end_date, periods, initial_entry_id, notes, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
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
}
