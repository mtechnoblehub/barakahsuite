import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { z } from 'zod';
import {
  ACCOUNT_CLASSES,
  ACCOUNT_MAPPING_KEYS,
  ACCOUNT_TYPES,
  type AccountClassKey,
  type AccountMappingKey,
  type accountSchema,
  type LineDimension,
  type MappingDef,
  type setMappingSchema,
  type updateAccountSchema,
} from '@barakah/contracts';
import { AuditService } from '../audit/audit.service.js';
import { csvRow } from '../audit/csv.js';
import { Clock } from '../common/clock.js';
import { DbService, type Tx } from '../db/db.service.js';
import { parseCsv } from './banking.logic.js';
import { PostingRequestsService } from './posting-requests.service.js';
import { fail, lagosDate } from './shared.js';

type Type = (typeof ACCOUNT_TYPES)[number];

const debitNormal = (t: string) => t === 'asset' || t === 'expense';
/** Classes whose normal balance is the opposite of their kind. */
const CONTRA: ReadonlySet<string | undefined> = new Set([
  'accum_depreciation',
  'drawings',
  'contra_revenue',
]);
export const IMPORT_MAX_ACCOUNTS = 500;

export interface ImportAccountRow {
  line: number;
  code: string;
  name: string;
  status: 'ok' | 'invalid' | 'duplicate';
  reason?: string;
}

interface Row {
  id: string;
  code: string;
  name: string;
  type: Type;
  parent_id: string | null;
  is_active: boolean;
  is_system: boolean;
  flags: { header?: boolean } | null;
  subtype: string;
  description: string | null;
  is_control: boolean;
  is_contra: boolean;
  former_code: string | null;
  term: 'current' | 'non_current' | null;
  currency: string | null;
  tax_rate_id: string | null;
  fund_id: string | null;
  valid_from: string | null;
  valid_to: string | null;
  required_dimensions: LineDimension[];
}
type Rules = Pick<
  z.infer<typeof accountSchema>,
  'currency' | 'taxRateId' | 'fundId' | 'validFrom' | 'validTo' | 'requiredDimensions'
>;

/** A change of posting rule, as it waits for a second person. */
interface RuleChange {
  key: string;
  accountId: string;
  from: string;
  reason: string | null;
  askedBy: string;
}
/** The first version of a rule: it holds for every day before the first change. */
const ALWAYS = '0001-01-01';
const CONTROL_KEYS = Object.entries(ACCOUNT_MAPPING_KEYS)
  .filter(([, d]) => (d as MappingDef).control)
  .map(([k]) => k);

@Injectable()
export class ChartService {
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(PostingRequestsService) private readonly requests: PostingRequestsService,
    @Inject(Clock) private readonly clock: Clock,
  ) {
    this.requests.handle('posting_rule', (tx, a, p: RuleChange) => this.applyRule(tx, a, p));
  }

  private async all(tx: Tx): Promise<Row[]> {
    return (
      await tx.query(
        `SELECT id, code, name, type, parent_id, is_active, is_system, flags, subtype, description, is_control, is_contra, former_code, term, currency, tax_rate_id, fund_id, valid_from::text, valid_to::text, required_dimensions FROM accounts ORDER BY code`,
      )
    ).rows as Row[];
  }

  async tree(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const rows = await this.all(tx);
      const sums = new Map<string, { d: bigint; c: bigint }>();
      for (const r of (
        await tx.query(
          `SELECT account_id, COALESCE(SUM(debit),0) AS d, COALESCE(SUM(credit),0) AS c FROM journal_lines GROUP BY account_id`,
        )
      ).rows)
        sums.set(r.account_id, { d: BigInt(r.d), c: BigInt(r.c) });
      const mapped = new Set(
        (await tx.query(`SELECT account_id FROM account_mappings`)).rows.map(
          (r) => r.account_id as string,
        ),
      );
      const named = async (sql: string) =>
        new Map(
          (await tx.query(sql)).rows.map((x) => [
            x.id as string,
            { id: x.id as string, name: x.name as string },
          ]),
        );
      const rates = await named(`SELECT id, name FROM tax_rates`);
      const funds = await named(`SELECT id, name FROM islamic_funds`);
      const kids = new Map<string, Row[]>();
      for (const r of rows)
        if (r.parent_id) kids.set(r.parent_id, [...(kids.get(r.parent_id) ?? []), r]);
      const own = (r: Row) => {
        const s = sums.get(r.id) ?? { d: 0n, c: 0n };
        return debitNormal(r.type) ? s.d - s.c : s.c - s.d;
      };
      const rolled = (r: Row): bigint =>
        (kids.get(r.id) ?? []).reduce((t, k) => t + rolled(k), own(r));
      const version = (await tx.query(`SELECT chart_version FROM tenant_settings`)).rows[0]
        ?.chart_version as string | undefined;
      return {
        // to choose from when setting an account's rules
        taxRates: [...rates.values()],
        funds: [...funds.values()],
        version: version ?? 'classic',
        accounts: rows.map((r) => ({
          id: r.id,
          code: r.code,
          name: r.name,
          type: r.type,
          parentId: r.parent_id,
          isActive: r.is_active,
          isSystem: r.is_system,
          isGroup: Boolean(r.flags?.header),
          accountClass: r.subtype,
          description: r.description,
          isControl: r.is_control,
          normalBalance: debitNormal(r.type) !== r.is_contra ? 'debit' : 'credit',
          formerCode: r.former_code,
          term: r.term,
          currency: r.currency,
          taxRate: r.tax_rate_id ? (rates.get(r.tax_rate_id) ?? null) : null,
          fund: r.fund_id ? (funds.get(r.fund_id) ?? null) : null,
          validFrom: r.valid_from,
          validTo: r.valid_to,
          requiredDimensions: r.required_dimensions,

          hasPostings: sums.has(r.id),

          isMapped: mapped.has(r.id),
          balance: own(r).toString(),
          total: rolled(r).toString(),
        })),
      };
    });
  }

  async mapped(tenantId: string, key: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const r = (
        await tx.query(
          `SELECT a.code, a.name FROM account_mappings m JOIN accounts a ON a.id = m.account_id AND a.tenant_id = m.tenant_id WHERE m.key = $1`,
          [key],
        )
      ).rows[0];
      return r ? { code: r.code as string, name: r.name as string } : null;
    });
  }

  async postable(tenantId: string, ...types: Type[]) {
    return this.db.forTenant(tenantId, async (tx) => {
      const r = await tx.query(
        `SELECT id, code, name, type FROM accounts WHERE type = ANY($1::text[]) AND is_active AND NOT COALESCE((flags->>'header')::boolean, false) ORDER BY code`,
        [types],
      );
      return {
        accounts: r.rows.map((x) => ({
          id: x.id as string,
          code: x.code as string,
          name: x.name as string,
          type: x.type as string,
        })),
      };
    });
  }

  private async load(tx: Tx, id: string): Promise<Row> {
    const r = (
      await tx.query(
        `SELECT id, code, name, type, parent_id, is_active, is_system, flags, subtype, description, is_control, is_contra, former_code, term, currency, tax_rate_id, fund_id, valid_from::text, valid_to::text, required_dimensions FROM accounts WHERE id=$1 FOR UPDATE`,
        [id],
      )
    ).rows[0];
    if (!r) throw fail('ACCOUNT_NOT_FOUND', 404, 'Account not found');
    return r as Row;
  }

  private checkTerm(type: string, term: 'current' | 'non_current' | null | undefined) {
    if (term && type !== 'asset' && type !== 'liability')
      throw fail(
        'TERM_NOT_FOR_TYPE',
        422,
        'Only an asset or a liability is current or non-current',
      );
    return term ?? null;
  }

  private async checkParent(
    tx: Tx,
    type: string,
    parentId: string | null | undefined,
    selfId?: string,
  ) {
    if (!parentId) return;
    const p = await this.load(tx, parentId);
    if (!p.flags?.header)
      throw fail(
        'PARENT_NOT_A_GROUP',
        422,
        `${p.code} ${p.name} is not a group. Choose a group account as the parent`,
      );
    if (p.type !== type)
      throw fail(
        'PARENT_TYPE_MISMATCH',
        422,
        `An account must sit under a parent of the same kind (${type})`,
      );
    if (!p.is_active) throw fail('PARENT_INACTIVE', 422, 'The parent account is inactive');
    // an account cannot be moved under itself or one of its own sub-accounts
    for (let cur: string | null = p.id; cur && selfId; ) {
      if (cur === selfId) throw fail('PARENT_CYCLE', 422, 'An account cannot sit under itself');
      cur =
        ((await tx.query(`SELECT parent_id FROM accounts WHERE id=$1`, [cur])).rows[0]
          ?.parent_id as string | null) ?? null;
    }
  }

  /** The account's rules after a change, checked against each other and against what it already holds. */
  private async rules(tx: Tx, i: Rules, cur: Row | null, group: boolean) {
    const pick = <T>(next: T | undefined, was: T) => (next === undefined ? was : next);
    const r = {
      currency: pick(i.currency, (cur?.currency ?? null) as Rules['currency']) ?? null,
      tax: pick(i.taxRateId, cur?.tax_rate_id ?? null) ?? null,
      fund: pick(i.fundId, cur?.fund_id ?? null) ?? null,
      from: pick(i.validFrom, cur?.valid_from ?? null) ?? null,
      to: pick(i.validTo, cur?.valid_to ?? null) ?? null,
      must: [...new Set(pick(i.requiredDimensions, cur?.required_dimensions ?? []) ?? [])].sort(),
    };
    if (group && (r.currency || r.tax || r.fund || r.from || r.to || r.must.length))
      throw fail('GROUP_HAS_NO_RULES', 422, 'Nothing is posted to a group, so it takes no rules');
    if (r.from && r.to && r.to < r.from)
      throw fail('INVALID_RANGE', 422, 'The last day is before the first day');
    if (r.tax && !(await tx.query(`SELECT 1 FROM tax_rates WHERE id=$1`, [r.tax])).rowCount)
      throw fail('TAX_RATE_NOT_FOUND', 404, 'Tax rate not found');
    if (r.fund && !(await tx.query(`SELECT 1 FROM islamic_funds WHERE id=$1`, [r.fund])).rowCount)
      throw fail('FUND_NOT_FOUND', 404, 'Fund not found');
    if (!cur) return r;
    const byItself = async () =>
      Boolean(
        (
          await tx.query(
            `SELECT 1 FROM account_mappings WHERE account_id=$1
             UNION ALL SELECT 1 FROM posting_rule_versions WHERE account_id=$1 AND cancelled_at IS NULL
             UNION ALL SELECT 1 FROM bank_accounts WHERE ledger_account_id=$1`,
            [cur.id],
          )
        ).rowCount,
      );
    // unlike the rules below, this one asks nothing of what is already posted
    if (r.must.some((d) => !cur.required_dimensions.includes(d)) && (await byItself()))
      throw fail(
        'SYSTEM_ACCOUNT',
        409,
        'The system posts to this account by itself and may have nothing to name, so nothing can be made compulsory on it. Use an account of your own',
      );
    const tighter =
      (r.currency && r.currency !== cur.currency) ||
      (r.fund && r.fund !== cur.fund_id) ||
      (r.from && r.from !== cur.valid_from) ||
      (r.to && r.to !== cur.valid_to);
    if (!tighter) return r;
    if (cur.is_system || (await byItself()))
      throw fail(
        'SYSTEM_ACCOUNT',
        409,
        'The system posts to this account by itself, so it cannot be limited to a currency, a fund or dates',
      );
    const broken = await tx.query(
      `SELECT 1 FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id
        WHERE l.account_id=$1 AND (($2::text IS NOT NULL AND COALESCE(l.currency,'NGN') <> $2)
           OR ($3::uuid IS NOT NULL AND l.fund_id IS DISTINCT FROM $3) OR e.entry_date < $4::date OR e.entry_date > $5::date) LIMIT 1`,
      [cur.id, r.currency, r.fund, r.from, r.to],
    );
    if (broken.rowCount)
      throw fail(
        'RULE_ALREADY_BROKEN',
        409,
        'Something already posted to this account does not fit that rule. Use a new account instead',
      );
    return r;
  }

  async create(a: { tenantId: string; userId: string }, i: z.infer<typeof accountSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => this.createIn(tx, a, i));
  }

  private async createIn(
    tx: Tx,
    a: { tenantId: string; userId: string },
    i: z.infer<typeof accountSchema>,
  ) {
    if ((await tx.query(`SELECT 1 FROM accounts WHERE code=$1`, [i.code])).rowCount)
      throw fail('CODE_TAKEN', 409, `Account code ${i.code} is already used`);
    await this.checkParent(tx, i.type, i.parentId);
    this.checkClass(i.type, i.accountClass);
    const rules = await this.rules(tx, i, null, i.isGroup ?? false);
    const id = randomUUID();
    await tx.query(
      `INSERT INTO accounts (id, tenant_id, code, name, type, subtype, parent_id, flags, description, is_contra, term, currency, tax_rate_id, fund_id, valid_from, valid_to, required_dimensions) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
      [
        id,
        a.tenantId,
        i.code,
        i.name,
        i.type,
        i.isGroup ? 'header' : (i.accountClass ?? 'general'),
        i.parentId ?? null,
        JSON.stringify(i.isGroup ? { header: true } : {}),
        i.description ?? null,
        !i.isGroup && CONTRA.has(i.accountClass),
        this.checkTerm(i.type, i.term),
        rules.currency,
        rules.tax,
        rules.fund,
        rules.from,
        rules.to,
        rules.must,
      ],
    );
    await this.audit.record(tx, {
      module: 'accounting',
      action: 'account_created',
      category: 'financial',
      entityType: 'account',
      entityId: id,
      summary: `Account ${i.code} ${i.name} created`,
    });
    return { id };
  }

  async update(a: { tenantId: string }, id: string, i: z.infer<typeof updateAccountSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const cur = await this.load(tx, id);
      const used = (await tx.query(`SELECT 1 FROM journal_lines WHERE account_id=$1 LIMIT 1`, [id]))
        .rowCount;
      const mapped = (
        await tx.query(`SELECT 1 FROM account_mappings WHERE account_id=$1 LIMIT 1`, [id])
      ).rowCount;
      if (i.code !== undefined && i.code !== cur.code) {
        if (cur.is_system || mapped || used)
          throw fail(
            'CODE_LOCKED',
            409,
            'The code of an account that has been posted to, or that the system relies on, cannot change. Rename it instead',
          );
        if (
          (await tx.query(`SELECT 1 FROM accounts WHERE code=$1 AND id<>$2`, [i.code, id])).rowCount
        )
          throw fail('CODE_TAKEN', 409, `Account code ${i.code} is already used`);
      }
      if (i.parentId !== undefined && i.parentId !== cur.parent_id) {
        if (cur.is_system && !cur.flags?.header)
          throw fail(
            'SYSTEM_ACCOUNT',
            409,
            'The system relies on where this account sits, so it cannot be moved',
          );
        await this.checkParent(tx, cur.type, i.parentId, id);
      }
      if (i.accountClass !== undefined && i.accountClass !== cur.subtype) {
        if (cur.is_system || mapped || cur.flags?.header)
          throw fail(
            'CLASS_LOCKED',
            409,
            'The system relies on what this account is, so its class cannot change',
          );
        this.checkClass(cur.type, i.accountClass);
      }
      const rules = await this.rules(tx, i, cur, Boolean(cur.flags?.header));
      await tx.query(
        `UPDATE accounts SET code=$2, name=$3, parent_id=$4, subtype=$5, description=$6, is_contra=$7, term=$8,
                currency=$9, tax_rate_id=$10, fund_id=$11, valid_from=$12, valid_to=$13, required_dimensions=$14, updated_at=now() WHERE id=$1`,
        [
          id,
          i.code ?? cur.code,
          i.name ?? cur.name,
          i.parentId === undefined ? cur.parent_id : i.parentId,
          i.accountClass ?? cur.subtype,
          i.description === undefined ? cur.description : i.description || null,
          i.accountClass === undefined ? cur.is_contra : CONTRA.has(i.accountClass),
          i.term === undefined ? cur.term : this.checkTerm(cur.type, i.term),
          rules.currency,
          rules.tax,
          rules.fund,
          rules.from,
          rules.to,
          rules.must,
        ],
      );
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'account_edited',
        category: 'financial',
        entityType: 'account',
        entityId: id,
        summary: `Account ${cur.code} ${cur.name} edited`,
        changes: {
          ...(i.name && i.name !== cur.name ? { name: { from: cur.name, to: i.name } } : {}),
          ...(i.code && i.code !== cur.code ? { code: { from: cur.code, to: i.code } } : {}),
          ...(i.accountClass && i.accountClass !== cur.subtype
            ? { class: { from: cur.subtype, to: i.accountClass } }
            : {}),
          ...(i.term !== undefined && i.term !== cur.term
            ? { term: { from: cur.term, to: i.term } }
            : {}),
          ...(rules.currency !== cur.currency
            ? { currency: { from: cur.currency, to: rules.currency } }
            : {}),
          ...(rules.fund !== cur.fund_id ? { fund: { from: cur.fund_id, to: rules.fund } } : {}),
          ...(rules.tax !== cur.tax_rate_id
            ? { taxRate: { from: cur.tax_rate_id, to: rules.tax } }
            : {}),
          ...(rules.from !== cur.valid_from
            ? { validFrom: { from: cur.valid_from, to: rules.from } }
            : {}),
          ...(rules.to !== cur.valid_to ? { validTo: { from: cur.valid_to, to: rules.to } } : {}),
          ...(rules.must.join() !== cur.required_dimensions.join()
            ? {
                mustName: { from: cur.required_dimensions.join(', '), to: rules.must.join(', ') },
              }
            : {}),
        },
      });
    });
  }

  async setActive(a: { tenantId: string }, id: string, active: boolean) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const cur = await this.load(tx, id);
      if (cur.is_active === active) return;
      if (!active) {
        if (
          cur.is_system ||
          (
            await tx.query(
              `SELECT 1 FROM account_mappings WHERE account_id=$1
               UNION ALL SELECT 1 FROM posting_rule_versions WHERE account_id=$1 AND applied_at IS NULL AND cancelled_at IS NULL`,
              [id],
            )
          ).rowCount
        )
          throw fail(
            'SYSTEM_ACCOUNT',
            409,
            'The system posts to this account, so it cannot be deactivated',
          );
        if (
          (
            await tx.query(`SELECT 1 FROM bank_accounts WHERE ledger_account_id=$1 AND is_active`, [
              id,
            ])
          ).rowCount
        )
          throw fail(
            'BANK_ACCOUNT_LINKED',
            409,
            'A bank account uses this account. Close the bank account first',
          );
        if (
          (await tx.query(`SELECT 1 FROM accounts WHERE parent_id=$1 AND is_active`, [id])).rowCount
        )
          throw fail('HAS_ACTIVE_CHILDREN', 409, 'Deactivate the accounts under it first');
        const bal = (
          await tx.query(
            `SELECT COALESCE(SUM(debit),0) - COALESCE(SUM(credit),0) AS b FROM journal_lines WHERE account_id=$1`,
            [id],
          )
        ).rows[0].b;
        if (BigInt(bal) !== 0n)
          throw fail(
            'HAS_BALANCE',
            409,
            'This account still has a balance. Move it with a journal first',
          );
      } else if (cur.parent_id) {
        const p = await this.load(tx, cur.parent_id);
        if (!p.is_active) throw fail('PARENT_INACTIVE', 409, 'Reactivate the parent account first');
      }
      await tx.query(`UPDATE accounts SET is_active=$2, updated_at=now() WHERE id=$1`, [
        id,
        active,
      ]);
      await this.audit.record(tx, {
        module: 'accounting',
        action: active ? 'account_reactivated' : 'account_deactivated',
        category: 'financial',
        entityType: 'account',
        entityId: id,
        summary: `Account ${cur.code} ${cur.name} ${active ? 'reactivated' : 'deactivated'}`,
      });
    });
  }

  private checkClass(type: Type, key: AccountClassKey | undefined) {
    if (!key) return;
    const k = ACCOUNT_CLASSES[key];
    if (k.type !== type)
      throw fail('CLASS_TYPE_MISMATCH', 422, `${k.label} is not a class of ${type} account`);
    if (!k.selectable)
      throw fail('CLASS_RESERVED', 422, `${k.label} accounts are kept by the system`);
  }

  // ----------------------------------------------------------- posting names

  /** Every name the system posts by, the account that answers to it, and whether that can still change. */
  async mappings(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      await this.applyDueRules(tx, tenantId);
      const rows = (
        await tx.query(
          `SELECT m.key, a.id, a.code, a.name,
                  EXISTS (SELECT 1 FROM journal_lines l WHERE l.account_id = a.id) AS used
             FROM account_mappings m JOIN accounts a ON a.id = m.account_id`,
        )
      ).rows;
      const at = new Map(rows.map((r) => [r.key as string, r]));
      const versions = (
        await tx.query(
          `SELECT v.id, v.key, v.effective_from::text AS d, v.reason, v.applied_at IS NULL AS waiting, x.code, x.name, q.name AS asked, p.name AS approved
             FROM posting_rule_versions v JOIN accounts x ON x.id = v.account_id
             LEFT JOIN users q ON q.id = v.requested_by LEFT JOIN users p ON p.id = v.approved_by
            WHERE v.cancelled_at IS NULL ORDER BY v.effective_from DESC, v.created_at DESC`,
        )
      ).rows;
      return {
        mappings: (Object.entries(ACCOUNT_MAPPING_KEYS) as Array<[string, MappingDef]>).map(
          ([key, def]) => {
            const r = at.get(key);
            return {
              key,
              label: def.label,
              types: def.types,
              account: r
                ? { id: r.id as string, code: r.code as string, name: r.name as string }
                : null,
              locked: Boolean(r) && this.mappingLocked(key, def, r!.used as boolean),
              /** it holds a balance once used, so it can only change before that, for every date at once */
              datable: !this.keepsBalance(key, def),
              versions: versions
                .filter((v) => v.key === key)
                .map((v) => ({
                  id: v.id as string,
                  account: `${v.code} ${v.name}`,
                  from: v.d === ALWAYS ? null : (v.d as string),
                  waiting: v.waiting as boolean,
                  reason: v.reason as string | null,
                  requestedBy: v.asked as string | null,
                  approvedBy: v.approved as string | null,
                })),
            };
          },
        ),
      };
    });
  }

  private keepsBalance(key: string, def: MappingDef): boolean {
    if (key === 'CASH' || key === 'BANK_DEFAULT' || key === 'OWNER_CAPITAL') return false;
    return def.types.some((t) => t === 'asset' || t === 'liability' || t === 'equity');
  }
  /** A balance already kept in an account would be left behind if the name moved to another. */
  private mappingLocked(key: string, def: MappingDef, used: boolean): boolean {
    return used && this.keepsBalance(key, def);
  }

  private mappingDef(key: string): MappingDef {
    const def: MappingDef | undefined = Object.hasOwn(ACCOUNT_MAPPING_KEYS, key)
      ? ACCOUNT_MAPPING_KEYS[key as AccountMappingKey]
      : undefined;
    if (!def) throw fail('MAPPING_NOT_FOUND', 404, 'There is no posting of that name');
    return def;
  }

  /** The rule as it stands, and the account it would move to, once everything about the change is allowed. */
  private async checkRule(tx: Tx, key: string, def: MappingDef, accountId: string) {
    const cur = (
      await tx.query(
        `SELECT m.account_id, x.code, x.name, x.subtype, EXISTS (SELECT 1 FROM journal_lines l WHERE l.account_id = m.account_id) AS used
           FROM account_mappings m JOIN accounts x ON x.id = m.account_id WHERE m.key=$1 FOR UPDATE OF m`,
        [key],
      )
    ).rows[0];
    if (cur && cur.account_id !== accountId && this.mappingLocked(key, def, cur.used as boolean))
      throw fail(
        'MAPPING_IN_USE',
        409,
        `${cur.code} already holds postings for "${def.label}", so it cannot be changed`,
      );
    const next = await this.load(tx, accountId);
    if (
      next.currency ||
      next.fund_id ||
      next.valid_from ||
      next.valid_to ||
      next.required_dimensions.length
    )
      throw fail(
        'ACCOUNT_LIMITED',
        422,
        'That account has rules of its own about what it takes. Clear them first',
      );
    if (next.flags?.header || !next.is_active)
      throw fail('ACCOUNT_NOT_POSTABLE', 422, 'Choose an active account that can be posted to');
    if (!def.types.includes(next.type))
      throw fail(
        'ACCOUNT_TYPE_MISMATCH',
        422,
        `"${def.label}" needs an account of kind: ${def.types.join(' or ')}`,
      );
    if ((key === 'CASH' || key === 'BANK_DEFAULT') && !['cash', 'bank'].includes(next.subtype))
      throw fail('ACCOUNT_TYPE_MISMATCH', 422, `"${def.label}" needs a cash or bank account`);
    if (def.control) {
      // the register starts with this account, so nothing may be in it already
      if (
        cur?.account_id !== accountId &&
        (await tx.query(`SELECT 1 FROM journal_lines WHERE account_id=$1 LIMIT 1`, [accountId]))
          .rowCount
      )
        throw fail('ACCOUNT_HAS_POSTINGS', 409, 'Choose an account nothing has been posted to yet');
    } else if (next.is_control)
      throw fail('CONTROL_ACCOUNT', 422, 'That account is kept by its own records');
    return { cur, next };
  }

  /** What went through a rule in the last 90 days, to see what a change would have done before making it. */
  async tryRule(tenantId: string, key: string, accountId: string) {
    const def = this.mappingDef(key);
    return this.db.forTenant(tenantId, async (tx) => {
      const { cur, next } = await this.checkRule(tx, key, def, accountId);
      const r = (
        await tx.query(
          `SELECT count(DISTINCT e.id)::int AS n, COALESCE(SUM(l.debit - l.credit), 0)::text AS net
             FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id
            WHERE l.account_id = $1 AND e.source_type <> 'manual_journal' AND e.entry_date > $2::date - 90`,
          [cur?.account_id ?? null, this.today()],
        )
      ).rows[0];
      return {
        from: cur ? `${cur.code} ${cur.name}` : null,
        to: `${next.code} ${next.name}`,
        entries: r.n as number,
        amountKobo: r.net as string,
      };
    });
  }

  private today() {
    return lagosDate(this.clock.now());
  }

  /** Asks for a rule to change. It is tried here first, then waits for a second person when there is one. */
  async setMapping(
    a: { tenantId: string; userId: string },
    key: string,
    i: z.infer<typeof setMappingSchema>,
  ) {
    const def = this.mappingDef(key);
    const today = this.today();
    const from = i.effectiveFrom ?? today;
    if (from < today)
      throw fail(
        'RULE_IN_THE_PAST',
        422,
        'A posting rule changes from today or a later day. Entries before that keep the old one',
      );
    if (from > today && this.keepsBalance(key, def))
      throw fail(
        'RULE_NOT_DATABLE',
        422,
        `"${def.label}" holds a balance, so it changes for every date at once or not at all`,
      );
    const about = await this.db.forTenant(a.tenantId, async (tx) => {
      await this.applyDueRules(tx, a.tenantId);
      const { cur, next } = await this.checkRule(tx, key, def, i.accountId);
      const planned = await tx.query(
        `SELECT 1 FROM posting_rule_versions WHERE key=$1 AND cancelled_at IS NULL AND applied_at IS NULL`,
        [key],
      );
      if (cur?.account_id === i.accountId && !planned.rowCount) return null;
      const asked = await tx.query(
        `SELECT 1 FROM posting_requests WHERE kind='posting_rule' AND status='requested' AND payload->>'key' = $1`,
        [key],
      );
      if (asked.rowCount)
        throw fail('RULE_WAITING', 409, 'A change to this rule is already waiting for approval');
      return `"${def.label}" posts to ${next.code} ${next.name} from ${from}`;
    });
    if (!about) return { unchanged: true };
    return this.requests.submit(
      a,
      'posting_rule',
      {
        key,
        accountId: i.accountId,
        from,
        reason: i.reason ?? null,
        askedBy: a.userId,
      } satisfies RuleChange,
      { title: `${about}${i.reason ? `. Reason: ${i.reason}` : ''}`.slice(0, 300), amount: 0n },
    );
  }

  private async applyRule(tx: Tx, a: { tenantId: string; userId: string }, p: RuleChange) {
    const def = this.mappingDef(p.key);
    const { cur, next } = await this.checkRule(tx, p.key, def, p.accountId);
    const today = this.today();
    // approved late, it starts the day it is approved: what was posted while it waited stays as it is
    const from = this.keepsBalance(p.key, def) ? ALWAYS : p.from < today ? today : p.from;
    const add = (accountId: string, day: string, own: boolean) =>
      tx.query(
        `INSERT INTO posting_rule_versions (id, tenant_id, key, account_id, effective_from, reason, requested_by, approved_by, applied_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,CASE WHEN $9 THEN now() END)`,
        [
          randomUUID(),
          a.tenantId,
          p.key,
          accountId,
          day,
          own ? p.reason : null,
          own ? p.askedBy : null,
          own && a.userId !== p.askedBy ? a.userId : null,
          !own,
        ],
      );
    const known = await tx.query(`SELECT 1 FROM posting_rule_versions WHERE key=$1 LIMIT 1`, [
      p.key,
    ]);
    if (cur && !known.rowCount && from !== ALWAYS) await add(cur.account_id, ALWAYS, false);
    await add(p.accountId, from, true);
    await this.audit.record(tx, {
      module: 'accounting',
      action: 'account_mapping_changed',
      category: 'financial',
      entityType: 'account',
      entityId: p.accountId,
      summary: `"${def.label}" ${from > today ? `posts from ${from}` : 'now posts'} to ${next.code} ${next.name}`,
      changes: { [p.key]: { from: cur?.code ?? null, to: next.code } },
    });
    await this.applyDueRules(tx, a.tenantId, p.askedBy);
    return { from: from === ALWAYS ? today : from };
  }

  async cancelRule(a: { tenantId: string; userId: string }, id: string) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const v = (
        await tx.query(
          `UPDATE posting_rule_versions SET cancelled_at = now(), cancelled_by = $2
            WHERE id=$1 AND applied_at IS NULL AND cancelled_at IS NULL AND effective_from > $3::date RETURNING key, account_id, effective_from::text AS d`,
          [id, a.userId, this.today()],
        )
      ).rows[0];
      if (!v)
        throw fail('RULE_IN_FORCE', 409, 'Only a change that has not started yet can be cancelled');
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'account_mapping_change_cancelled',
        category: 'financial',
        entityType: 'account',
        entityId: v.account_id as string,
        summary: `The change to "${this.mappingDef(v.key as string).label}" planned for ${v.d} was cancelled`,
      });
    });
  }

  /** Businesses with a planned change whose day has come, brought up to date by the nightly job. */
  async applyRulesFor(tenantId: string) {
    await this.db.forTenant(tenantId, (tx) => this.applyDueRules(tx, tenantId));
  }

  /**
   * Moves the rule in force today to the versions whose day has come. Entries already read the version for their own
   * date; this is for everything that asks where a name goes now.
   */
  private async applyDueRules(tx: Tx, tenantId: string, by?: string) {
    const due = (
      await tx.query(
        `SELECT v.id, v.key, v.account_id, v.requested_by FROM posting_rule_versions v
          WHERE v.applied_at IS NULL AND v.cancelled_at IS NULL AND v.effective_from <= $1::date
          ORDER BY v.effective_from, v.created_at FOR UPDATE`,
        [this.today()],
      )
    ).rows;
    for (const v of due) {
      const key = v.key as string;
      const def = this.mappingDef(key);
      const cur = (
        await tx.query(
          `SELECT m.account_id, x.subtype FROM account_mappings m JOIN accounts x ON x.id = m.account_id WHERE m.key=$1 FOR UPDATE OF m`,
          [key],
        )
      ).rows[0];
      await tx.query(`UPDATE posting_rule_versions SET applied_at = now() WHERE id=$1`, [v.id]);
      if (cur?.account_id === v.account_id) continue;
      await tx.query(
        `INSERT INTO account_mappings (tenant_id, key, account_id) VALUES ($1,$2,$3)
         ON CONFLICT (tenant_id, key) DO UPDATE SET account_id = EXCLUDED.account_id`,
        [tenantId, key, v.account_id],
      );
      if (def.control) {
        // the new account does the same job on the statements as the one it replaces
        await tx.query(
          `UPDATE accounts SET is_control = true, subtype = COALESCE($2, subtype), updated_at=now() WHERE id=$1`,
          [v.account_id, cur?.subtype ?? null],
        );
        if (cur)
          await tx.query(
            `UPDATE accounts SET is_control = false, subtype = 'general', updated_at=now()
              WHERE id=$1 AND NOT EXISTS (SELECT 1 FROM account_mappings m WHERE m.account_id = $1 AND m.key = ANY($2::text[]))`,
            [cur.account_id, CONTROL_KEYS],
          );
      }
      await tx.query(
        `INSERT INTO account_mapping_changes (id, tenant_id, key, from_account_id, to_account_id, changed_by) VALUES ($1,$2,$3,$4,$5,$6)`,
        [randomUUID(), tenantId, key, cur?.account_id ?? null, v.account_id, by ?? v.requested_by],
      );
    }
  }

  // ---------------------------------------------------------------- CSV

  async exportCsv(tenantId: string): Promise<string> {
    return this.db.forTenant(tenantId, async (tx) => {
      const rows = await this.all(tx);
      const code = new Map(rows.map((r) => [r.id, r.code]));
      return (
        csvRow(['Code', 'Name', 'Type', 'Parent code', 'Group', 'Active', 'Normal balance']) +
        rows
          .map((r) =>
            csvRow([
              r.code,
              r.name,
              r.type,
              r.parent_id ? code.get(r.parent_id) : '',
              r.flags?.header ? 'yes' : 'no',
              r.is_active ? 'yes' : 'no',
              debitNormal(r.type) !== r.is_contra ? 'debit' : 'credit',
            ]),
          )
          .join('')
      );
    });
  }

  async importCsv(a: { tenantId: string; userId: string }, i: { csv: string; commit: boolean }) {
    let table: string[][];
    try {
      table = parseCsv(i.csv);
    } catch (e) {
      if (e instanceof RangeError) throw fail('BAD_CSV', 422, e.message);
      throw e;
    }
    const norm = (h: string) => h.toLowerCase().replace(/[^a-z0-9]/g, '');
    const head = (table[0] ?? []).map(norm);
    const col = (names: string[]) => head.findIndex((h) => names.includes(h));
    const c = {
      code: col(['code', 'accountcode', 'number', 'accountnumber']),
      name: col(['name', 'accountname', 'title']),
      type: col(['type', 'accounttype', 'category', 'class']),
      parent: col(['parentcode', 'parentid', 'parent', 'parentaccount', 'under']),
      group: col(['group', 'isgroup', 'heading', 'header']),
    };
    if (table.length < 2 || c.code < 0 || c.name < 0 || c.type < 0)
      throw fail(
        'BAD_CSV',
        422,
        'The file needs a header row with Code, Name and Type columns, and at least one account',
      );
    if (table.length - 1 > IMPORT_MAX_ACCOUNTS)
      throw fail(
        'TOO_MANY_ROWS',
        422,
        `A file can hold up to ${IMPORT_MAX_ACCOUNTS} accounts. Split it`,
      );
    const cell = (r: string[], k: number) => (k < 0 ? '' : (r[k] ?? '').trim());
    const rows = table.slice(1).map((r, n) => ({
      line: n + 2,
      code: cell(r, c.code),
      name: cell(r, c.name),

      indent: (r[c.name] ?? '').length - (r[c.name] ?? '').trimStart().length,
      type: cell(r, c.type).toLowerCase() as Type,
      parent: cell(r, c.parent),
      group: /^(y|yes|true|1|group|heading)$/i.test(cell(r, c.group)),
    }));
    return this.db.forTenant(a.tenantId, async (tx) => {
      const existing = new Map((await this.all(tx)).map((r) => [r.code, r]));
      const result: ImportAccountRow[] = [];
      const seen = new Set<string>();
      const pending = rows.map((r) => ({
        r,
        out: { line: r.line, code: r.code, name: r.name, status: 'ok' } as ImportAccountRow,
      }));
      for (const { r, out } of pending) {
        result.push(out);
        const bad = (reason: string) => Object.assign(out, { status: 'invalid' as const, reason });
        if (!/^[0-9A-Za-z.-]{2,12}$/.test(r.code))
          bad('The code must be 2 to 12 letters, digits, dots or dashes');
        else if (r.name.length < 2 || r.name.length > 120)
          bad('The name must be 2 to 120 characters');
        else if (!(ACCOUNT_TYPES as readonly string[]).includes(r.type))
          bad('The type must be asset, liability, equity, income or expense');
        else if (existing.has(r.code) || seen.has(r.code))
          Object.assign(out, {
            status: 'duplicate' as const,
            reason: 'This code is already in use',
          });
        else seen.add(r.code);
      }
      // parents: from the chart, or from a row of this file that is itself fine
      const fileRows = new Map(
        pending.filter((p) => p.out.status === 'ok').map((p) => [p.r.code, p.r]),
      );
      // A parent that names nothing here (an id from another system) falls back on indentation: the nearest row above with less.
      for (const [n, { r, out }] of pending.entries()) {
        if (out.status !== 'ok' || !r.indent) continue;
        if (r.parent && (existing.has(r.parent) || fileRows.has(r.parent))) continue;
        for (let k = n - 1; k >= 0; k--) {
          const above = pending[k]!;
          if (above.r.indent < r.indent) {
            if (above.out.status !== 'invalid') r.parent = above.r.code;
            break;
          }
        }
      }
      for (const { r, out } of pending) {
        if (out.status !== 'ok' || !r.parent) continue;
        const inChart = existing.get(r.parent);
        const inFile = fileRows.get(r.parent);
        const p = inChart
          ? {
              header: Boolean(inChart.flags?.header),
              type: inChart.type,
              active: inChart.is_active,
            }
          : inFile
            ? { header: inFile.group, type: inFile.type, active: true }
            : null;
        if (!p)
          Object.assign(out, {
            status: 'invalid' as const,
            reason: `Parent ${r.parent} is not in the chart or the file`,
          });
        else if (!p.header)
          Object.assign(out, {
            status: 'invalid' as const,
            reason: `Parent ${r.parent} is not a group`,
          });
        else if (p.type !== r.type)
          Object.assign(out, {
            status: 'invalid' as const,
            reason: 'The parent is a different kind of account',
          });
        else if (!p.active)
          Object.assign(out, {
            status: 'invalid' as const,
            reason: `Parent ${r.parent} is inactive`,
          });
      }
      const ok = pending.filter((p) => p.out.status === 'ok');
      if (i.commit) {
        // parents first, so each child finds its parent already saved
        const ids = new Map<string, string>([...existing.values()].map((r) => [r.code, r.id]));
        let left = [...ok];
        while (left.length) {
          const ready = left.filter((p) => !p.r.parent || ids.has(p.r.parent));
          if (!ready.length)
            throw fail(
              'PARENT_CYCLE',
              422,
              'The parents in this file refer to each other in a circle',
            );
          for (const { r } of ready) {
            const parentId = r.parent ? ids.get(r.parent) : null;
            const { id } = await this.createIn(tx, a, {
              code: r.code,
              name: r.name,
              type: r.type,
              parentId,
              isGroup: r.group,
            });
            ids.set(r.code, id);
          }
          left = left.filter((p) => !ready.includes(p));
        }
        if (ok.length)
          await this.audit.record(tx, {
            module: 'accounting',
            action: 'accounts_imported',
            category: 'financial',
            entityType: 'account',
            summary: `${ok.length} account${ok.length === 1 ? '' : 's'} imported from a file`,
          });
      }
      return {
        rows: result,
        summary: {
          ok: ok.length,
          invalid: result.filter((x) => x.status === 'invalid').length,
          duplicate: result.filter((x) => x.status === 'duplicate').length,
        },
        committed: i.commit,
      };
    });
  }
}
