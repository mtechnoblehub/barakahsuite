import { Inject, Injectable } from '@nestjs/common';
import { AuditService } from '../audit/audit.service.js';
import { DbService, type Tx } from '../db/db.service.js';
import { insertAccounts, insertMappings } from '../platform/provisioning/chart-setup.js';
import { CLASSIC_CHART, CLASSIC_TO_FRAMEWORK } from '../platform/provisioning/classic-chart.js';
import { DEFAULT_CHART, DEFAULT_MAPPINGS } from '../platform/provisioning/default-chart.js';
import { fail, LATER_MAPPINGS, type LaterMapping } from './shared.js';

interface Account {
  id: string;
  code: string;
  name: string;
  type: string;
  subtype: string;
  is_bank: boolean;
  framework_code: string | null;
  later: LaterMapping | null;
}
export interface MoveRow {
  id: string;
  from: string;
  to: string;
  name: string;
  newName: string;
  /** standard: part of the old chart. bank: one of the business's banks. own: added by the business. */
  kind: 'standard' | 'bank' | 'own';
}

const FRAMEWORK = new Map(DEFAULT_CHART.map((a) => [a.code, a]));
const CLASSIC = new Map(CLASSIC_CHART.map((a) => [a.code, a]));
/** Accounts the old code added on first use, by what they are. */
const BY_CLASS: Record<string, string> = {
  wht_receivable: '1209.2',
  vat_withheld: '1209.3',
  qard_staff_receivable: '1707.1',
};
/** An account of the business's own whose number the framework needs is numbered under the nearest "other" account. */
const OTHER: Record<string, string> = {
  asset: '1903',
  liability: '2114',
  equity: '3502',
  income: '4401',
  expense: '6703',
};
/** Per-category accumulated depreciation always sits with the framework's, or it would be numbered as an intangible. */
const ACCUM = '1512';

/**
 * Moves a business from the classic chart to the framework's. Accounts are renumbered where they stand: entries point
 * at the account, not its number, so every balance and every posted entry stays exactly as it was.
 */
@Injectable()
export class ChartMoveService {
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  private async plan(tx: Tx): Promise<MoveRow[]> {
    const accounts = (
      await tx.query(
        `SELECT a.id, a.code, a.name, a.type, a.subtype, a.framework_code,
                EXISTS (SELECT 1 FROM bank_accounts b WHERE b.ledger_account_id = a.id) AS is_bank,
                (SELECT m.key FROM account_mappings m WHERE m.account_id = a.id AND a.is_system AND m.key = ANY($1::text[]) ORDER BY m.key LIMIT 1) AS later
           FROM accounts a ORDER BY (a.framework_code IS NULL), a.code FOR UPDATE OF a`,
        [Object.keys(LATER_MAPPINGS)],
      )
    ).rows as Account[];
    const taken = new Set<string>();
    const rows: MoveRow[] = [];
    const rest: Account[] = [];
    for (const a of accounts) {
      const old = CLASSIC.get(a.code);
      const target =
        a.framework_code ??
        (old && old.type === a.type
          ? CLASSIC_TO_FRAMEWORK[a.code]
          : a.later
            ? DEFAULT_MAPPINGS[a.later]
            : BY_CLASS[a.subtype]);
      if (!target || taken.has(target)) {
        rest.push(a);
        continue;
      }
      taken.add(target);
      // a name the business changed is its own; so is one with no counterpart in the framework
      const renamed = old && old.type === a.type && a.name !== old.name;
      rows.push({
        id: a.id,
        from: a.code,
        to: target,
        name: a.name,
        newName: renamed ? a.name : (FRAMEWORK.get(target)?.name ?? a.name),
        kind: 'standard',
      });
    }
    // numbers the framework uses, and those the business keeps, are not free
    const busy = new Set([...FRAMEWORK.keys(), ...taken]);
    for (const a of rest) if (!(a.is_bank || a.subtype === 'bank')) busy.add(a.code);
    const under = (base: string) => {
      for (let n = 1; n < 1000; n++) {
        const code = `${base}.${String(n).padStart(2, '0')}`;
        if (!busy.has(code)) {
          busy.add(code);
          return code;
        }
      }
      throw fail('NO_FREE_ACCOUNT_CODE', 409, `No free number is left under ${base}`);
    };
    for (const a of rest) {
      const bank = a.is_bank || a.subtype === 'bank';
      const clash = FRAMEWORK.has(a.code) || taken.has(a.code);
      rows.push({
        id: a.id,
        from: a.code,
        to: bank
          ? under('1103')
          : a.subtype === 'accum_depreciation'
            ? under(ACCUM)
            : clash
              ? under(OTHER[a.type]!)
              : a.code,
        name: a.name,
        newName: a.name,
        kind: bank ? 'bank' : 'own',
      });
    }
    return rows;
  }

  private async assertClassic(tx: Tx) {
    const v = (await tx.query(`SELECT chart_version FROM tenant_settings FOR UPDATE`)).rows[0]
      ?.chart_version;
    if (v !== 'classic')
      throw fail('ALREADY_MOVED', 409, 'This business already uses the framework chart');
  }

  /** What would change, with nothing changed. */
  async preview(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      await this.assertClassic(tx);
      const rows = await this.plan(tx);
      const there = new Set(rows.map((r) => r.to));
      return {
        accounts: rows.sort((a, b) => (a.from < b.from ? -1 : 1)),
        added: DEFAULT_CHART.filter((a) => !there.has(a.code) && !a.header).length,
      };
    });
  }

  async move(a: { tenantId: string; userId: string }) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      await this.assertClassic(tx);
      const rows = await this.plan(tx);
      // aside first, so no number is held by two accounts on the way
      await tx.query(`UPDATE accounts SET code = '~' || code, framework_code = NULL`);
      for (const r of rows) {
        const f = FRAMEWORK.get(r.to);
        const standard = r.kind === 'standard' && f;
        await tx.query(
          `UPDATE accounts
              SET code = $2, name = $3, former_code = $4, subtype = COALESCE($5, subtype),
                  is_contra = COALESCE($6, is_contra), is_system = is_system OR $7, updated_at = now()
            WHERE id = $1`,
          [
            r.id,
            r.to,
            r.newName,
            r.from === r.to ? null : r.from,
            standard ? f.subtype : null,
            standard ? (f.contra ?? false) : null,
            Boolean(standard && f.system),
          ],
        );
      }
      const there = new Set(rows.map((r) => r.to));
      await insertAccounts(
        tx,
        a.tenantId,
        DEFAULT_CHART.filter((x) => !there.has(x.code)),
      );
      // where the standard accounts and banks now sit; the business's own stay in the groups it chose
      await tx.query(
        `UPDATE accounts c SET parent_id = p.id
           FROM jsonb_to_recordset($1::jsonb) AS x(id uuid, parent text)
           LEFT JOIN accounts p ON p.code = x.parent
          WHERE c.id = x.id`,
        [
          JSON.stringify(
            rows
              .filter((r) => r.kind !== 'own')
              .map((r) => ({
                id: r.id,
                parent:
                  r.kind === 'standard' && FRAMEWORK.has(r.to)
                    ? (FRAMEWORK.get(r.to)!.parent ?? null)
                    : `${r.to.slice(0, 2)}00`,
              })),
          ),
        ],
      );
      await insertMappings(tx, a.tenantId, DEFAULT_MAPPINGS);
      await tx.query(`UPDATE tenant_settings SET chart_version = 'framework_v1'`);
      const changed = rows.filter((r) => r.from !== r.to);
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'chart_moved_to_framework',
        category: 'financial',
        entityType: 'tenant',
        entityId: a.tenantId,
        summary: `Chart of accounts moved to the framework numbering: ${changed.length} accounts renumbered`,
        changes: Object.fromEntries(changed.map((r) => [r.name, { from: r.from, to: r.to }])),
      });
      return { renumbered: changed.length };
    });
  }
}
