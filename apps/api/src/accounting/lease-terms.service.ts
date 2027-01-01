import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  type changeLeaseSchema,
  type endLeaseSchema,
  leasePlan,
  leaseValue,
  monthsAfter,
} from '@barakah/contracts';
import type { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { Clock } from '../common/clock.js';
import type { PostingLine } from '../core/ledger/domain/posting.js';
import { EntryUndoRegistry, type UndoEntry, usedSince } from '../core/ledger/entry-undo.js';
import { PostingEngine } from '../core/ledger/posting.engine.js';
import { DbService, type Tx } from '../db/db.service.js';
import { formatNaira } from '../notifications/format.js';
import { PostingRequestsService } from './posting-requests.service.js';
import { holding } from './sales.logic.js';
import { bankCodeFor, fail, lagosDate } from './shared.js';

interface Actor {
  tenantId: string;
  userId: string;
}
type Change = z.infer<typeof changeLeaseSchema>;
type End = z.infer<typeof endLeaseSchema>;

/** What a change or an early end alters on the lease, kept so that it can be put back. */
const TERMS = [
  'term_months',
  'monthly_payment_kobo',
  'annual_rate_bp',
  'carrying_liability_kobo',
  'accum_rou_dep_kobo',
  'rou_change_kobo',
  'plan_no',
  'plan_from',
  'plan_months',
  'status',
  'ended_on',
] as const;

/** The payments a lease still has to make, and what happens when it is agreed again or ends early. */
@Injectable()
export class LeaseTermsService {
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(PostingEngine) private readonly posting: PostingEngine,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(PostingRequestsService) private readonly requests: PostingRequestsService,
    @Inject(Clock) private readonly clock: Clock,
    @Inject(EntryUndoRegistry) undo: EntryUndoRegistry,
  ) {
    undo.handle(['lease_change', 'lease_end'], { undo: (tx, _a, e) => this.undoTerms(tx, e) });
    this.requests.handle('lease_change', (tx, a, p: { id: string; input: Change }) =>
      this.changeIn(tx, a, p.id, p.input),
    );
    this.requests.handle('lease_end', (tx, a, p: { id: string; input: End }) =>
      this.endIn(tx, a, p.id, p.input),
    );
  }

  private async load(tx: Tx, id: string, lock = false) {
    const l = (
      await tx.query(
        `SELECT l.*, l.commencement_date::text AS cd, COALESCE(l.plan_from, l.commencement_date)::text AS pf,
                la.code AS liab_code, ra.code AS rou_code, da.code AS dep_code,
                (SELECT COUNT(*)::int FROM lease_events v WHERE v.lease_id = l.id AND v.kind = 'payment' AND v.plan_no = l.plan_no
                    AND v.reversed_at IS NULL) AS made,
                (SELECT MAX(v.event_date)::text FROM lease_events v WHERE v.lease_id = l.id AND v.reversed_at IS NULL) AS last
           FROM lease_contracts l JOIN accounts la ON la.id = l.liability_account_id JOIN accounts ra ON ra.id = l.rou_asset_account_id
           JOIN accounts da ON da.id = l.rou_accum_dep_account_id
          WHERE l.id = $1 ${lock ? 'FOR UPDATE OF l' : ''}`,
        [id],
      )
    ).rows[0];
    if (!l) throw fail('LEASE_NOT_FOUND', 404, 'Lease contract not found');
    return l;
  }

  /** What was paid, and what is still to be paid with the part of each payment that is a cost. */
  schedule(tenantId: string, id: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const l = await this.load(tx, id);
      const events = (
        await tx.query(
          `SELECT kind, event_date::text AS d, principal_kobo, cost_kobo, change_kobo, entry_id, notes FROM lease_events
            WHERE lease_id = $1 AND reversed_at IS NULL ORDER BY event_date, created_at`,
          [id],
        )
      ).rows;
      const today = lagosDate(this.clock.now());
      const months = Number(l.plan_months ?? l.term_months);
      const made = Number(l.made);
      const open = l.status === 'active' ? Math.max(months - made, 0) : 0;
      const advance = l.paid_in === 'advance';
      const planned = open
        ? leasePlan({
            valueKobo: BigInt(l.carrying_liability_kobo),
            paymentKobo: BigInt(l.monthly_payment_kobo),
            months: open,
            annualRateBp: l.annual_rate_bp === null ? null : Number(l.annual_rate_bp),
            startsNow: advance && made === 0,
          })
        : [];
      const gross = BigInt(l.initial_value_kobo) + BigInt(l.rou_change_kobo);
      const used = BigInt(l.accum_rou_dep_kobo);
      const start = l.cd as string;
      const age =
        (Number(today.slice(0, 4)) - Number(start.slice(0, 4))) * 12 +
        Number(today.slice(5, 7)) -
        Number(start.slice(5, 7)) -
        (today.slice(8) < start.slice(8) ? 1 : 0);
      const depreciated = events.filter((e) => e.kind === 'depreciation').length;
      const toUse = Math.max(Number(l.term_months) - Math.max(depreciated, 0), 1);
      const left = gross > used ? gross - used : 0n;
      return {
        id: l.id as string,
        number: l.number as string,
        title: l.title as string,
        monthlyPaymentKobo: String(l.monthly_payment_kobo),
        annualRateBp: l.annual_rate_bp === null ? null : Number(l.annual_rate_bp),
        paidIn: l.paid_in as 'arrears' | 'advance',
        monthsLeft: open,
        monthsPassed: Math.max(age, 0),
        /** one month's share of what is left of the right to use the asset */
        monthlyDepreciationKobo: (left / BigInt(toUse)).toString(),
        past: events.map((e) => ({
          kind: e.kind as 'payment' | 'depreciation' | 'change' | 'end',
          date: e.d as string,
          principalKobo: String(e.principal_kobo),
          costKobo: String(e.cost_kobo),
          changeKobo: String(e.change_kobo),
          note: (e.notes as string | null) ?? null,
          entryId: e.entry_id as string,
        })),
        planned: planned.map((p, n) => {
          const due = monthsAfter(l.pf as string, made + n + (advance ? 0 : 1));
          return {
            due,
            late: due < today,
            paymentKobo: p.payment.toString(),
            principalKobo: p.principal.toString(),
            costKobo: p.cost.toString(),
            leftKobo: p.left.toString(),
          };
        }),
      };
    });
  }

  private async open(tx: Tx, id: string, date: string) {
    const l = await this.load(tx, id, true);
    if (l.status !== 'active')
      throw fail('LEASE_ENDED', 409, `${l.number} is ${l.status} and can no longer change`);
    const from = (l.last as string | null) ?? (l.cd as string);
    if (date < from)
      throw fail('INVALID_DATE', 422, `The last thing recorded on ${l.number} was on ${from}`);
    return l;
  }

  private saveEvent(
    tx: Tx,
    a: Actor,
    l: Record<string, unknown>,
    e: {
      id: string;
      kind: 'change' | 'end';
      date: string;
      change: bigint;
      entryId: string;
      reason: string;
    },
  ) {
    return tx.query(
      `INSERT INTO lease_events (id, tenant_id, lease_id, kind, event_date, change_kobo, before, entry_id, notes, created_by, plan_no, created_at)
       SELECT $1,$2,l.id,$4,$5,$6,(SELECT jsonb_object_agg(k, to_jsonb(l) -> k) FROM unnest($10::text[]) k),$7,$8,$9,l.plan_no,clock_timestamp()
         FROM lease_contracts l WHERE l.id = $3`,
      [
        e.id,
        a.tenantId,
        l.id,
        e.kind,
        e.date,
        e.change.toString(),
        e.entryId,
        e.reason,
        a.userId,
        TERMS,
      ],
    );
  }

  private log(tx: Tx, id: string, action: string, summary: string) {
    return this.audit.record(tx, {
      module: 'accounting',
      action,
      category: 'financial',
      entityType: 'lease_contract',
      entityId: id,
      summary,
    });
  }

  async change(a: Actor, id: string, input: Change) {
    const about = await this.db.forTenant(a.tenantId, (tx) => this.load(tx, id));
    return this.requests.submit(
      a,
      'lease_change',
      { id, input },
      {
        title: `${about.number}: ${input.reason}`,
        amount: BigInt(input.monthlyPaymentKobo),
      },
    );
  }

  private async changeIn(tx: Tx, a: Actor, id: string, i: Change) {
    const l = await this.open(tx, id, i.date);
    const rate = i.annualRateBp ?? (l.annual_rate_bp === null ? null : Number(l.annual_rate_bp));
    if (i.valueKobo === undefined && rate === null)
      throw fail(
        'VALUE_REQUIRED',
        422,
        'Give a yearly rate, or what the payments left are worth today',
      );
    const owed = BigInt(l.carrying_liability_kobo);
    const value =
      i.valueKobo !== undefined
        ? BigInt(i.valueKobo)
        : leaseValue({
            paymentKobo: BigInt(i.monthlyPaymentKobo),
            months: i.monthsLeft,
            annualRateBp: rate!,
            paidIn: l.paid_in,
          });
    const change = value - owed;
    if (change === 0n)
      throw fail('NOTHING_TO_CHANGE', 409, 'The lease is worth the same after this change');
    const carrying =
      BigInt(l.initial_value_kobo) + BigInt(l.rou_change_kobo) - BigInt(l.accum_rou_dep_kobo);
    // less to pay makes the asset worth less; what the asset can no longer lose is a gain
    const asset = change > 0n ? change : -change > carrying ? -carrying : change;
    const gain = asset - change;
    const eventId = randomUUID();
    const lines: PostingLine[] =
      change > 0n
        ? [
            { accountCode: l.rou_code, debit: change },
            { accountCode: l.liab_code, credit: change },
          ]
        : [
            { accountCode: l.liab_code, debit: -change },
            ...(asset < 0n ? [{ accountCode: l.rou_code as string, credit: -asset }] : []),
            ...(gain > 0n ? [{ accountKey: 'ASSET_DISPOSAL_GAIN' as const, credit: gain }] : []),
          ];
    const entry = await this.posting.post(tx, a.tenantId, {
      entryDate: i.date,
      sourceType: 'lease_change',
      sourceId: eventId,
      currency: 'NGN',
      memo: `Lease ${l.number} changed: ${i.reason}`,
      postedBy: a.userId,
      journalType: 'J16',
      lines,
    });
    await this.saveEvent(tx, a, l, {
      id: eventId,
      kind: 'change',
      date: i.date,
      change,
      entryId: entry.id,
      reason: i.reason,
    });
    const passed = Number(l.plan_months ?? l.term_months) - Number(l.made);
    await tx.query(
      `UPDATE lease_contracts
          SET carrying_liability_kobo = $2, rou_change_kobo = rou_change_kobo + $3, monthly_payment_kobo = $4, annual_rate_bp = $5,
              plan_no = plan_no + 1, plan_from = $6, plan_months = $7::int, term_months = GREATEST(1, LEAST(360, term_months - $8::int + $7::int)),
              updated_at = now()
        WHERE id = $1`,
      [
        id,
        value.toString(),
        asset.toString(),
        i.monthlyPaymentKobo,
        rate,
        i.date,
        i.monthsLeft,
        passed,
      ],
    );
    await this.log(
      tx,
      id,
      'lease_changed',
      `Lease ${l.number} changed; ${formatNaira(value)} is owed now: ${i.reason}`,
    );
    return { id, entryId: entry.id, carryingLiabilityKobo: value.toString() };
  }

  async end(a: Actor, id: string, input: End) {
    const about = await this.db.forTenant(a.tenantId, (tx) => this.load(tx, id));
    return this.requests.submit(
      a,
      'lease_end',
      { id, input },
      {
        title: `${about.number}: ${input.reason}`,
        amount: BigInt(about.carrying_liability_kobo),
      },
    );
  }

  private async endIn(tx: Tx, a: Actor, id: string, i: End) {
    const l = await this.open(tx, id, i.date);
    const owed = BigInt(l.carrying_liability_kobo);
    const gross = BigInt(l.initial_value_kobo) + BigInt(l.rou_change_kobo);
    const used = BigInt(l.accum_rou_dep_kobo);
    const paid = BigInt(i.paymentKobo ?? '0');
    // what is no longer owed, less what the asset was still worth and what it cost to leave
    const result = owed - (gross - used) - paid;
    const eventId = randomUUID();
    const entry = await this.posting.post(tx, a.tenantId, {
      entryDate: i.date,
      sourceType: 'lease_end',
      sourceId: eventId,
      currency: 'NGN',
      memo: `Lease ${l.number} ended early: ${i.reason}`,
      postedBy: a.userId,
      journalType: 'J16',
      lines: [
        ...(owed > 0n ? [{ accountCode: l.liab_code as string, debit: owed }] : []),
        ...(used > 0n ? [{ accountCode: l.dep_code as string, debit: used }] : []),
        ...(result < 0n ? [{ accountKey: 'ASSET_DISPOSAL_LOSS' as const, debit: -result }] : []),
        ...(gross > 0n ? [{ accountCode: l.rou_code as string, credit: gross }] : []),
        ...(paid > 0n
          ? [
              {
                ...holding(
                  'bank_transfer',
                  await bankCodeFor(tx, 'bank_transfer', i.bankAccountId),
                ),
                credit: paid,
              },
            ]
          : []),
        ...(result > 0n ? [{ accountKey: 'ASSET_DISPOSAL_GAIN' as const, credit: result }] : []),
      ],
    });
    await this.saveEvent(tx, a, l, {
      id: eventId,
      kind: 'end',
      date: i.date,
      change: -owed,
      entryId: entry.id,
      reason: i.reason,
    });
    await tx.query(
      `UPDATE lease_contracts SET status = 'terminated', carrying_liability_kobo = 0, ended_on = $2, updated_at = now() WHERE id = $1`,
      [id, i.date],
    );
    await this.log(tx, id, 'lease_ended', `Lease ${l.number} ended early: ${i.reason}`);
    return { id, entryId: entry.id, resultKobo: result.toString() };
  }

  /** Only the last thing that happened to a lease can be taken back, since later ones rest on it. */
  private async undoTerms(tx: Tx, e: UndoEntry) {
    const v = (
      await tx.query(
        `SELECT v.id, v.lease_id, v.before, l.number,
                EXISTS (SELECT 1 FROM lease_events n WHERE n.lease_id = v.lease_id AND n.reversed_at IS NULL AND n.created_at > v.created_at) AS later
           FROM lease_events v JOIN lease_contracts l ON l.id = v.lease_id WHERE v.entry_id = $1 AND v.reversed_at IS NULL FOR UPDATE OF v, l`,
        [e.id],
      )
    ).rows[0];
    if (!v) throw fail('ALREADY_REVERSED', 409, 'This entry has already been reversed');
    if (v.later)
      throw usedSince(`More was recorded on ${v.number} after this. Reverse the latest first`);
    const before = v.before as Record<(typeof TERMS)[number], string | number | null>;
    await tx.query(
      `UPDATE lease_contracts SET ${TERMS.map((t, n) => `${t} = $${n + 2}`).join(', ')}, updated_at = now() WHERE id = $1`,
      [v.lease_id, ...TERMS.map((t) => before[t])],
    );
    await tx.query(`UPDATE lease_events SET reversed_at = now() WHERE id = $1`, [v.id]);
    return {};
  }
}
