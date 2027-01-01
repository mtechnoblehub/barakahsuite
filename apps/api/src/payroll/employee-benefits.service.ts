import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type {
  benefitPaymentSchema,
  benefitPolicySchema,
  benefitRunSchema,
} from '@barakah/contracts';
import type { z } from 'zod';
import { holding } from '../accounting/sales.logic.js';
import { bankCodeFor, ensureMapped, fail, lagosDate, nextNumber } from '../accounting/shared.js';
import { PostingRequestsService } from '../accounting/posting-requests.service.js';
import { AuditService } from '../audit/audit.service.js';
import { Clock } from '../common/clock.js';
import { EntryUndoRegistry, type UndoEntry, usedSince } from '../core/ledger/entry-undo.js';
import { PostingEngine } from '../core/ledger/posting.engine.js';
import { DbService, type Tx } from '../db/db.service.js';
import { workingDaysOf } from '../hr/hr.logic.js';
import { formatNaira } from '../notifications/format.js';

interface Actor {
  tenantId: string;
  userId: string;
}
const DAY = 86_400_000;
const days = (from: string, to: string) => Math.round((Date.parse(to) - Date.parse(from)) / DAY);

/** Leave earned so far this year and not taken, in hundredths of a day. */
export function leaveEarned(i: {
  hired: string;
  asOf: string;
  daysPerYear: number;
  used: number;
}): bigint {
  const start = `${i.asOf.slice(0, 4)}-01-01`;
  const from = i.hired > start ? i.hired : start;
  const year = days(start, `${Number(i.asOf.slice(0, 4)) + 1}-01-01`);
  if (i.asOf < from) return 0n;
  const earned = (i.daysPerYear * (days(from, i.asOf) + 1)) / year;
  return BigInt(Math.max(0, Math.round((earned - i.used) * 100)));
}
/** Gratuity for the days served. Nobody has earned any before the months the policy asks for. */
export function gratuityEarned(i: {
  hired: string;
  asOf: string;
  monthlyPay: bigint;
  bp: number;
  afterMonths: number;
}): bigint {
  const served = days(i.hired, i.asOf) + 1;
  if (served <= 0 || served * 12 < i.afterMonths * 365) return 0n;
  return (i.monthlyPay * BigInt(i.bp) * BigInt(served)) / (10_000n * 365n);
}

/** What the business owes staff for leave they did not take and for gratuity, set aside while they earn it. */
@Injectable()
export class EmployeeBenefitsService {
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(PostingEngine) private readonly posting: PostingEngine,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(Clock) private readonly clock: Clock,
    @Inject(PostingRequestsService) private readonly requests: PostingRequestsService,
    @Inject(EntryUndoRegistry) undo: EntryUndoRegistry,
  ) {
    undo.handle('employee_benefit_run', { undo: (tx, _a, e) => this.undoRun(tx, e) });
    undo.handle('employee_benefit_payment', {
      undo: async (tx, _a, e) => {
        await tx.query(
          `UPDATE employee_benefit_payments SET reversed_at = now() WHERE entry_id = $1`,
          [e.id],
        );
        return {};
      },
    });
    this.requests.handle('employee_benefits', (tx, a, i: z.infer<typeof benefitRunSchema>) =>
      this.runIn(tx, a, i),
    );
  }

  private async policy(tx: Tx) {
    const p = (await tx.query(`SELECT * FROM employee_benefit_policies`)).rows[0];
    return {
      isSet: Boolean(p),
      leaveTypeId: (p?.leave_type_id as string | null) ?? null,
      workingDaysPerMonth: Number(p?.working_days_per_month ?? 22),
      gratuityBp: Number(p?.gratuity_bp ?? 0),
      gratuityAfterMonths: Number(p?.gratuity_after_months ?? 0),
    };
  }

  private async held(tx: Tx) {
    return BigInt(
      (
        await tx.query(
          `SELECT COALESCE((SELECT SUM(change_kobo) FROM employee_benefit_runs WHERE reversed_at IS NULL), 0)
                - COALESCE((SELECT SUM(amount) FROM employee_benefit_payments WHERE reversed_at IS NULL), 0) AS v`,
        )
      ).rows[0].v,
    );
  }

  private async work(tx: Tx, asOf: string) {
    const p = await this.policy(tx);
    const year = Number(asOf.slice(0, 4));
    const staff = (
      await tx.query(
        `SELECT e.id, e.full_name, e.staff_no, e.hire_date::text AS hired, s.base_salary::text AS pay, t.days_per_year::float AS entitled,
                COALESCE((SELECT SUM(leave_days_in_year(lr.start_date, LEAST(lr.end_date, $1::date), lr.days, ${workingDaysOf('lr.employee_id')}, $2::int))
                            FROM leave_requests lr WHERE lr.employee_id = e.id AND lr.leave_type_id = t.id AND lr.status = 'approved'
                             AND lr.start_date <= $1::date AND EXTRACT(YEAR FROM lr.end_date) >= $2::int), 0)::float AS used,
                COALESCE((SELECT SUM(b.amount) FROM employee_benefit_payments b WHERE b.employee_id = e.id AND b.reversed_at IS NULL AND b.kind = 'leave'
                             AND b.paid_date BETWEEN make_date($2::int, 1, 1) AND $1::date), 0)::text AS leave_paid,
                COALESCE((SELECT SUM(b.amount) FROM employee_benefit_payments b WHERE b.employee_id = e.id AND b.reversed_at IS NULL AND b.kind = 'gratuity'
                             AND b.paid_date <= $1::date), 0)::text AS gratuity_paid
           FROM employees e
           LEFT JOIN LATERAL (SELECT base_salary FROM employee_salary_assignments x WHERE x.employee_id = e.id AND x.effective_from <= $1::date
                               ORDER BY x.effective_from DESC LIMIT 1) s ON true
           LEFT JOIN leave_types t ON t.id = $3
          WHERE e.hire_date <= $1::date AND (e.exit_date IS NULL OR e.exit_date >= $1::date) AND e.status <> 'exited' ORDER BY lower(e.full_name)`,
        [asOf, year, p.leaveTypeId],
      )
    ).rows;
    const lines = staff.map((e) => {
      const pay = BigInt(e.pay ?? 0);
      const leave =
        e.entitled === null
          ? 0n
          : leaveEarned({ hired: e.hired, asOf, daysPerYear: e.entitled, used: e.used });
      const owed = (earned: bigint, paid: string) =>
        earned > BigInt(paid) ? earned - BigInt(paid) : 0n;
      return {
        employeeId: e.id as string,
        name: e.full_name as string,
        staffNo: e.staff_no as string,
        monthlyPayKobo: pay.toString(),
        noSalary: e.pay === null,
        leaveDays: Number(leave) / 100,
        leaveKobo: owed(
          (pay * leave) / (100n * BigInt(p.workingDaysPerMonth)),
          e.leave_paid,
        ).toString(),
        gratuityKobo: owed(
          gratuityEarned({
            hired: e.hired,
            asOf,
            monthlyPay: pay,
            bp: p.gratuityBp,
            afterMonths: p.gratuityAfterMonths,
          }),
          e.gratuity_paid,
        ).toString(),
      };
    });
    const sum = (k: 'leaveKobo' | 'gratuityKobo') => lines.reduce((s, l) => s + BigInt(l[k]), 0n);
    const [leave, gratuity, held] = [sum('leaveKobo'), sum('gratuityKobo'), await this.held(tx)];
    return { policy: p, lines, leave, gratuity, held, change: leave + gratuity - held };
  }

  overview(tenantId: string, asOf?: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const date = asOf ?? lagosDate(this.clock.now());
      const w = await this.work(tx, date);
      const [types, runs, payments, waiting] = [
        await tx.query(
          `SELECT id, name FROM leave_types WHERE is_active AND is_paid ORDER BY lower(name)`,
        ),
        await tx.query(
          `SELECT *, as_of::text AS d FROM employee_benefit_runs ORDER BY created_at DESC LIMIT 50`,
        ),
        await tx.query(
          `SELECT b.*, b.paid_date::text AS d, e.full_name FROM employee_benefit_payments b JOIN employees e ON e.id = b.employee_id
            ORDER BY b.created_at DESC LIMIT 100`,
        ),
        await tx.query(
          `SELECT 1 FROM posting_requests WHERE kind = 'employee_benefits' AND status = 'requested'`,
        ),
      ];
      return {
        asOf: date,
        policy: w.policy,
        leaveTypes: types.rows.map((t) => ({ id: t.id as string, name: t.name as string })),
        staff: w.lines,
        leaveKobo: w.leave.toString(),
        gratuityKobo: w.gratuity.toString(),
        heldKobo: w.held.toString(),
        changeKobo: w.change.toString(),
        waiting: Boolean(waiting.rowCount),
        runs: runs.rows.map((r) => ({
          id: r.id as string,
          number: r.number as string,
          asOf: r.d as string,
          leaveKobo: String(r.leave_kobo),
          gratuityKobo: String(r.gratuity_kobo),
          changeKobo: String(r.change_kobo),
          entryId: r.entry_id as string,
          reversed: r.reversed_at !== null,
        })),
        payments: payments.rows.map((b) => ({
          id: b.id as string,
          number: b.number as string,
          employee: b.full_name as string,
          kind: b.kind as 'leave' | 'gratuity',
          date: b.d as string,
          amount: String(b.amount),
          entryId: b.entry_id as string,
          reversed: b.reversed_at !== null,
        })),
      };
    });
  }

  async savePolicy(a: Actor, i: z.infer<typeof benefitPolicySchema>) {
    await this.db.forTenant(a.tenantId, async (tx) => {
      if (
        i.leaveTypeId &&
        !(await tx.query(`SELECT 1 FROM leave_types WHERE id=$1 AND is_active`, [i.leaveTypeId]))
          .rowCount
      )
        throw fail('LEAVE_TYPE_NOT_FOUND', 404, 'Leave type not found');
      await tx.query(
        `INSERT INTO employee_benefit_policies (tenant_id, leave_type_id, working_days_per_month, gratuity_bp, gratuity_after_months, updated_by)
         VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (tenant_id) DO UPDATE SET leave_type_id=EXCLUDED.leave_type_id, working_days_per_month=EXCLUDED.working_days_per_month,
           gratuity_bp=EXCLUDED.gratuity_bp, gratuity_after_months=EXCLUDED.gratuity_after_months, updated_by=EXCLUDED.updated_by, updated_at=now()`,
        [
          a.tenantId,
          i.leaveTypeId,
          i.workingDaysPerMonth,
          i.gratuityBp,
          i.gratuityAfterMonths,
          a.userId,
        ],
      );
      await this.audit.record(tx, {
        module: 'payroll',
        action: 'benefit_policy_changed',
        category: 'financial',
        entityType: 'employee_benefit_policy',
        entityId: a.tenantId,
        summary: `Leave and gratuity policy saved: ${i.gratuityBp / 100}% of a month’s pay for each year of service`,
      });
    });
    return this.overview(a.tenantId);
  }

  async run(a: Actor, i: z.infer<typeof benefitRunSchema>) {
    const w = await this.db.forTenant(a.tenantId, (tx) => this.work(tx, i.asOf));
    return this.requests.submit(a, 'employee_benefits', i, {
      title: `Leave and gratuity earned to ${i.asOf}`,
      amount: w.change < 0n ? -w.change : w.change,
    });
  }

  private async runIn(tx: Tx, a: Actor, i: z.infer<typeof benefitRunSchema>) {
    if (i.asOf > lagosDate(this.clock.now()))
      throw fail('INVALID_DATE', 422, 'The date cannot be in the future');
    await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`staff-benefits:${a.tenantId}`]);
    const last = (
      await tx.query(
        `SELECT MAX(as_of)::text AS d FROM employee_benefit_runs WHERE reversed_at IS NULL`,
      )
    ).rows[0].d as string | null;
    if (last && i.asOf < last)
      throw fail('INVALID_DATE', 422, `Leave and gratuity are recorded up to ${last} already`);
    const w = await this.work(tx, i.asOf);
    if (!w.policy.isSet)
      throw fail('POLICY_NOT_SET', 409, 'Say how leave and gratuity are worked out first');
    if (w.change === 0n)
      throw fail('NOTHING_TO_CHANGE', 409, 'What is set aside already matches what staff earned');
    await ensureMapped(tx, a.tenantId, ['EMPLOYEE_BENEFIT_PAYABLE', 'EMPLOYEE_BENEFIT_EXPENSE']);
    const id = randomUUID();
    const number = await nextNumber(tx, a.tenantId, 'employee_benefit_run', 'EBA-');
    const more = w.change > 0n;
    const size = more ? w.change : -w.change;
    const entry = await this.posting.post(tx, a.tenantId, {
      entryDate: i.asOf,
      sourceType: 'employee_benefit_run',
      sourceId: id,
      currency: 'NGN',
      memo: `Leave and gratuity earned by staff to ${i.asOf} (${number})`,
      postedBy: a.userId,
      journalType: 'J21',
      lines: more
        ? [
            { accountKey: 'EMPLOYEE_BENEFIT_EXPENSE', debit: size },
            { accountKey: 'EMPLOYEE_BENEFIT_PAYABLE', credit: size },
          ]
        : [
            { accountKey: 'EMPLOYEE_BENEFIT_PAYABLE', debit: size },
            { accountKey: 'EMPLOYEE_BENEFIT_EXPENSE', credit: size },
          ],
    });
    await tx.query(
      `INSERT INTO employee_benefit_runs (id, tenant_id, number, as_of, leave_kobo, gratuity_kobo, change_kobo, entry_id, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        id,
        a.tenantId,
        number,
        i.asOf,
        w.leave.toString(),
        w.gratuity.toString(),
        w.change.toString(),
        entry.id,
        a.userId,
      ],
    );
    const lines = w.lines.filter((l) => l.leaveKobo !== '0' || l.gratuityKobo !== '0');
    await tx.query(
      `INSERT INTO employee_benefit_lines (id, tenant_id, run_id, employee_id, leave_days, leave_kobo, gratuity_kobo)
       SELECT gen_random_uuid(), $1, $2, * FROM unnest($3::uuid[], $4::numeric[], $5::bigint[], $6::bigint[])`,
      [
        a.tenantId,
        id,
        lines.map((l) => l.employeeId),
        lines.map((l) => l.leaveDays),
        lines.map((l) => l.leaveKobo),
        lines.map((l) => l.gratuityKobo),
      ],
    );
    await this.audit.record(tx, {
      module: 'payroll',
      action: 'employee_benefits_recorded',
      category: 'financial',
      entityType: 'employee_benefit_run',
      entityId: id,
      summary: `Leave and gratuity to ${i.asOf}: ${formatNaira(size)} ${more ? 'more set aside' : 'released'}`,
    });
    return { id, number, changeKobo: w.change.toString(), entryId: entry.id };
  }

  pay(a: Actor, i: z.infer<typeof benefitPaymentSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const e = (
        await tx.query(`SELECT id, full_name FROM employees WHERE id = $1`, [i.employeeId])
      ).rows[0];
      if (!e) throw fail('EMPLOYEE_NOT_FOUND', 404, 'Employee not found');
      await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
        `staff-benefits:${a.tenantId}`,
      ]);
      const amount = BigInt(i.amount);
      const held = await this.held(tx);
      if (amount > held)
        throw fail(
          'MORE_THAN_HELD',
          409,
          `Only ${formatNaira(held > 0n ? held : 0n)} is set aside for leave and gratuity. Record what staff have earned first`,
        );
      const id = randomUUID();
      const number = await nextNumber(tx, a.tenantId, 'employee_benefit_payment', 'EBP-');
      const entry = await this.posting.post(tx, a.tenantId, {
        entryDate: i.date,
        sourceType: 'employee_benefit_payment',
        sourceId: id,
        currency: 'NGN',
        memo: `${i.kind === 'leave' ? 'Leave' : 'Gratuity'} paid to ${e.full_name} (${number})`,
        postedBy: a.userId,
        journalType: i.method === 'cash' ? 'J08' : 'J10',
        lines: [
          { accountKey: 'EMPLOYEE_BENEFIT_PAYABLE', debit: amount },
          {
            ...holding(i.method, await bankCodeFor(tx, i.method, i.bankAccountId)),
            credit: amount,
          },
        ],
      });
      await tx.query(
        `INSERT INTO employee_benefit_payments (id, tenant_id, number, employee_id, kind, paid_date, amount, method, bank_account_id, entry_id, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [
          id,
          a.tenantId,
          number,
          i.employeeId,
          i.kind,
          i.date,
          amount.toString(),
          i.method,
          i.bankAccountId ?? null,
          entry.id,
          a.userId,
        ],
      );
      await this.audit.record(tx, {
        module: 'payroll',
        action: 'employee_benefit_paid',
        category: 'financial',
        entityType: 'employee_benefit_payment',
        entityId: id,
        summary: `${formatNaira(amount)} of ${i.kind} paid to ${e.full_name}`,
      });
      return { id, number, entryId: entry.id };
    });
  }

  private async undoRun(tx: Tx, e: UndoEntry) {
    const r = (
      await tx.query(
        `SELECT r.id, r.number, r.change_kobo,
                EXISTS (SELECT 1 FROM employee_benefit_runs n WHERE n.reversed_at IS NULL AND n.created_at > r.created_at) AS later
           FROM employee_benefit_runs r WHERE r.entry_id = $1 AND r.reversed_at IS NULL FOR UPDATE`,
        [e.id],
      )
    ).rows[0];
    if (!r) throw fail('ALREADY_REVERSED', 409, 'This entry has already been reversed');
    if (r.later)
      throw usedSince(`More was recorded after ${r.number}. Reverse the latest one first`);
    if ((await this.held(tx)) < BigInt(r.change_kobo))
      throw usedSince(`Part of ${r.number} was paid out. Reverse those payments first`);
    await tx.query(`UPDATE employee_benefit_runs SET reversed_at = now() WHERE id = $1`, [r.id]);
    return {};
  }
}
