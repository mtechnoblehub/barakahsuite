import { randomUUID } from 'node:crypto';
import { ACCOUNT_MAPPING_KEYS, type AccountMappingKey } from '@barakah/contracts';
import type { Tx } from '../../db/db.service.js';
import { type ChartAccount, DEFAULT_CHART, DEFAULT_MAPPINGS } from './default-chart.js';

export const isControl = (key: string) =>
  ACCOUNT_MAPPING_KEYS[key as AccountMappingKey]?.control === true;

/** Adds accounts in one statement each. A parent is found among them, or among accounts already in the chart. */
export async function insertAccounts(tx: Tx, tenantId: string, chart: ChartAccount[]) {
  await tx.query(
    `INSERT INTO accounts (id, tenant_id, code, name, type, subtype, is_system, is_contra, is_active, flags)
     SELECT x.id, $1, x.code, x.name, x.type, x.subtype, x.system, x.contra, x.active, x.flags
       FROM jsonb_to_recordset($2::jsonb)
         AS x(id uuid, code text, name text, type text, subtype text, system boolean, contra boolean, active boolean, flags jsonb)`,
    [
      tenantId,
      JSON.stringify(
        chart.map((a) => ({
          id: randomUUID(),
          code: a.code,
          name: a.name,
          type: a.type,
          subtype: a.subtype,
          system: a.system ?? false,
          contra: a.contra ?? false,
          active: !a.inactive,
          flags: a.header ? { header: true } : {},
        })),
      ),
    ],
  );
  await tx.query(
    `UPDATE accounts c SET parent_id = p.id
       FROM jsonb_to_recordset($2::jsonb) AS x(code text, parent text)
       JOIN accounts p ON p.tenant_id = $1 AND p.code = x.parent
      WHERE c.tenant_id = $1 AND c.code = x.code`,
    [
      tenantId,
      JSON.stringify(
        chart.filter((a) => a.parent).map((a) => ({ code: a.code, parent: a.parent })),
      ),
    ],
  );
}

/** Points posting names at accounts by code. A name already set keeps its account. */
export async function insertMappings(
  tx: Tx,
  tenantId: string,
  mappings: Partial<Record<AccountMappingKey, string>>,
) {
  await tx.query(
    `INSERT INTO account_mappings (tenant_id, key, account_id)
     SELECT $1, x.key, a.id FROM jsonb_each_text($2::jsonb) AS x(key, code)
       JOIN accounts a ON a.tenant_id = $1 AND a.code = x.code
     ON CONFLICT DO NOTHING`,
    [tenantId, JSON.stringify(mappings)],
  );
  await tx.query(
    `UPDATE accounts SET is_control = true
      WHERE tenant_id = $1 AND NOT is_control
        AND id IN (SELECT account_id FROM account_mappings WHERE tenant_id = $1 AND key = ANY($2::text[]))`,
    [tenantId, Object.keys(ACCOUNT_MAPPING_KEYS).filter(isControl)],
  );
}

export async function createChart(tx: Tx, tenantId: string) {
  await insertAccounts(tx, tenantId, DEFAULT_CHART);
  await insertMappings(tx, tenantId, DEFAULT_MAPPINGS);
}
