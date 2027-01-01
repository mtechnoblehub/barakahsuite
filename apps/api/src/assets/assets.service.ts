import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { assetTagProblem } from '@barakah/contracts';
import type {
  AccountMappingKey,
  assetCategorySchema,
  assetImportSchema,
  depreciationRunSchema,
  disposeAssetSchema,
  fixedAssetSchema,
  maintenanceLogSchema,
  transferAssetSchema,
  updateAssetCategorySchema,
  assetComponentSchema,
  updateFixedAssetSchema,
} from '@barakah/contracts';
import { day, money, readTable } from '../accounting/imports.logic.js';
import type { ImportResult } from '../accounting/imports.service.js';
import { accountNumbered, ensureMapped, fail, lagosDate } from '../accounting/shared.js';
import { AuditService } from '../audit/audit.service.js';
import { Clock } from '../common/clock.js';
import { DomainError } from '../common/domain-error.js';
import { PostingEngine } from '../core/ledger/posting.engine.js';
import { DbService, type Tx } from '../db/db.service.js';
import type { TableDoc } from '../reports/table-doc.js';
import {
  assetValue,
  depreciationOf,
  disposalOutcome,
  isFutureMonth,
  monthsLeft,
  periodEndDate,
  residualFromBps,
  type DepreciationMethod,
} from './assets.logic.js';
import { formatNaira } from '../notifications/format.js';

export interface AssetsActor {
  tenantId: string;
  userId: string;
  branchScope?: 'all' | string[];

  permissions?: ReadonlySet<string>;
}

export interface TagHolder {
  id: string;
  code: string;
  name: string;
  tagCode: string;
}

function canSeeAsset(a: AssetsActor, branchId: string | null): boolean {
  if (a.permissions && !a.permissions.has('assets:asset:read')) return false;
  const scope = a.branchScope;
  return !scope || scope === 'all' || !branchId || scope.includes(branchId);
}

export function tagTakenMessage(tag: string, holder: TagHolder | null): string {
  return holder
    ? `Tag code "${tag}" is already used by ${holder.code} — ${holder.name}`
    : `Tag code "${tag}" is already used by another asset you do not have access to`;
}

const tagTaken = (tag: string, holder: TagHolder | null) => {
  const msg = tagTakenMessage(tag, holder);
  return new DomainError('DUPLICATE_TAG_CODE', 409, msg, [
    { path: 'tagCode', message: msg, code: 'duplicate' },
  ]);
};

const isUnique = (e: unknown, constraint: string) =>
  (e as { code?: string; constraint?: string })?.code === '23505' &&
  (e as { constraint?: string }).constraint === constraint;

const isoDate = (v: unknown): string => {
  if (v instanceof Date) {
    return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`;
  }
  return String(v).slice(0, 10);
};

function assertBranchAllowed(
  branchScope: 'all' | string[] | undefined,
  branchId: string | null | undefined,
) {
  if (!branchScope || branchScope === 'all' || !branchId) return;
  if (!branchScope.includes(branchId)) {
    throw fail('FORBIDDEN', 403, 'You do not have access to assets in this branch');
  }
}

const DEFAULT_CATEGORIES = [
  {
    code: 'IT',
    name: 'IT & Computers',
    method: 'straight_line',
    life: 36,
    residualBps: 0,
    account: '1506',
  },
  {
    code: 'FURN',
    name: 'Office Furniture & Fittings',
    method: 'straight_line',
    life: 60,
    residualBps: 500,
    account: '1504',
  },
  {
    code: 'VEH',
    name: 'Motor Vehicles',
    method: 'reducing_balance',
    life: 48,
    residualBps: 1000,
    account: '1503',
  },
  {
    code: 'PLANT',
    name: 'Plant & Machinery',
    method: 'reducing_balance',
    life: 84,
    residualBps: 1000,
    account: '1507',
  },
  {
    code: 'BLDG',
    name: 'Buildings & Improvements',
    method: 'straight_line',
    life: 240,
    residualBps: 0,
    account: '1502',
  },
  // amortized, not depreciated: straight-line to its own accounts
  {
    code: 'INTANG',
    name: 'Intangible assets (software, licences)',
    method: 'straight_line',
    life: 36,
    residualBps: 0,
    account: '1601',
    intangible: true,
  },
] as const;

@Injectable()
export class AssetsService {
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(PostingEngine) private readonly posting: PostingEngine,
    @Inject(Clock) private readonly clock: Clock,
  ) {}

  private today() {
    return lagosDate(this.clock.now());
  }

  private async companyName(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const r = await tx.query(`SELECT name FROM tenants WHERE id=$1`, [tenantId]);
      return (r.rows[0]?.name as string) ?? 'Company';
    });
  }

  /** The code of the account chosen, or of the one mapped to `key` when none was. */
  private async accountCodeById(
    tx: Tx,
    id: string | null | undefined,
    key: AccountMappingKey,
  ): Promise<string> {
    const r = await tx.query(
      `SELECT code FROM accounts WHERE id = COALESCE($1::uuid, (SELECT account_id FROM account_mappings WHERE key=$2))`,
      [id ?? null, key],
    );
    if (!r.rows[0])
      throw fail('ACCOUNT_NOT_MAPPED', 422, `No account is set for "${key}" in the chart`);
    return r.rows[0].code as string;
  }

  // ---------------------------------------------------------------- categories (FA-002)

  private async ensureDefaultCategories(tx: Tx, tenantId: string) {
    const n = await tx.query(`SELECT COUNT(*)::int AS c FROM asset_categories`);
    if (Number(n.rows[0]!.c) > 0) return;
    const mapped = async (key: AccountMappingKey) =>
      ((await tx.query(`SELECT account_id AS id FROM account_mappings WHERE key=$1`, [key])).rows[0]
        ?.id as string | undefined) ?? null;
    // the framework chart has an account for each of these; the classic one keeps them all together
    const framework = (
      await tx.query(`SELECT 1 FROM tenant_settings WHERE chart_version = 'framework_v1'`)
    ).rowCount;
    const own = async (code: string) =>
      framework
        ? (((
            await tx.query(`SELECT id FROM accounts WHERE code=$1 AND type='asset' AND is_active`, [
              code,
            ])
          ).rows[0]?.id as string | undefined) ?? null)
        : null;
    for (const c of DEFAULT_CATEGORIES) {
      const intangible = 'intangible' in c && c.intangible;
      await tx.query(
        `INSERT INTO asset_categories
           (id, tenant_id, code, name, depreciation_method, useful_life_months, residual_value_bps,
            asset_class, asset_account_id, accum_dep_account_id, dep_expense_account_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING`,
        [
          randomUUID(),
          tenantId,
          c.code,
          c.name,
          c.method,
          c.life,
          c.residualBps,
          intangible ? 'intangible' : 'tangible',
          (await own(c.account)) ?? (intangible ? await mapped('INTANGIBLE_COST') : null),
          intangible ? await mapped('ACCUM_AMORTIZATION') : null,
          intangible ? await mapped('AMORTIZATION_EXPENSE') : null,
        ],
      );
    }
  }

  async listCategories(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      await this.ensureDefaultCategories(tx, tenantId);
      const r = await tx.query(
        `SELECT c.*, (SELECT COUNT(*)::int FROM fixed_assets a WHERE a.category_id = c.id) AS asset_count
           FROM asset_categories c WHERE c.is_active ORDER BY lower(c.name)`,
      );
      return {
        categories: r.rows.map((x) => ({
          id: x.id as string,
          code: (x.code as string | null) ?? null,
          name: x.name as string,
          depreciationMethod: x.depreciation_method as DepreciationMethod,
          usefulLifeMonths: Number(x.useful_life_months),
          residualValueBps: Number(x.residual_value_bps),
          assetAccountId: (x.asset_account_id as string | null) ?? null,
          accumDepAccountId: (x.accum_dep_account_id as string | null) ?? null,
          depExpenseAccountId: (x.dep_expense_account_id as string | null) ?? null,
          assetClass: ((x.asset_class as string | null) ?? 'tangible') as 'tangible' | 'intangible',
          assetCount: Number(x.asset_count),
        })),
      };
    });
  }

  async createCategory(a: AssetsActor, i: z.infer<typeof assetCategorySchema>) {
    try {
      return await this.db.forTenant(a.tenantId, async (tx) => {
        const id = randomUUID();
        await tx.query(
          `INSERT INTO asset_categories
             (id, tenant_id, code, name, depreciation_method, useful_life_months, residual_value_bps,
              asset_account_id, accum_dep_account_id, dep_expense_account_id, asset_class)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
          [
            id,
            a.tenantId,
            i.code?.trim() || null,
            i.name.trim(),
            // intangibles are amortized evenly over their life
            i.assetClass === 'intangible'
              ? 'straight_line'
              : (i.depreciationMethod ?? 'straight_line'),
            i.usefulLifeMonths,
            i.residualValueBps ?? 0,
            i.assetAccountId ?? null,
            i.accumDepAccountId ?? null,
            i.depExpenseAccountId ?? null,
            i.assetClass ?? 'tangible',
          ],
        );
        await this.audit.record(tx, {
          module: 'assets',
          action: 'category_created',
          entityType: 'asset_category',
          entityId: id,
          summary: `Asset category ${i.name.trim()} created`,
        });
        return { id, name: i.name.trim() };
      });
    } catch (e) {
      if (isUnique(e, 'asset_categories_name_live'))
        throw fail('DUPLICATE_CATEGORY', 409, 'An asset category with this name already exists');
      throw e;
    }
  }

  async updateCategory(a: AssetsActor, id: string, i: z.infer<typeof updateAssetCategorySchema>) {
    try {
      return await this.db.forTenant(a.tenantId, async (tx) => {
        const cur = (await tx.query(`SELECT * FROM asset_categories WHERE id=$1 FOR UPDATE`, [id]))
          .rows[0];
        if (!cur) throw fail('CATEGORY_NOT_FOUND', 404, 'Asset category not found');
        const nextName = i.name?.trim() ?? (cur.name as string);
        await tx.query(
          `UPDATE asset_categories
              SET code=$2, name=$3, depreciation_method=$4, useful_life_months=$5, residual_value_bps=$6,
                  asset_account_id=$7, accum_dep_account_id=$8, dep_expense_account_id=$9, is_active=$10,
                  asset_class=$11, updated_at=now()
            WHERE id=$1`,
          [
            id,
            i.code !== undefined ? i.code?.trim() || null : cur.code,
            nextName,
            i.depreciationMethod ?? cur.depreciation_method,
            i.usefulLifeMonths ?? cur.useful_life_months,
            i.residualValueBps ?? cur.residual_value_bps,
            i.assetAccountId !== undefined ? i.assetAccountId : cur.asset_account_id,
            i.accumDepAccountId !== undefined ? i.accumDepAccountId : cur.accum_dep_account_id,
            i.depExpenseAccountId !== undefined
              ? i.depExpenseAccountId
              : cur.dep_expense_account_id,
            i.isActive ?? cur.is_active,
            i.assetClass ?? cur.asset_class,
          ],
        );
        await this.audit.record(tx, {
          module: 'assets',
          action: 'category_updated',
          entityType: 'asset_category',
          entityId: id,
          summary: `Asset category ${nextName} updated`,
        });
        return { id, name: nextName };
      });
    } catch (e) {
      if (isUnique(e, 'asset_categories_name_live'))
        throw fail('DUPLICATE_CATEGORY', 409, 'An asset category with this name already exists');
      throw e;
    }
  }

  // ---------------------------------------------------------------- asset register (FA-001, FA-005)

  async listAssets(
    tenantId: string,
    q: {
      status?: string;
      categoryId?: string;
      search?: string;
      acquisitionType?: string;
      limit?: number;
      offset?: number;
    },
    branchScope: 'all' | string[] = 'all',
  ) {
    const allowedBranches = branchScope === 'all' ? null : branchScope;
    const limit = Math.min(Math.max(q.limit ?? 50, 1), 200);
    const offset = Math.max(q.offset ?? 0, 0);
    return this.db.forTenant(tenantId, async (tx) => {
      const s = q.search?.trim() || null;
      const r = await tx.query(
        `SELECT a.*, c.name AS category_name, b.name AS branch_name, e.full_name AS custodian_name,
                sup.name AS supplier_name
           FROM fixed_assets a
           JOIN asset_categories c ON c.id = a.category_id
           LEFT JOIN branches b ON b.id = a.branch_id
           LEFT JOIN employees e ON e.id = a.custodian_id
           LEFT JOIN contacts sup ON sup.id = a.supplier_id
          WHERE ($1::text IS NULL OR a.status = $1)
            AND ($2::uuid IS NULL OR a.category_id = $2)
            AND ($3::text IS NULL OR a.code ILIKE '%' || $3 || '%' OR a.name ILIKE '%' || $3 || '%'
                 OR a.serial_number ILIKE '%' || $3 || '%' OR a.tag_code ILIKE '%' || $3 || '%')
            AND ($4::uuid[] IS NULL OR a.branch_id IS NULL OR a.branch_id = ANY($4))
            AND ($7::text IS NULL OR a.acquisition_type = $7)
          ORDER BY lower(a.code)
          LIMIT $5 OFFSET $6`,
        [
          q.status ?? null,
          q.categoryId ?? null,
          s,
          allowedBranches,
          limit + 1,
          offset,
          q.acquisitionType ?? null,
        ],
      );
      const more = r.rows.length > limit;
      const pageRows = more ? r.rows.slice(0, limit) : r.rows;
      return {
        more,
        assets: pageRows.map((x) => {
          const value = assetValue(x);
          return {
            id: x.id as string,
            code: x.code as string,
            tagCode: (x.tag_code as string | null) ?? null,
            name: x.name as string,
            categoryId: x.category_id as string,
            categoryName: x.category_name as string,
            purchaseDate: isoDate(x.purchase_date),
            capitalisationDate: isoDate(x.capitalisation_date),
            purchaseCost: String(x.purchase_cost),
            revaluation: value.revaluation.toString(),
            impairment: value.impairment.toString(),
            residualValue: String(x.residual_value),
            usefulLifeMonths: Number(x.useful_life_months),
            depreciationMethod: x.depreciation_method as DepreciationMethod,
            accumulatedDepreciation: value.accumulated.toString(),
            netBookValue: value.carrying.toString(),
            supplierName: (x.supplier_name as string | null) ?? null,
            branchId: (x.branch_id as string | null) ?? null,
            branchName: (x.branch_name as string | null) ?? null,
            location: (x.location as string | null) ?? null,
            custodianId: (x.custodian_id as string | null) ?? null,
            custodianName: (x.custodian_name as string | null) ?? null,
            serialNumber: (x.serial_number as string | null) ?? null,
            status: x.status as string,
            acquisitionType: x.acquisition_type as string,
            donorName: (x.donor_name as string | null) ?? null,
          };
        }),
      };
    });
  }

  private async getAssetIn(tx: Tx, id: string) {
    const r = await tx.query(
      `SELECT a.*, c.name AS category_name, b.name AS branch_name, e.full_name AS custodian_name,
              sup.name AS supplier_name
         FROM fixed_assets a
         JOIN asset_categories c ON c.id = a.category_id
         LEFT JOIN branches b ON b.id = a.branch_id
         LEFT JOIN employees e ON e.id = a.custodian_id
         LEFT JOIN contacts sup ON sup.id = a.supplier_id
        WHERE a.id=$1`,
      [id],
    );
    const x = r.rows[0];
    if (!x) throw fail('ASSET_NOT_FOUND', 404, 'Fixed asset not found');
    const parts = await tx.query(
      `SELECT * FROM fixed_assets WHERE parent_id = $1 ORDER BY lower(code)`,
      [id],
    );
    const parent = x.parent_id
      ? (await tx.query(`SELECT id, code, name FROM fixed_assets WHERE id = $1`, [x.parent_id]))
          .rows[0]
      : null;
    const [depLines, transfers, maint] = await Promise.all([
      tx.query(
        `SELECT dl.*, dr.period_year, dr.period_month, dr.run_date::text AS run_date
           FROM depreciation_lines dl
           JOIN depreciation_runs dr ON dr.id = dl.run_id
          WHERE dl.asset_id=$1
          ORDER BY dr.period_year DESC, dr.period_month DESC`,
        [id],
      ),
      tx.query(
        `SELECT t.*, fb.name AS from_branch, tb.name AS to_branch,
                fe.full_name AS from_custodian, te.full_name AS to_custodian
           FROM asset_transfers t
           LEFT JOIN branches fb ON fb.id = t.from_branch_id
           LEFT JOIN branches tb ON tb.id = t.to_branch_id
           LEFT JOIN employees fe ON fe.id = t.from_custodian_id
           LEFT JOIN employees te ON te.id = t.to_custodian_id
          WHERE t.asset_id=$1 ORDER BY t.transfer_date DESC, t.created_at DESC`,
        [id],
      ),
      tx.query(
        `SELECT * FROM asset_maintenance_logs WHERE asset_id=$1 ORDER BY maintenance_date DESC, created_at DESC`,
        [id],
      ),
    ]);

    const value = assetValue(x);
    return {
      id: x.id as string,
      code: x.code as string,
      tagCode: (x.tag_code as string | null) ?? null,
      name: x.name as string,
      categoryId: x.category_id as string,
      categoryName: x.category_name as string,
      purchaseDate: isoDate(x.purchase_date),
      capitalisationDate: isoDate(x.capitalisation_date),
      purchaseCost: String(x.purchase_cost),
      revaluation: value.revaluation.toString(),
      impairment: value.impairment.toString(),
      residualValue: String(x.residual_value),
      usefulLifeMonths: Number(x.useful_life_months),
      depreciationMethod: x.depreciation_method as DepreciationMethod,
      accumulatedDepreciation: value.accumulated.toString(),
      netBookValue: value.carrying.toString(),
      supplierId: (x.supplier_id as string | null) ?? null,
      supplierName: (x.supplier_name as string | null) ?? null,
      billId: (x.bill_id as string | null) ?? null,
      branchId: (x.branch_id as string | null) ?? null,
      branchName: (x.branch_name as string | null) ?? null,
      location: (x.location as string | null) ?? null,
      custodianId: (x.custodian_id as string | null) ?? null,
      custodianName: (x.custodian_name as string | null) ?? null,
      serialNumber: (x.serial_number as string | null) ?? null,
      status: x.status as string,
      acquisitionType: x.acquisition_type as string,
      donorName: (x.donor_name as string | null) ?? null,
      capitalisationJournalId: (x.capitalisation_journal_id as string | null) ?? null,
      disposalDate: x.disposal_date ? isoDate(x.disposal_date) : null,
      disposalProceeds: x.disposal_proceeds !== null ? String(x.disposal_proceeds) : null,
      disposalGainLoss: x.disposal_gain_loss !== null ? String(x.disposal_gain_loss) : null,
      disposalReason: (x.disposal_reason as string | null) ?? null,
      disposalJournalId: (x.disposal_journal_id as string | null) ?? null,
      notes: (x.notes as string | null) ?? null,
      parent: parent
        ? { id: parent.id as string, code: parent.code as string, name: parent.name as string }
        : null,
      components: parts.rows.map((p) => ({
        id: p.id as string,
        code: p.code as string,
        name: p.name as string,
        purchaseCost: String(p.purchase_cost),
        netBookValue: assetValue(p).carrying.toString(),
        usefulLifeMonths: Number(p.dep_life_months ?? p.useful_life_months),
        status: p.status as string,
      })),
      depreciationHistory: depLines.rows.map((d) => ({
        id: d.id as string,
        period: `${d.period_year}-${String(d.period_month).padStart(2, '0')}`,
        runDate: d.run_date as string,
        amount: String(d.amount),
        accumulatedAfter: String(d.accumulated_after),
        netBookValueAfter: String(d.net_book_value_after),
      })),
      transfers: transfers.rows.map((t) => ({
        id: t.id as string,
        transferDate: isoDate(t.transfer_date),
        fromBranch: (t.from_branch as string | null) ?? null,
        toBranch: (t.to_branch as string | null) ?? null,
        fromCustodian: (t.from_custodian as string | null) ?? null,
        toCustodian: (t.to_custodian as string | null) ?? null,
        fromLocation: (t.from_location as string | null) ?? null,
        toLocation: (t.to_location as string | null) ?? null,
        reason: (t.reason as string | null) ?? null,
      })),
      maintenanceLogs: maint.rows.map((m) => ({
        id: m.id as string,
        maintenanceDate: isoDate(m.maintenance_date),
        nextDueDate: m.next_due_date ? isoDate(m.next_due_date) : null,
        description: m.description as string,
        cost: String(m.cost),
        capitalise: Boolean(m.capitalise),
        journalId: (m.journal_id as string | null) ?? null,
      })),
    };
  }

  getAsset(tenantId: string, id: string, branchScope: 'all' | string[] = 'all') {
    return this.db.forTenant(tenantId, async (tx) => {
      const asset = await this.getAssetIn(tx, id);
      assertBranchAllowed(branchScope, asset.branchId);
      return asset;
    });
  }

  // ---------------------------------------------------------------- asset tag codes (labelling)

  private async findTagHolder(
    tx: Tx,
    a: AssetsActor,
    tag: string,
    exceptId?: string,
  ): Promise<{ holder: TagHolder | null; taken: boolean }> {
    const r = await tx.query(
      `SELECT id, code, name, tag_code, branch_id FROM fixed_assets
        WHERE lower(tag_code) = lower($1) AND ($2::uuid IS NULL OR id <> $2)
        LIMIT 1`,
      [tag, exceptId ?? null],
    );
    const x = r.rows[0];
    if (!x) return { holder: null, taken: false };
    const holder = canSeeAsset(a, (x.branch_id as string | null) ?? null)
      ? {
          id: x.id as string,
          code: x.code as string,
          name: x.name as string,
          tagCode: x.tag_code as string,
        }
      : null;
    return { holder, taken: true };
  }

  private async assertTagFree(tx: Tx, a: AssetsActor, tag: string, exceptId?: string) {
    const { holder, taken } = await this.findTagHolder(tx, a, tag, exceptId);
    if (taken) throw tagTaken(tag, holder);
  }

  async checkTag(a: AssetsActor, tag: string, exceptId?: string) {
    const problem = assetTagProblem(tag);
    if (problem) return { tagCode: tag.trim(), available: false, problem, holder: null };
    return this.db.forTenant(a.tenantId, async (tx) => {
      const { holder, taken } = await this.findTagHolder(tx, a, tag.trim(), exceptId);
      return {
        tagCode: tag.trim(),
        available: !taken,
        problem: taken ? tagTakenMessage(tag.trim(), holder) : null,
        holder,
      };
    });
  }

  async suggestTag(a: AssetsActor, q: { prefix?: string; categoryId?: string }) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      let prefix = (q.prefix ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (!prefix && q.categoryId) {
        const c = await tx.query(`SELECT code FROM asset_categories WHERE id=$1`, [q.categoryId]);
        prefix = String(c.rows[0]?.code ?? '')
          .toUpperCase()
          .replace(/[^A-Z0-9]/g, '');
      }
      prefix = (prefix || 'AST').slice(0, 12);
      // The prefix is letters and digits only, so it is safe inside the pattern.
      const r = await tx.query(
        `SELECT substring(tag_code FROM '[0-9]+$') AS n FROM fixed_assets
          WHERE tag_code ~* ('^' || $1 || '-[0-9]+$')`,
        [prefix],
      );
      let max = 0n;
      let width = 4;
      for (const row of r.rows) {
        const n = String(row.n);
        if (BigInt(n) > max) max = BigInt(n);
        width = Math.max(width, n.length);
      }
      const next = `${prefix}-${(max + 1n).toString().padStart(width, '0')}`;
      return { tagCode: next, prefix };
    });
  }

  async getAssetByTag(a: AssetsActor, tag: string) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const r = await tx.query(`SELECT id FROM fixed_assets WHERE lower(tag_code) = lower($1)`, [
        tag.trim(),
      ]);
      if (!r.rows[0])
        throw fail('ASSET_NOT_FOUND', 404, `No asset has the tag code "${tag.trim()}"`);
      const asset = await this.getAssetIn(tx, r.rows[0].id as string);
      assertBranchAllowed(a.branchScope, asset.branchId);
      return asset;
    });
  }

  async createAsset(a: AssetsActor, i: z.infer<typeof fixedAssetSchema>) {
    assertBranchAllowed(a.branchScope, i.branchId);
    const capDate = i.capitalisationDate ?? i.purchaseDate;
    if (capDate < i.purchaseDate) {
      throw fail(
        'INVALID_CAPITALISATION_DATE',
        422,
        'Capitalisation date cannot be earlier than purchase date',
      );
    }
    try {
      return await this.db.forTenant(a.tenantId, async (tx) => {
        const cat = (await tx.query(`SELECT * FROM asset_categories WHERE id=$1`, [i.categoryId]))
          .rows[0];
        if (!cat) throw fail('CATEGORY_NOT_FOUND', 404, 'Asset category not found');
        const tagCode = i.tagCode?.trim() || null;
        if (tagCode) await this.assertTagFree(tx, a, tagCode);

        const residual =
          i.residualValue !== undefined
            ? i.residualValue
            : residualFromBps(i.purchaseCost, Number(cat.residual_value_bps));
        if (residual > i.purchaseCost) {
          throw fail('INVALID_RESIDUAL', 422, 'Residual value cannot exceed purchase cost');
        }
        const usefulLife = i.usefulLifeMonths ?? Number(cat.useful_life_months);
        const method = i.depreciationMethod ?? (cat.depreciation_method as DepreciationMethod);
        const id = randomUUID();
        const acquisition = i.acquisitionType ?? 'purchased';
        const donorName = acquisition === 'donated' ? i.donorName?.trim() || null : null;

        let capJournalId: string | null = null;
        if (i.postCapitalisation && !i.billId) {
          const assetAccCode = await this.accountCodeById(
            tx,
            cat.asset_account_id as string | null,
            cat.asset_class === 'intangible' ? 'INTANGIBLE_COST' : 'FIXED_ASSET_COST',
          );
          // a donated asset is income in kind, not money paid out of the bank
          const contraCode = await this.accountCodeById(
            tx,
            i.contraAccountId,
            acquisition === 'donated' ? 'DONATED_ASSET_INCOME' : 'BANK_DEFAULT',
          );
          const posted = await this.posting.post(tx, a.tenantId, {
            entryDate: capDate,
            sourceType: 'asset_capitalisation',
            sourceId: id,
            branchId: i.branchId ?? undefined,
            currency: 'NGN',
            memo: `Capitalise fixed asset ${i.code.trim()} — ${i.name.trim()}`,
            postedBy: a.userId,
            lines: [
              {
                accountCode: assetAccCode,
                debit: i.purchaseCost,
                memo: `${i.code.trim()} — ${i.name.trim()}`,
              },
              {
                accountCode: contraCode,
                credit: i.purchaseCost,
                memo: `${acquisition === 'donated' ? `Asset donated${donorName ? ` by ${donorName}` : ''}` : acquisition === 'built' ? 'Asset built' : 'Asset purchase'} — ${i.code.trim()}`,
              },
            ],
          });
          capJournalId = posted.id;
        }

        await tx.query(
          `INSERT INTO fixed_assets
             (id, tenant_id, code, name, category_id, purchase_date, capitalisation_date,
              purchase_cost, residual_value, useful_life_months, depreciation_method,
              supplier_id, bill_id, branch_id, location, custodian_id, serial_number,
              capitalisation_journal_id, notes, created_by, tag_code, acquisition_type, donor_name)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23)`,
          [
            id,
            a.tenantId,
            i.code.trim().toUpperCase(),
            i.name.trim(),
            i.categoryId,
            i.purchaseDate,
            capDate,
            i.purchaseCost.toString(),
            residual.toString(),
            usefulLife,
            method,
            i.supplierId ?? null,
            i.billId ?? null,
            i.branchId ?? null,
            i.location?.trim() || null,
            i.custodianId ?? null,
            i.serialNumber?.trim() || null,
            capJournalId,
            i.notes?.trim() || null,
            a.userId,
            tagCode,
            acquisition,
            donorName,
          ],
        );

        await this.audit.record(tx, {
          module: 'assets',
          action: 'asset_created',
          entityType: 'fixed_asset',
          entityId: id,
          summary: `Fixed asset ${i.code.trim().toUpperCase()} (${i.name.trim()}) registered${
            tagCode ? ` with tag ${tagCode}` : ''
          }`,
        });

        return this.getAssetIn(tx, id);
      });
    } catch (e) {
      if (isUnique(e, 'fixed_assets_code_uniq'))
        throw fail('DUPLICATE_ASSET_CODE', 409, 'Another fixed asset already uses this code');
      // Two people saving the same tag at once: the second is refused by the index.
      if (isUnique(e, 'fixed_assets_tag_code_uniq')) throw tagTaken(i.tagCode!.trim(), null);
      throw e;
    }
  }

  /** An asset the business built itself, whose cost is in the books already. */
  async registerBuilt(
    tx: Tx,
    a: AssetsActor,
    i: {
      accountId: string;
      categoryId?: string;
      code: string;
      name: string;
      cost: bigint;
      date: string;
      usefulLifeMonths?: number;
      residual?: bigint;
      entryId: string;
      notes: string;
    },
  ): Promise<{ id: string; code: string }> {
    await this.ensureDefaultCategories(tx, a.tenantId);
    const fits = (
      await tx.query(
        `SELECT c.* FROM asset_categories c
          WHERE c.is_active AND ($2::uuid IS NULL OR c.id = $2)
            AND COALESCE(c.asset_account_id, (SELECT m.account_id FROM account_mappings m
                  WHERE m.key = CASE WHEN c.asset_class = 'intangible' THEN 'INTANGIBLE_COST' ELSE 'FIXED_ASSET_COST' END)) = $1
          ORDER BY c.name`,
        [i.accountId, i.categoryId ?? null],
      )
    ).rows;
    if (!fits.length)
      throw fail(
        'NO_ASSET_CATEGORY',
        422,
        i.categoryId
          ? 'That asset category uses a different account from this project'
          : 'No asset category uses the account of this project. Add one under Assets first, so it can be depreciated',
      );
    if (fits.length > 1)
      throw fail(
        'CATEGORY_REQUIRED',
        422,
        `Choose the asset category: ${fits.map((c) => c.name).join(', ')}`,
      );
    const cat = fits[0]!;
    const residual = i.residual ?? residualFromBps(i.cost, Number(cat.residual_value_bps));
    if (residual > i.cost)
      throw fail('INVALID_RESIDUAL', 422, 'Residual value cannot exceed the cost');
    const id = randomUUID();
    const code = i.code.trim().toUpperCase();
    if (
      (await tx.query(`SELECT 1 FROM fixed_assets WHERE lower(btrim(code)) = lower($1)`, [code]))
        .rowCount
    )
      throw fail('DUPLICATE_ASSET_CODE', 409, 'Another fixed asset already uses this code');
    await tx.query(
      `INSERT INTO fixed_assets
         (id, tenant_id, code, name, category_id, purchase_date, capitalisation_date, purchase_cost, residual_value,
          useful_life_months, depreciation_method, capitalisation_journal_id, notes, created_by, acquisition_type)
       VALUES ($1,$2,$3,$4,$5,$6,$6,$7,$8,$9,$10,$11,$12,$13,'built')`,
      [
        id,
        a.tenantId,
        code,
        i.name,
        cat.id,
        i.date,
        i.cost.toString(),
        residual.toString(),
        i.usefulLifeMonths ?? Number(cat.useful_life_months),
        cat.depreciation_method,
        i.entryId,
        i.notes,
        a.userId,
      ],
    );
    await this.audit.record(tx, {
      module: 'assets',
      action: 'asset_created',
      entityType: 'fixed_asset',
      entityId: id,
      summary: `Fixed asset ${code} (${i.name}) registered. ${i.notes}`,
    });
    return { id, code };
  }

  /** The account an asset's cost sits in, and the asset itself, locked. */
  private async valuedAsset(tx: Tx, id: string) {
    const x = (
      await tx.query(
        `SELECT a.*, c.asset_class, COALESCE(c.asset_account_id, (SELECT m.account_id FROM account_mappings m
                  WHERE m.key = CASE WHEN c.asset_class = 'intangible' THEN 'INTANGIBLE_COST' ELSE 'FIXED_ASSET_COST' END)) AS cost_account_id
           FROM fixed_assets a JOIN asset_categories c ON c.id = a.category_id WHERE a.id = $1 FOR UPDATE OF a`,
        [id],
      )
    ).rows[0];
    if (!x) throw fail('ASSET_NOT_FOUND', 404, 'Fixed asset not found');
    return x;
  }

  /** Assets in use whose cost sits in an account: a change in its value has to say which of them it is about. */
  async inAccount(tx: Tx, accountId: string): Promise<number> {
    const r = await tx.query(
      `SELECT COUNT(*) AS n FROM fixed_assets a JOIN asset_categories c ON c.id = a.category_id
        WHERE a.status IN ('active','under_maintenance')
          AND COALESCE(c.asset_account_id, (SELECT m.account_id FROM account_mappings m
                WHERE m.key = CASE WHEN c.asset_class = 'intangible' THEN 'INTANGIBLE_COST' ELSE 'FIXED_ASSET_COST' END)) = $1`,
      [accountId],
    );
    return Number(r.rows[0].n);
  }

  /**
   * A valuation or an impairment reaches the register here. From this day what the asset is worth, less its value at the
   * end, is spread over the months it has left; what was depreciated before stays as it was.
   */
  async remeasure(
    tx: Tx,
    i: {
      assetId: string;
      kind: 'revaluation_up' | 'impairment';
      amount: bigint;
      date: string;
      monthsLeft?: number;
    },
  ) {
    const x = await this.valuedAsset(tx, i.assetId);
    if (x.status !== 'active' && x.status !== 'under_maintenance')
      throw fail('ASSET_CLOSED', 409, `${x.code} is no longer in use`);
    if (i.date < isoDate(x.capitalisation_date))
      throw fail('INVALID_DATE', 422, `${x.code} was not in use yet on ${i.date}`);
    const before = assetValue(x);
    const up = i.kind === 'revaluation_up';
    if (!up && i.amount > before.carrying)
      throw fail(
        'EXCEEDS_CARRYING',
        422,
        `${x.code} is only worth ${formatNaira(before.carrying)} in the books`,
      );
    const months = i.monthsLeft ?? monthsLeft(x) ?? (up ? null : 1);
    if (months === null)
      throw fail(
        'LIFE_REQUIRED',
        422,
        `${x.code} is fully depreciated. Say how many more months it will be used`,
      );
    const base = up ? before.carrying + i.amount : before.carrying - i.amount;
    await tx.query(
      `UPDATE fixed_assets
          SET revaluation_kobo = revaluation_kobo + $2, impairment_kobo = impairment_kobo + $3,
              dep_base_kobo = $4, dep_life_months = $5, updated_at = now()
        WHERE id = $1`,
      [
        i.assetId,
        (up ? i.amount : 0n).toString(),
        (up ? 0n : i.amount).toString(),
        base.toString(),
        months,
      ],
    );
    return {
      code: x.code as string,
      name: x.name as string,
      branchId: (x.branch_id as string | null) ?? undefined,
      costAccountId: x.cost_account_id as string,
      baseAfter: base,
      baseBefore: (x.dep_base_kobo as string | null) ?? null,
      lifeBefore: (x.dep_life_months as number | null) ?? null,
    };
  }

  /** Takes a change in value back. Depreciation already recorded stays, and later months follow the value before. */
  async undoRemeasure(
    tx: Tx,
    r: {
      assetId: string;
      kind: 'revaluation_up' | 'impairment';
      amount: bigint;
      baseAfter: bigint;
      baseBefore: string | null;
      lifeBefore: number | null;
    },
  ) {
    const x = await this.valuedAsset(tx, r.assetId);
    if (x.status !== 'active' && x.status !== 'under_maintenance')
      throw fail('ASSET_CLOSED', 409, `${x.code} is no longer in use, so its value cannot change`);
    const up = r.kind === 'revaluation_up';
    const now = assetValue(x);
    if (up && now.gross - r.amount - now.impairment < now.accumulated)
      throw fail(
        'USED_SINCE',
        409,
        `More of ${x.code} has been depreciated than it would be worth without this change`,
      );
    // costs added to the asset since then belong to its basis too
    const base =
      r.baseBefore === null
        ? null
        : (BigInt(r.baseBefore) + BigInt(x.dep_base_kobo) - r.baseAfter).toString();
    await tx.query(
      `UPDATE fixed_assets
          SET revaluation_kobo = revaluation_kobo - $2, impairment_kobo = impairment_kobo - $3,
              dep_base_kobo = $4, dep_life_months = $5, updated_at = now()
        WHERE id = $1`,
      [
        r.assetId,
        (up ? r.amount : 0n).toString(),
        (up ? 0n : r.amount).toString(),
        base,
        r.lifeBefore,
      ],
    );
  }

  /** Takes an asset a project ended as out of the register, as long as nothing else has happened to it. */
  async removeBuilt(tx: Tx, id: string, cost: bigint) {
    const x = await this.valuedAsset(tx, id);
    const touched = await tx.query(
      `SELECT 1 FROM depreciation_lines WHERE asset_id = $1
       UNION ALL SELECT 1 FROM asset_transfers WHERE asset_id = $1
       UNION ALL SELECT 1 FROM asset_maintenance_logs WHERE asset_id = $1
       UNION ALL SELECT 1 FROM asset_revaluations WHERE asset_id = $1
       UNION ALL SELECT 1 FROM attachments WHERE entity_type = 'fixed_asset' AND entity_id = $1 LIMIT 1`,
      [id],
    );
    if (touched.rowCount || BigInt(x.purchase_cost) !== cost || x.status !== 'active')
      throw fail(
        'USED_SINCE',
        409,
        `${x.code} has been depreciated or changed since. Dispose of the asset instead`,
      );
    await tx.query(`UPDATE capital_wip_projects SET asset_id = NULL WHERE asset_id = $1`, [id]);
    await tx.query(`DELETE FROM fixed_assets WHERE id = $1`, [id]);
    await this.audit.record(tx, {
      module: 'assets',
      action: 'asset_removed',
      entityType: 'fixed_asset',
      entityId: id,
      summary: `Fixed asset ${x.code} (${x.name}) taken out of the register`,
    });
  }

  /**
   * Gives a part of an asset a cost and a life of its own. Its share of the depreciation goes with it, both stay in the
   * same accounts, and so nothing in the books changes.
   */
  async addComponent(a: AssetsActor, id: string, i: z.infer<typeof assetComponentSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const x = await this.valuedAsset(tx, id);
      assertBranchAllowed(a.branchScope, x.branch_id as string | null);
      if (x.status !== 'active' && x.status !== 'under_maintenance')
        throw fail('ASSET_CLOSED', 409, `${x.code} is no longer in use`);
      if (x.parent_id) throw fail('IS_A_PART', 409, `${x.code} is a part of another asset already`);
      const v = assetValue(x);
      if (v.revaluation !== 0n || v.impairment !== 0n || x.dep_base_kobo !== null)
        throw fail(
          'ASSET_REVALUED',
          409,
          `The value of ${x.code} was changed after it was bought, so it can no longer be split`,
        );
      const cost = BigInt(i.cost);
      const whole = BigInt(x.purchase_cost);
      if (cost >= whole)
        throw fail(
          'INVALID_COST',
          422,
          `A part must cost less than the whole asset, which is ${formatNaira(whole)}`,
        );
      const share = (n: bigint) => (n * cost) / whole;
      const accumulated = share(v.accumulated);
      const residual = share(BigInt(x.residual_value));
      const code = i.code.toUpperCase();
      if (
        (await tx.query(`SELECT 1 FROM fixed_assets WHERE lower(btrim(code)) = lower($1)`, [code]))
          .rowCount
      )
        throw fail('DUPLICATE_ASSET_CODE', 409, 'Another fixed asset already uses this code');
      const partId = randomUUID();
      await tx.query(
        `INSERT INTO fixed_assets
           (id, tenant_id, code, name, category_id, purchase_date, capitalisation_date, purchase_cost, residual_value,
            useful_life_months, depreciation_method, accumulated_depreciation, dep_base_kobo, dep_life_months,
            supplier_id, bill_id, branch_id, location, custodian_id, capitalisation_journal_id, created_by,
            acquisition_type, donor_name, status, parent_id)
         SELECT $2, tenant_id, $3, $4, category_id, purchase_date, capitalisation_date, $5, $6, $7, 'straight_line', $8, $9, $7,
                supplier_id, bill_id, branch_id, location, custodian_id, capitalisation_journal_id, $10,
                acquisition_type, donor_name, status, id
           FROM fixed_assets WHERE id = $1`,
        [
          id,
          partId,
          code,
          i.name,
          cost.toString(),
          residual.toString(),
          i.monthsLeft,
          accumulated.toString(),
          (cost - accumulated).toString(),
          a.userId,
        ],
      );
      await tx.query(
        `UPDATE fixed_assets SET purchase_cost = purchase_cost - $2, residual_value = residual_value - $3,
                accumulated_depreciation = accumulated_depreciation - $4, updated_at = now() WHERE id = $1`,
        [id, cost.toString(), residual.toString(), accumulated.toString()],
      );
      await this.audit.record(tx, {
        module: 'assets',
        action: 'asset_part_added',
        entityType: 'fixed_asset',
        entityId: id,
        summary: `${code} (${i.name}) split from ${x.code} at a cost of ${formatNaira(cost)}`,
      });
      return this.getAssetIn(tx, id);
    });
  }

  /** Joins a part back to its asset, as long as nothing has happened to the part since it was split. */
  async joinComponent(a: AssetsActor, id: string, partId: string) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const x = await this.valuedAsset(tx, id);
      assertBranchAllowed(a.branchScope, x.branch_id as string | null);
      const part = await this.valuedAsset(tx, partId);
      if (part.parent_id !== id)
        throw fail('NOT_A_PART', 404, `${part.code} is not a part of ${x.code}`);
      if (x.status !== 'active' && x.status !== 'under_maintenance')
        throw fail('ASSET_CLOSED', 409, `${x.code} is no longer in use`);
      const cost = BigInt(part.purchase_cost);
      if (x.dep_base_kobo !== null)
        throw fail('ASSET_REVALUED', 409, `The value of ${x.code} was changed since the split`);
      const accumulated = BigInt(part.accumulated_depreciation);
      const residual = BigInt(part.residual_value);
      await this.removeBuilt(tx, partId, cost);
      await tx.query(
        `UPDATE fixed_assets SET purchase_cost = purchase_cost + $2, residual_value = residual_value + $3,
                accumulated_depreciation = accumulated_depreciation + $4, updated_at = now() WHERE id = $1`,
        [id, cost.toString(), residual.toString(), accumulated.toString()],
      );
      return this.getAssetIn(tx, id);
    });
  }

  async updateAsset(a: AssetsActor, id: string, i: z.infer<typeof updateFixedAssetSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const cur = (await tx.query(`SELECT * FROM fixed_assets WHERE id=$1 FOR UPDATE`, [id]))
        .rows[0];
      if (!cur) throw fail('ASSET_NOT_FOUND', 404, 'Fixed asset not found');
      assertBranchAllowed(a.branchScope, cur.branch_id as string | null);
      if (cur.status === 'disposed' || cur.status === 'written_off') {
        throw fail('ASSET_CLOSED', 409, `Cannot edit an asset that is already ${cur.status}`);
      }
      const oldTag = (cur.tag_code as string | null) ?? null;
      const newTag = i.tagCode !== undefined ? i.tagCode?.trim() || null : oldTag;
      if (newTag && newTag !== oldTag) await this.assertTagFree(tx, a, newTag, id);
      try {
        await tx.query(
          `UPDATE fixed_assets
              SET name=$2, location=$3, custodian_id=$4, serial_number=$5, status=$6, notes=$7,
                  tag_code=$8, updated_at=now()
            WHERE id=$1`,
          [
            id,
            i.name?.trim() ?? cur.name,
            i.location !== undefined ? i.location?.trim() || null : cur.location,
            i.custodianId !== undefined ? i.custodianId : cur.custodian_id,
            i.serialNumber !== undefined ? i.serialNumber?.trim() || null : cur.serial_number,
            i.status ?? cur.status,
            i.notes !== undefined ? i.notes?.trim() || null : cur.notes,
            newTag,
          ],
        );
      } catch (e) {
        // Two people saving the same tag at once: the second is refused by the index.
        if (isUnique(e, 'fixed_assets_tag_code_uniq')) throw tagTaken(newTag!, null);
        throw e;
      }
      await this.audit.record(tx, {
        module: 'assets',
        action: 'asset_updated',
        entityType: 'fixed_asset',
        entityId: id,
        summary:
          newTag !== oldTag
            ? `Fixed asset ${cur.code} updated; tag code ${oldTag ?? '(none)'} → ${newTag ?? '(none)'}`
            : `Fixed asset ${cur.code} updated`,
      });
      return this.getAssetIn(tx, id);
    });
  }

  // ---------------------------------------------------------------- bulk import

  async importCsv(a: AssetsActor, i: z.infer<typeof assetImportSchema>): Promise<ImportResult> {
    let t;
    try {
      t = readTable(
        i.csv,
        {
          code: ['Asset Code', 'Code', 'Asset No', 'Asset number'],
          name: ['Name', 'Asset Name', 'Asset', 'Description'],
          category: ['Category', 'Asset Category', 'Class'],
          purchaseDate: ['Purchase Date', 'Date Purchased', 'Acquisition Date', 'Date'],
          cost: ['Purchase Cost', 'Cost', 'Amount'],
          tag: ['Tag Code', 'Asset Tag Code', 'Asset Tag', 'Tag', 'Label'],
          serial: ['Serial Number', 'Serial', 'Serial No'],
          branch: ['Branch'],
          location: ['Location'],
          residual: ['Residual Value', 'Salvage Value'],
          life: ['Useful Life (months)', 'Useful Life', 'Life (months)'],
          notes: ['Notes'],
        },
        ['code', 'name', 'category', 'purchaseDate', 'cost'],
      );
    } catch (e) {
      throw fail('INVALID_CSV', 422, (e as Error).message);
    }
    const ref = await this.db.forTenant(a.tenantId, async (tx) => {
      await this.ensureDefaultCategories(tx, a.tenantId);
      const [cats, branches, assets] = await Promise.all([
        tx.query(`SELECT id, code, name FROM asset_categories WHERE is_active`),
        tx.query(`SELECT id, code, name FROM branches`),
        tx.query(`SELECT id, code, name, tag_code, branch_id FROM fixed_assets`),
      ]);
      return { cats: cats.rows, branches: branches.rows, assets: assets.rows };
    });
    const byKey = (rows: Array<Record<string, unknown>>) => {
      const m = new Map<string, string>();
      for (const r of rows) {
        if (r.code) m.set(String(r.code).trim().toLowerCase(), r.id as string);
        m.set(String(r.name).trim().toLowerCase(), r.id as string);
      }
      return m;
    };
    const catIds = byKey(ref.cats);
    const branchIds = byKey(ref.branches);
    const codes = new Set(ref.assets.map((x) => String(x.code).trim().toLowerCase()));
    const tags = new Map(
      ref.assets
        .filter((x) => x.tag_code)
        .map((x) => [String(x.tag_code).toLowerCase(), x] as const),
    );

    const out: ImportResult = {
      committed: false,
      summary: { rows: 0, ok: 0, invalid: 0, duplicate: 0, documents: 0, created: 0 },
      ignoredColumns: t.ignored,
      rows: [],
      documents: [],
      results: [],
    };
    const fileCodes = new Map<string, number>();
    const fileTags = new Map<string, number>();
    const ok: Array<z.infer<typeof fixedAssetSchema>> = [];

    for (const r of t.rows) {
      const code = r.get('code').toUpperCase();
      const name = r.get('name');
      const tag = r.get('tag');
      const label = tag ? `${code} (${tag})` : code || name;
      const problems: string[] = [];
      if (code.length < 2 || code.length > 60)
        problems.push('Asset code must be 2 to 60 characters');
      if (name.length < 2 || name.length > 200) problems.push('Name must be 2 to 200 characters');
      const categoryId = catIds.get(r.get('category').toLowerCase());
      if (!categoryId) problems.push(`No asset category "${r.get('category')}"`);
      const date = day(r.get('purchaseDate'), 'Purchase date');
      if (date.error) problems.push(date.error);
      else if (!date.date) problems.push('Purchase date is required');
      const cost = money(r.get('cost'), 'Purchase cost');
      if (cost.error) problems.push(cost.error);
      else if (!cost.kobo || cost.kobo <= 0n) problems.push('Purchase cost must be more than zero');
      const residual = money(r.get('residual'), 'Residual value');
      if (residual.error) problems.push(residual.error);
      const lifeRaw = r.get('life');
      const life = lifeRaw ? Number(lifeRaw) : undefined;
      if (lifeRaw && !(Number.isInteger(life) && life! >= 1 && life! <= 600))
        problems.push(`Useful life "${lifeRaw}" must be 1 to 600 months`);
      let branchId: string | null = null;
      if (r.get('branch')) {
        branchId = branchIds.get(r.get('branch').toLowerCase()) ?? null;
        if (!branchId) problems.push(`No branch "${r.get('branch')}"`);
        else if (a.branchScope && a.branchScope !== 'all' && !a.branchScope.includes(branchId))
          problems.push(`You do not have access to the branch "${r.get('branch')}"`);
      }
      if (tag) {
        const p = assetTagProblem(tag);
        if (p) problems.push(`Tag code "${tag}": ${p}`);
      }
      if (problems.length) {
        out.rows.push({ line: r.line, label, status: 'invalid', reason: problems.join('; ') });
        continue;
      }
      // Asset code already registered: the row was imported before.
      const codeKey = code.toLowerCase();
      if (codes.has(codeKey)) {
        out.rows.push({
          line: r.line,
          label,
          status: 'duplicate',
          reason: `Asset code ${code} is already in the register`,
        });
        continue;
      }
      if (fileCodes.has(codeKey)) {
        out.rows.push({
          line: r.line,
          label,
          status: 'invalid',
          reason: `Asset code ${code} is also on line ${fileCodes.get(codeKey)} of this file`,
        });
        continue;
      }
      if (tag) {
        const tagKey = tag.toLowerCase();
        const held = tags.get(tagKey);
        if (held) {
          const visible = canSeeAsset(a, (held.branch_id as string | null) ?? null);
          out.rows.push({
            line: r.line,
            label,
            status: 'invalid',
            reason: tagTakenMessage(
              tag,
              visible
                ? {
                    id: held.id as string,
                    code: held.code as string,
                    name: held.name as string,
                    tagCode: held.tag_code as string,
                  }
                : null,
            ),
          });
          continue;
        }
        if (fileTags.has(tagKey)) {
          out.rows.push({
            line: r.line,
            label,
            status: 'invalid',
            reason: `Tag code "${tag}" is also on line ${fileTags.get(tagKey)} of this file. Each item needs its own tag`,
          });
          continue;
        }
        fileTags.set(tagKey, r.line);
      }
      fileCodes.set(codeKey, r.line);
      out.rows.push({ line: r.line, label, status: 'ok', reason: null });
      ok.push({
        code,
        tagCode: tag || null,
        name,
        categoryId: categoryId!,
        purchaseDate: date.date!,
        purchaseCost: cost.kobo!,
        ...(residual.kobo !== null ? { residualValue: residual.kobo } : {}),
        ...(life ? { usefulLifeMonths: life } : {}),
        branchId,
        serialNumber: r.get('serial').slice(0, 120) || null,
        location: r.get('location').slice(0, 200) || null,
        notes: r.get('notes').slice(0, 1000) || null,
        postCapitalisation: false,
      });
    }

    if (i.commit) {
      for (const x of ok) {
        try {
          const made = await this.createAsset(a, x);
          out.results.push({ ref: x.code, id: made.id, number: x.tagCode ?? null });
        } catch (e) {
          out.results.push({ ref: x.code, error: (e as Error).message });
        }
      }
      out.committed = true;
    }
    out.summary = {
      rows: out.rows.length,
      ok: out.rows.filter((r) => r.status === 'ok').length,
      invalid: out.rows.filter((r) => r.status === 'invalid').length,
      duplicate: out.rows.filter((r) => r.status === 'duplicate').length,
      documents: 0,
      created: out.results.filter((r) => r.id).length,
    };
    out.rows.sort((x, y) => x.line - y.line);
    return out;
  }

  // ---------------------------------------------------------------- monthly depreciation run (FA-004, idempotent)

  async listDepreciationRuns(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const r = await tx.query(
        `SELECT dr.*, u.name AS created_by_name
           FROM depreciation_runs dr LEFT JOIN users u ON u.id = dr.created_by
          ORDER BY dr.period_year DESC, dr.period_month DESC`,
      );
      return {
        runs: r.rows.map((x) => ({
          id: x.id as string,
          periodYear: Number(x.period_year),
          periodMonth: Number(x.period_month),
          runDate: isoDate(x.run_date),
          assetCount: Number(x.asset_count),
          totalAmount: String(x.total_amount),
          journalId: (x.journal_id as string | null) ?? null,
          createdByName: (x.created_by_name as string | null) ?? null,
        })),
      };
    });
  }

  async getDepreciationRun(tenantId: string, runId: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const r = (
        await tx.query(
          `SELECT dr.*, u.name AS created_by_name
             FROM depreciation_runs dr LEFT JOIN users u ON u.id = dr.created_by
            WHERE dr.id=$1`,
          [runId],
        )
      ).rows[0];
      if (!r) throw fail('DEPRECIATION_RUN_NOT_FOUND', 404, 'Depreciation run not found');
      const lines = await tx.query(
        `SELECT dl.*, a.code AS asset_code, a.name AS asset_name, c.name AS category_name
           FROM depreciation_lines dl
           JOIN fixed_assets a ON a.id = dl.asset_id
           JOIN asset_categories c ON c.id = a.category_id
          WHERE dl.run_id=$1
          ORDER BY lower(a.code)`,
        [runId],
      );
      return {
        id: r.id as string,
        periodYear: Number(r.period_year),
        periodMonth: Number(r.period_month),
        runDate: isoDate(r.run_date),
        assetCount: Number(r.asset_count),
        totalAmount: String(r.total_amount),
        journalId: (r.journal_id as string | null) ?? null,
        createdByName: (r.created_by_name as string | null) ?? null,
        lines: lines.rows.map((l) => ({
          id: l.id as string,
          assetId: l.asset_id as string,
          assetCode: l.asset_code as string,
          assetName: l.asset_name as string,
          categoryName: l.category_name as string,
          amount: String(l.amount),
          accumulatedAfter: String(l.accumulated_after),
          netBookValueAfter: String(l.net_book_value_after),
        })),
      };
    });
  }

  async runDepreciation(a: AssetsActor, i: z.infer<typeof depreciationRunSchema>) {
    if (isFutureMonth(i.periodYear, i.periodMonth, this.today())) {
      throw fail(
        'FUTURE_PERIOD',
        422,
        `Cannot run depreciation for a future month (${i.periodYear}-${String(i.periodMonth).padStart(2, '0')})`,
      );
    }

    try {
      return await this.db.forTenant(a.tenantId, async (tx) => {
        // Idempotency: if this period was already run, return it without double-posting (FA-004)
        const existing = (
          await tx.query(
            `SELECT * FROM depreciation_runs WHERE period_year=$1 AND period_month=$2`,
            [i.periodYear, i.periodMonth],
          )
        ).rows[0];
        if (existing) {
          return {
            id: existing.id as string,
            periodYear: Number(existing.period_year),
            periodMonth: Number(existing.period_month),
            assetCount: Number(existing.asset_count),
            totalAmount: String(existing.total_amount),
            journalId: (existing.journal_id as string | null) ?? null,
            replayed: true,
          };
        }

        // Enforce monotonic period ordering so historical schedules never drift
        const latest = (
          await tx.query(
            `SELECT period_year, period_month FROM depreciation_runs
              ORDER BY period_year DESC, period_month DESC LIMIT 1`,
          )
        ).rows[0];
        if (latest) {
          const ly = Number(latest.period_year);
          const lm = Number(latest.period_month);
          if (i.periodYear < ly || (i.periodYear === ly && i.periodMonth < lm)) {
            throw fail(
              'OUT_OF_ORDER_PERIOD',
              409,
              `Cannot run depreciation for ${i.periodYear}-${String(i.periodMonth).padStart(2, '0')} because ${ly}-${String(lm).padStart(2, '0')} has already been posted`,
            );
          }
        }

        const endDate = periodEndDate(i.periodYear, i.periodMonth);
        const assets = await tx.query(
          `SELECT a.*, c.accum_dep_account_id, c.dep_expense_account_id, c.asset_class
           FROM fixed_assets a
           JOIN asset_categories c ON c.id = a.category_id
          WHERE a.status IN ('active', 'under_maintenance')
            AND a.capitalisation_date <= $1::date
          ORDER BY a.id
          FOR UPDATE OF a`,
          [endDate],
        );

        const runId = randomUUID();
        const computed: Array<{
          assetId: string;
          code: string;
          amount: bigint;
          accumAfter: bigint;
          nbvAfter: bigint;
          depExpCode: string;
          accumCode: string;
        }> = [];

        let totalAmount = 0n;
        for (const x of assets.rows) {
          const value = assetValue(x);
          const charge = depreciationOf(x);
          if (charge <= 0n) continue;

          const accumAfter = value.accumulated + charge;
          const nbvAfter = value.carrying - charge;
          const depExpCode = await this.accountCodeById(
            tx,
            x.dep_expense_account_id as string | null,
            x.asset_class === 'intangible' ? 'AMORTIZATION_EXPENSE' : 'DEPRECIATION_EXPENSE',
          );
          const accumCode = await this.accountCodeById(
            tx,
            x.accum_dep_account_id as string | null,
            x.asset_class === 'intangible' ? 'ACCUM_AMORTIZATION' : 'ACCUM_DEPRECIATION',
          );
          computed.push({
            assetId: x.id as string,
            code: x.code as string,
            amount: charge,
            accumAfter,
            nbvAfter,
            depExpCode,
            accumCode,
          });
          totalAmount += charge;
        }

        if (computed.length === 0) {
          throw fail(
            'NOTHING_TO_DEPRECIATE',
            422,
            'No active assets have remaining depreciable value for this period',
          );
        }

        // Group journal lines by account code
        const drByCode = new Map<string, bigint>();
        const crByCode = new Map<string, bigint>();
        for (const c of computed) {
          drByCode.set(c.depExpCode, (drByCode.get(c.depExpCode) ?? 0n) + c.amount);
          crByCode.set(c.accumCode, (crByCode.get(c.accumCode) ?? 0n) + c.amount);
        }
        const periodLabel = `${i.periodYear}-${String(i.periodMonth).padStart(2, '0')}`;
        const lines = [
          ...[...drByCode.entries()].map(([accountCode, debit]) => ({
            accountCode,
            debit,
            memo: `Monthly depreciation — ${periodLabel}`,
          })),
          ...[...crByCode.entries()].map(([accountCode, credit]) => ({
            accountCode,
            credit,
            memo: `Accumulated depreciation — ${periodLabel}`,
          })),
        ];

        const posted = await this.posting.post(tx, a.tenantId, {
          entryDate: endDate <= this.today() ? endDate : this.today(),
          sourceType: 'depreciation_run',
          sourceId: runId,
          currency: 'NGN',
          memo: `Depreciation run for ${periodLabel} (${computed.length} asset${computed.length === 1 ? '' : 's'})`,
          postedBy: a.userId,
          lines,
        });

        await tx.query(
          `INSERT INTO depreciation_runs (id, tenant_id, period_year, period_month, run_date, asset_count, total_amount, journal_id, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [
            runId,
            a.tenantId,
            i.periodYear,
            i.periodMonth,
            this.today(),
            computed.length,
            totalAmount.toString(),
            posted.id,
            a.userId,
          ],
        );

        for (const c of computed) {
          await tx.query(
            `INSERT INTO depreciation_lines (id, tenant_id, run_id, asset_id, amount, accumulated_after, net_book_value_after)
           VALUES ($1,$2,$3,$4,$5,$6,$7)`,
            [
              randomUUID(),
              a.tenantId,
              runId,
              c.assetId,
              c.amount.toString(),
              c.accumAfter.toString(),
              c.nbvAfter.toString(),
            ],
          );
          await tx.query(
            `UPDATE fixed_assets SET accumulated_depreciation=$2, updated_at=now() WHERE id=$1`,
            [c.assetId, c.accumAfter.toString()],
          );
        }

        await this.audit.record(tx, {
          module: 'assets',
          action: 'depreciation_run',
          entityType: 'depreciation_run',
          entityId: runId,
          summary: `Ran depreciation for ${periodLabel}: ${computed.length} assets`,
        });

        return {
          id: runId,
          periodYear: i.periodYear,
          periodMonth: i.periodMonth,
          assetCount: computed.length,
          totalAmount: totalAmount.toString(),
          journalId: posted.id,
          replayed: false,
        };
      });
    } catch (e) {
      if ((e as { code?: string })?.code === '23505') {
        const existing = await this.db.forTenant(
          a.tenantId,
          async (tx) =>
            (
              await tx.query(
                `SELECT * FROM depreciation_runs WHERE period_year=$1 AND period_month=$2`,
                [i.periodYear, i.periodMonth],
              )
            ).rows[0],
        );
        if (existing) {
          return {
            id: existing.id as string,
            periodYear: Number(existing.period_year),
            periodMonth: Number(existing.period_month),
            assetCount: Number(existing.asset_count),
            totalAmount: String(existing.total_amount),
            journalId: (existing.journal_id as string | null) ?? null,
            replayed: true,
          };
        }
      }
      throw e;
    }
  }

  // ---------------------------------------------------------------- disposal & write-off (FA-006)

  async disposeAsset(a: AssetsActor, id: string, i: z.infer<typeof disposeAssetSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const x = (
        await tx.query(
          `SELECT a.*, c.asset_account_id, c.accum_dep_account_id, c.asset_class
             FROM fixed_assets a JOIN asset_categories c ON c.id = a.category_id
            WHERE a.id=$1 FOR UPDATE OF a`,
          [id],
        )
      ).rows[0];
      if (!x) throw fail('ASSET_NOT_FOUND', 404, 'Fixed asset not found');
      assertBranchAllowed(a.branchScope, x.branch_id as string | null);
      if (x.status === 'disposed' || x.status === 'written_off') {
        throw fail('ALREADY_DISPOSED', 409, `This asset is already ${x.status}`);
      }
      const parts = await tx.query(
        `SELECT code FROM fixed_assets WHERE parent_id=$1 AND status IN ('active','under_maintenance') ORDER BY code`,
        [id],
      );
      if (parts.rowCount)
        throw fail(
          'HAS_PARTS',
          409,
          `Dispose of its parts first, or join them back: ${parts.rows.map((r) => r.code).join(', ')}`,
        );
      const capDate = isoDate(x.capitalisation_date);
      if (i.disposalDate < capDate) {
        throw fail(
          'INVALID_DISPOSAL_DATE',
          422,
          `Disposal date (${i.disposalDate}) cannot be earlier than capitalisation date (${capDate})`,
        );
      }

      const { gross: cost, accumulated: accum, revaluation, impairment } = assetValue(x);
      const proceeds = i.mode === 'written_off' ? 0n : (i.proceeds ?? 0n);
      const { gainLoss } = disposalOutcome({
        purchaseCost: cost - impairment,
        accumulatedDepreciation: accum,
        proceeds,
      });

      const intangible = x.asset_class === 'intangible';
      const assetCode = await this.accountCodeById(
        tx,
        x.asset_account_id as string | null,
        intangible ? 'INTANGIBLE_COST' : 'FIXED_ASSET_COST',
      );
      const accumCode = await this.accountCodeById(
        tx,
        x.accum_dep_account_id as string | null,
        intangible ? 'ACCUM_AMORTIZATION' : 'ACCUM_DEPRECIATION',
      );
      const bankCode = await this.accountCodeById(tx, i.proceedsAccountId, 'BANK_DEFAULT');
      const lossCode = await this.accountCodeById(tx, null, 'ASSET_DISPOSAL_LOSS');
      const gainCode = await this.accountCodeById(tx, null, 'ASSET_DISPOSAL_GAIN');

      const lines: Array<{ accountCode: string; debit?: bigint; credit?: bigint; memo?: string }> =
        [];
      if (proceeds > 0n) {
        lines.push({ accountCode: bankCode, debit: proceeds, memo: `Sale proceeds — ${x.code}` });
      }
      if (accum > 0n) {
        lines.push({
          accountCode: accumCode,
          debit: accum,
          memo: `Reverse accumulated depreciation — ${x.code}`,
        });
      }
      if (impairment > 0n) {
        lines.push({
          accountCode: (await accountNumbered(tx, '1513')).code,
          debit: impairment,
          memo: `Reverse accumulated impairment — ${x.code}`,
        });
      }
      if (gainLoss < 0n) {
        lines.push({
          accountCode: lossCode,
          debit: -gainLoss,
          memo: `Loss on disposal — ${x.code}`,
        });
      }
      lines.push({
        accountCode: assetCode,
        credit: cost,
        memo: `Derecognise asset cost — ${x.code}`,
      });
      if (gainLoss > 0n) {
        lines.push({
          accountCode: gainCode,
          credit: gainLoss,
          memo: `Gain on disposal — ${x.code}`,
        });
      }

      const posted = await this.posting.post(tx, a.tenantId, {
        entryDate: i.disposalDate,
        sourceType: 'asset_disposal',
        sourceId: id,
        branchId: (x.branch_id as string | null) ?? undefined,
        currency: 'NGN',
        memo: `${i.mode === 'written_off' ? 'Write-off' : 'Disposal'} of ${x.code} (${x.name}): ${i.reason.trim()}`,
        postedBy: a.userId,
        lines,
      });

      if (revaluation > 0n) {
        // The gain in value was never income. With the asset gone it is kept profit, no longer a reserve.
        await ensureMapped(tx, a.tenantId, ['RETAINED_EARNINGS']);
        await this.posting.post(tx, a.tenantId, {
          entryDate: i.disposalDate,
          sourceType: 'revaluation_release',
          sourceId: id,
          branchId: (x.branch_id as string | null) ?? undefined,
          currency: 'NGN',
          memo: `Revaluation reserve of ${x.code} (${x.name}) moved to retained earnings`,
          postedBy: a.userId,
          journalType: 'J46',
          lines: [
            { accountCode: (await accountNumbered(tx, '3110')).code, debit: revaluation },
            { accountKey: 'RETAINED_EARNINGS', credit: revaluation },
          ],
        });
      }

      await tx.query(
        `UPDATE fixed_assets
            SET status=$2, disposal_date=$3, disposal_proceeds=$4, disposal_gain_loss=$5,
                disposal_reason=$6, disposal_journal_id=$7, updated_at=now()
          WHERE id=$1`,
        [
          id,
          i.mode,
          i.disposalDate,
          proceeds.toString(),
          gainLoss.toString(),
          i.reason.trim(),
          posted.id,
        ],
      );

      await this.audit.record(tx, {
        module: 'assets',
        action: i.mode === 'written_off' ? 'asset_written_off' : 'asset_disposed',
        entityType: 'fixed_asset',
        entityId: id,
        summary: `Asset ${x.code} ${i.mode.replace('_', ' ')} (gain/loss: ${formatNaira(gainLoss)})`,
      });

      return this.getAssetIn(tx, id);
    });
  }

  // ---------------------------------------------------------------- transfers (FA-009) & maintenance (FA-007)

  async transferAsset(a: AssetsActor, id: string, i: z.infer<typeof transferAssetSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const cur = (await tx.query(`SELECT * FROM fixed_assets WHERE id=$1 FOR UPDATE`, [id]))
        .rows[0];
      if (!cur) throw fail('ASSET_NOT_FOUND', 404, 'Fixed asset not found');
      assertBranchAllowed(a.branchScope, cur.branch_id as string | null);
      if (cur.status === 'disposed' || cur.status === 'written_off') {
        throw fail('ASSET_CLOSED', 409, 'Cannot transfer a disposed or written-off asset');
      }

      const toBranch = i.toBranchId !== undefined ? i.toBranchId : cur.branch_id;
      assertBranchAllowed(a.branchScope, toBranch as string | null);
      const toCustodian = i.toCustodianId !== undefined ? i.toCustodianId : cur.custodian_id;
      const toLocation = i.toLocation !== undefined ? i.toLocation?.trim() || null : cur.location;

      await tx.query(
        `INSERT INTO asset_transfers
           (id, tenant_id, asset_id, transfer_date, from_branch_id, to_branch_id,
            from_custodian_id, to_custodian_id, from_location, to_location, reason, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [
          randomUUID(),
          a.tenantId,
          id,
          i.transferDate,
          cur.branch_id ?? null,
          toBranch ?? null,
          cur.custodian_id ?? null,
          toCustodian ?? null,
          cur.location ?? null,
          toLocation,
          i.reason?.trim() || null,
          a.userId,
        ],
      );

      await tx.query(
        `UPDATE fixed_assets SET branch_id=$2, custodian_id=$3, location=$4, updated_at=now() WHERE id=$1`,
        [id, toBranch ?? null, toCustodian ?? null, toLocation],
      );

      await this.audit.record(tx, {
        module: 'assets',
        action: 'asset_transferred',
        entityType: 'fixed_asset',
        entityId: id,
        summary: `Fixed asset ${cur.code} transferred${toLocation ? ` to ${toLocation}` : ''}`,
      });

      return this.getAssetIn(tx, id);
    });
  }

  async addMaintenance(a: AssetsActor, id: string, i: z.infer<typeof maintenanceLogSchema>) {
    if (i.nextDueDate && i.nextDueDate < i.maintenanceDate) {
      throw fail(
        'INVALID_NEXT_DUE_DATE',
        422,
        'Next due date cannot be earlier than the maintenance date',
      );
    }
    return this.db.forTenant(a.tenantId, async (tx) => {
      const cur = (
        await tx.query(
          `SELECT a.*, c.asset_account_id FROM fixed_assets a JOIN asset_categories c ON c.id = a.category_id WHERE a.id=$1 FOR UPDATE OF a`,
          [id],
        )
      ).rows[0];
      if (!cur) throw fail('ASSET_NOT_FOUND', 404, 'Fixed asset not found');
      assertBranchAllowed(a.branchScope, cur.branch_id as string | null);
      if (cur.status === 'disposed' || cur.status === 'written_off') {
        throw fail(
          'ASSET_CLOSED',
          409,
          'Cannot log maintenance on a disposed or written-off asset',
        );
      }

      const logId = randomUUID();
      const cost = i.cost ?? 0n;
      const capitalise = Boolean(i.capitalise);
      let journalId: string | null = null;

      if (cost > 0n) {
        const drCode = capitalise
          ? await this.accountCodeById(
              tx,
              cur.asset_account_id as string | null,
              'FIXED_ASSET_COST',
            )
          : await this.accountCodeById(tx, i.expenseAccountId, 'MAINTENANCE_EXPENSE');
        const crCode = await this.accountCodeById(tx, i.paymentAccountId, 'BANK_DEFAULT');
        const posted = await this.posting.post(tx, a.tenantId, {
          entryDate: i.maintenanceDate,
          sourceType: 'asset_maintenance',
          sourceId: logId,
          branchId: (cur.branch_id as string | null) ?? undefined,
          currency: 'NGN',
          memo: `${capitalise ? 'Capitalised' : 'Expensed'} maintenance — ${cur.code}: ${i.description.trim()}`,
          postedBy: a.userId,
          lines: [
            { accountCode: drCode, debit: cost, memo: i.description.trim() },
            { accountCode: crCode, credit: cost, memo: `Maintenance payment — ${cur.code}` },
          ],
        });
        journalId = posted.id;

        if (capitalise) {
          await tx.query(
            `UPDATE fixed_assets SET purchase_cost = purchase_cost + $2, dep_base_kobo = dep_base_kobo + $2, updated_at=now() WHERE id=$1`,
            [id, cost.toString()],
          );
        }
      }

      await tx.query(
        `INSERT INTO asset_maintenance_logs
           (id, tenant_id, asset_id, maintenance_date, next_due_date, description, cost, capitalise, journal_id, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [
          logId,
          a.tenantId,
          id,
          i.maintenanceDate,
          i.nextDueDate ?? null,
          i.description.trim(),
          cost.toString(),
          capitalise,
          journalId,
          a.userId,
        ],
      );

      await this.audit.record(tx, {
        module: 'assets',
        action: 'asset_maintenance_logged',
        entityType: 'fixed_asset',
        entityId: id,
        summary: `Maintenance logged for ${cur.code}: ${i.description.trim()} (${formatNaira(cost)}${capitalise ? ', capitalised' : ''})`,
      });

      return this.getAssetIn(tx, id);
    });
  }

  // ---------------------------------------------------------------- summary reports (FA-008)

  async summary(tenantId: string, branchScope: 'all' | string[] = 'all') {
    const allowedBranches = branchScope === 'all' ? null : branchScope;
    return this.db.forTenant(tenantId, async (tx) => {
      const [byCat, byStatus] = await Promise.all([
        tx.query(
          `SELECT c.name AS category_name,
                  COUNT(a.id)::int AS count,
                  COALESCE(SUM(a.purchase_cost + a.revaluation_kobo), 0) AS cost,
                  COALESCE(SUM(a.accumulated_depreciation + a.impairment_kobo), 0) AS accum_dep
             FROM fixed_assets a
             JOIN asset_categories c ON c.id = a.category_id
            WHERE a.status IN ('active', 'under_maintenance')
              AND ($1::uuid[] IS NULL OR a.branch_id IS NULL OR a.branch_id = ANY($1))
            GROUP BY c.name ORDER BY lower(c.name)`,
          [allowedBranches],
        ),
        tx.query(
          `SELECT status,
                  COUNT(*)::int AS count,
                  COALESCE(SUM(purchase_cost + revaluation_kobo), 0) AS cost,
                  COALESCE(SUM(accumulated_depreciation + impairment_kobo), 0) AS accum_dep
             FROM fixed_assets
            WHERE ($1::uuid[] IS NULL OR branch_id IS NULL OR branch_id = ANY($1))
            GROUP BY status ORDER BY status`,
          [allowedBranches],
        ),
      ]);

      let totalCost = 0n;
      let totalAccum = 0n;
      const categories = byCat.rows.map((x) => {
        const cost = BigInt(x.cost);
        const accum = BigInt(x.accum_dep);
        totalCost += cost;
        totalAccum += accum;
        return {
          categoryName: x.category_name as string,
          count: Number(x.count),
          cost: cost.toString(),
          accumulatedDepreciation: accum.toString(),
          netBookValue: (cost > accum ? cost - accum : 0n).toString(),
        };
      });

      return {
        totals: {
          cost: totalCost.toString(),
          accumulatedDepreciation: totalAccum.toString(),
          netBookValue: (totalCost > totalAccum ? totalCost - totalAccum : 0n).toString(),
        },
        byCategory: categories,
        byStatus: byStatus.rows.map((x) => {
          const cost = BigInt(x.cost);
          const accum = BigInt(x.accum_dep);
          return {
            status: x.status as string,
            count: Number(x.count),
            cost: cost.toString(),
            accumulatedDepreciation: accum.toString(),
            netBookValue: (cost > accum ? cost - accum : 0n).toString(),
          };
        }),
      };
    });
  }

  async summaryDoc(tenantId: string, branchScope: 'all' | string[] = 'all'): Promise<TableDoc> {
    const [company, data] = await Promise.all([
      this.companyName(tenantId),
      this.summary(tenantId, branchScope),
    ]);
    return {
      slug: 'fixed-assets-summary',
      company,
      title: 'Fixed assets register summary',
      subtitle: 'Active & under-maintenance assets by category',
      columns: [
        { key: 'categoryName', label: 'Category', weight: 2 },
        { key: 'count', label: 'Assets', kind: 'int', weight: 1 },
        { key: 'cost', label: 'Cost', kind: 'money', weight: 1.5 },
        {
          key: 'accumulatedDepreciation',
          label: 'Accum. depreciation',
          kind: 'money',
          weight: 1.5,
        },
        { key: 'netBookValue', label: 'Net book value', kind: 'money', weight: 1.5 },
      ],
      rows: [
        ...data.byCategory.map((r) => ({ cells: { ...r } })),
        {
          style: 'total',
          cells: {
            categoryName: 'TOTAL',
            count: data.byCategory.reduce((s, r) => s + r.count, 0),
            cost: data.totals.cost,
            accumulatedDepreciation: data.totals.accumulatedDepreciation,
            netBookValue: data.totals.netBookValue,
          },
        },
      ],
    };
  }

  async maintenanceDue(tenantId: string, branchScope: 'all' | string[] = 'all') {
    const allowedBranches = branchScope === 'all' ? null : branchScope;
    const today = this.today();
    return this.db.forTenant(tenantId, async (tx) => {
      const r = await tx.query(
        `SELECT DISTINCT ON (a.id)
                a.id AS asset_id, a.code, a.name, m.next_due_date, m.description
           FROM asset_maintenance_logs m
           JOIN fixed_assets a ON a.id = m.asset_id
          WHERE a.status IN ('active', 'under_maintenance')
            AND m.next_due_date IS NOT NULL
            AND ($1::uuid[] IS NULL OR a.branch_id IS NULL OR a.branch_id = ANY($1))
          ORDER BY a.id, m.maintenance_date DESC, m.created_at DESC`,
        [allowedBranches],
      );
      const horizon = new Date(`${today}T00:00:00Z`);
      horizon.setUTCDate(horizon.getUTCDate() + 14);
      const horizonIso = horizon.toISOString().slice(0, 10);
      const due = r.rows
        .map((x) => ({
          assetId: x.asset_id as string,
          code: x.code as string,
          name: x.name as string,
          nextDueDate: isoDate(x.next_due_date),
          lastDescription: x.description as string,
          overdue: isoDate(x.next_due_date) < today,
        }))
        .filter((x) => x.nextDueDate <= horizonIso)
        .sort((a, b) => a.nextDueDate.localeCompare(b.nextDueDate));
      return { count: due.length, items: due };
    });
  }
}
