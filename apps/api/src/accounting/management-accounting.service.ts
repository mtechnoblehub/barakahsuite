import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  ALLOCATION_DRIVERS,
  type AllocationDriver,
  type assetRevaluationSchema,
  type createAllocationProfileSchema,
  type createCwipSchema,
  type createLeaseSchema,
  type cwipCommissionSchema,
  type cwipSpendSchema,
  type leaseDepreciationSchema,
  type leasePaymentSchema,
  type runAllocationSchema,
  allocateByBasisPoints,
  computeBreakEven,
} from '@barakah/contracts';
import type { z } from 'zod';
import { AssetsService } from '../assets/assets.service.js';
import { AuditService } from '../audit/audit.service.js';
import { PostingEngine } from '../core/ledger/posting.engine.js';
import { DbService, type Tx } from '../db/db.service.js';
import { PostingRequestsService } from './posting-requests.service.js';
import { bankCodeFor, fail, nextNumber } from './shared.js';
import { formatNaira } from '../notifications/format.js';

interface Actor {
  tenantId: string;
  userId: string;
}

/** Cost allocation profiles (AT74), IFRS 16 leases (AT64), CWIP (AT62), PPE revaluations (AT98) & management KPIs. */
@Injectable()
export class ManagementAccountingService {
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(PostingEngine) private readonly posting: PostingEngine,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(AssetsService) private readonly assets: AssetsService,
    @Inject(PostingRequestsService) private readonly requests: PostingRequestsService,
  ) {
    this.requests.handle('lease', (tx, a, i: z.infer<typeof createLeaseSchema>) =>
      this.createLeaseIn(tx, a, i),
    );
    this.requests.handle('revaluation', (tx, a, i: z.infer<typeof assetRevaluationSchema>) =>
      this.recordRevaluationIn(tx, a, i),
    );
  }

  private async accountByCode(tx: Tx, code: string) {
    const r = (
      await tx.query(
        `SELECT id, code, name, type FROM accounts
          WHERE code = $1 AND is_active AND NOT COALESCE((flags->>'header')::boolean, false)`,
        [code],
      )
    ).rows[0];
    if (!r) throw fail('ACCOUNT_MISSING', 422, `Required account ${code} is not active`);
    return r as { id: string; code: string; name: string; type: string };
  }

  private async resolveBank(tx: Tx, bankAccountId?: string) {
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
      const [profiles, runs, leases, cwip, revals, glAgg] = await Promise.all([
        tx.query(
          `SELECT p.*, a.code AS acc_code, a.name AS acc_name
             FROM cost_allocation_profiles p
             JOIN accounts a ON a.id = p.source_account_id AND a.tenant_id = p.tenant_id
            ORDER BY p.is_active DESC, p.created_at DESC`,
        ),
        tx.query(
          `SELECT r.*, r.run_date::text AS rd, p.name AS profile_name
             FROM cost_allocation_runs r
             JOIN cost_allocation_profiles p ON p.id = r.profile_id AND p.tenant_id = r.tenant_id
            ORDER BY r.run_date DESC, r.created_at DESC LIMIT 50`,
        ),
        tx.query(
          `SELECT l.*, l.commencement_date::text AS cd
             FROM lease_contracts l
            ORDER BY l.status ASC, l.commencement_date DESC LIMIT 50`,
        ),
        tx.query(
          `SELECT c.*, c.commissioned_date::text AS cd, ta.code AS target_code, ta.name AS target_name
             FROM capital_wip_projects c
             JOIN accounts ta ON ta.id = c.target_account_id AND ta.tenant_id = c.tenant_id
            ORDER BY c.status ASC, c.created_at DESC LIMIT 50`,
        ),
        tx.query(
          `SELECT r.*, r.valuation_date::text AS vd, a.code AS acc_code, a.name AS acc_name
             FROM asset_revaluations r
             JOIN accounts a ON a.id = r.asset_account_id AND a.tenant_id = r.tenant_id
            ORDER BY r.valuation_date DESC, r.created_at DESC LIMIT 50`,
        ),
        // Working capital & break-even summary from posted GL
        tx.query(
          `SELECT a.type, a.subtype, COALESCE(SUM(l.debit - l.credit), 0) AS net
             FROM journal_lines l
             JOIN accounts a ON a.id = l.account_id AND a.tenant_id = l.tenant_id
            GROUP BY a.type, a.subtype`,
        ),
      ]);

      let cashKobo = 0n;
      let arKobo = 0n;
      let inventoryKobo = 0n;
      let apKobo = 0n;
      let netRevenueKobo = 0n;
      let variableCostsKobo = 0n;
      let fixedCostsKobo = 0n;

      for (const row of glAgg.rows) {
        const net = BigInt(row.net);
        const type = row.type as string;
        const sub = row.subtype as string;
        if (sub === 'cash' || sub === 'bank') cashKobo += net;
        if (sub === 'receivable') arKobo += net;
        if (sub === 'inventory') inventoryKobo += net;
        if (sub === 'payable') apKobo += -net;
        if (
          type === 'income' &&
          (sub === 'revenue' || sub === 'contra_revenue' || sub === 'islamic_income')
        ) {
          netRevenueKobo += -net;
        }
        if (type === 'expense') {
          if (sub === 'cogs') variableCostsKobo += net;
          else fixedCostsKobo += net;
        }
      }

      const breakEven = computeBreakEven(fixedCostsKobo, netRevenueKobo, variableCostsKobo);
      const netWorkingCapitalKobo = cashKobo + arKobo + inventoryKobo - apKobo;
      // Rolling cash forecast (non-GL estimate): current cash + open AR - open AP
      const projectedCashKobo =
        cashKobo + (arKobo > 0n ? arKobo : 0n) - (apKobo > 0n ? apKobo : 0n);

      return {
        analytics: {
          label: 'Analytical & Forecast Summary (separate from statutory GL)',
          cashKobo: cashKobo.toString(),
          receivablesKobo: arKobo.toString(),
          inventoryKobo: inventoryKobo.toString(),
          payablesKobo: apKobo.toString(),
          netWorkingCapitalKobo: netWorkingCapitalKobo.toString(),
          projectedCashKobo: projectedCashKobo.toString(),
          netRevenueKobo: netRevenueKobo.toString(),
          variableCostsKobo: variableCostsKobo.toString(),
          fixedCostsKobo: fixedCostsKobo.toString(),
          breakEven,
        },
        allocationProfiles: profiles.rows.map((p) => ({
          id: p.id as string,
          name: p.name as string,
          driver: p.driver as AllocationDriver,
          driverLabel: ALLOCATION_DRIVERS[p.driver as AllocationDriver],
          sourceAccountCode: p.acc_code as string,
          sourceAccountName: p.acc_name as string,
          targets: p.targets as Array<{ departmentId: string; label: string; weightBp: number }>,
          isActive: p.is_active === true,
        })),
        allocationRuns: runs.rows.map((r) => ({
          id: r.id as string,
          number: r.number as string,
          profileName: r.profile_name as string,
          date: r.rd as string,
          amountKobo: String(r.amount_kobo),
          entryId: r.entry_id as string,
        })),
        leases: leases.rows.map((l) => {
          const init = BigInt(l.initial_value_kobo);
          const accum = BigInt(l.accum_rou_dep_kobo);
          return {
            id: l.id as string,
            number: l.number as string,
            title: l.title as string,
            lessorName: l.lessor_name as string,
            commencementDate: l.cd as string,
            termMonths: Number(l.term_months),
            initialValueKobo: init.toString(),
            rouCarryingKobo: (init > accum ? init - accum : 0n).toString(),
            carryingLiabilityKobo: String(l.carrying_liability_kobo),
            monthlyPaymentKobo: String(l.monthly_payment_kobo),
            status: l.status as 'active' | 'completed' | 'terminated',
          };
        }),
        cwipProjects: cwip.rows.map((c) => ({
          id: c.id as string,
          number: c.number as string,
          title: c.title as string,
          targetAccountCode: c.target_code as string,
          targetAccountName: c.target_name as string,
          budgetKobo: c.budget_kobo ? String(c.budget_kobo) : null,
          accumulatedKobo: String(c.accumulated_kobo),
          status: c.status as 'in_progress' | 'commissioned' | 'cancelled',
          commissionedDate: (c.cd as string | null) ?? null,
          assetId: (c.asset_id as string | null) ?? null,
        })),
        revaluations: revals.rows.map((r) => ({
          id: r.id as string,
          number: r.number as string,
          kind: r.kind as 'revaluation_up' | 'impairment',
          assetAccountCode: r.acc_code as string,
          assetAccountName: r.acc_name as string,
          date: r.vd as string,
          amountKobo: String(r.amount_kobo),
          valuer: r.valuer as string,
          basis: r.basis as string,
          entryId: r.entry_id as string,
        })),
      };
    });
  }

  // ------------------------------------------------------------------ Cost Allocation (AT74)

  createAllocationProfile(a: Actor, input: z.infer<typeof createAllocationProfileSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const acc = (
        await tx.query(
          `SELECT id, type, is_active, COALESCE((flags->>'header')::boolean, false) AS is_header
             FROM accounts WHERE id = $1`,
          [input.sourceAccountId],
        )
      ).rows[0];
      if (!acc || !acc.is_active || acc.is_header || acc.type !== 'expense') {
        throw fail(
          'INVALID_ACCOUNT',
          422,
          'Cost allocation source must be an active expense account',
        );
      }

      const id = randomUUID();
      await tx.query(
        `INSERT INTO cost_allocation_profiles (id, tenant_id, name, driver, source_account_id, targets, created_by)
         VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7)`,
        [
          id,
          a.tenantId,
          input.name,
          input.driver,
          input.sourceAccountId,
          JSON.stringify(input.targets),
          a.userId,
        ],
      );
      return { id, name: input.name };
    });
  }

  runAllocation(a: Actor, profileId: string, input: z.infer<typeof runAllocationSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const p = (
        await tx.query(
          `SELECT p.*, a.code AS acc_code
             FROM cost_allocation_profiles p
             JOIN accounts a ON a.id = p.source_account_id AND a.tenant_id = p.tenant_id
            WHERE p.id = $1 FOR UPDATE OF p`,
          [profileId],
        )
      ).rows[0];
      if (!p) throw fail('PROFILE_NOT_FOUND', 404, 'Allocation profile not found');

      const targets = p.targets as Array<{ departmentId: string; label: string; weightBp: number }>;
      const total = BigInt(input.amountKobo);
      const shares = allocateByBasisPoints(
        total,
        targets.map((t) => t.weightBp),
      );

      const id = randomUUID();
      const number = await nextNumber(tx, a.tenantId, 'cost_allocation', 'ALC-');

      // Zero-net dimensional journal (AT74): credits unallocated source account, debits exact shares by departmentId
      const entry = await this.posting.post(tx, a.tenantId, {
        entryDate: input.date,
        sourceType: 'cost_allocation',
        sourceId: id,
        currency: 'NGN',
        memo: `Cost allocation ${number} (${p.name})`,
        postedBy: a.userId,
        journalType: 'J21',
        lines: [
          { accountCode: p.acc_code as string, credit: total },
          ...targets.map((t, idx) => ({
            accountCode: p.acc_code as string,
            debit: shares[idx]!,
            departmentId: t.departmentId,
          })),
        ],
      });

      const breakdown = targets.map((t, idx) => ({
        departmentId: t.departmentId,
        label: t.label,
        weightBp: t.weightBp,
        amountKobo: shares[idx]!.toString(),
      }));

      await tx.query(
        `INSERT INTO cost_allocation_runs (id, tenant_id, profile_id, number, run_date, amount_kobo, breakdown, entry_id, notes, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10)`,
        [
          id,
          a.tenantId,
          profileId,
          number,
          input.date,
          total.toString(),
          JSON.stringify(breakdown),
          entry.id,
          input.notes ?? null,
          a.userId,
        ],
      );

      return { id, number, amountKobo: total.toString(), breakdown, entryId: entry.id };
    });
  }

  // ------------------------------------------------------------------ IFRS 16 Leases (AT64, TX101-TX103)

  createLease(a: Actor, input: z.infer<typeof createLeaseSchema>) {
    return this.requests.submit(a, 'lease', input, {
      title: `${input.title} (${input.lessorName})`,
      amount: BigInt(input.initialValueKobo),
    });
  }

  private async createLeaseIn(tx: Tx, a: Actor, input: z.infer<typeof createLeaseSchema>) {
    const rouAcc = await this.accountByCode(tx, '1606');
    const rouDepAcc = await this.accountByCode(tx, '1611');
    const liabAcc = await this.accountByCode(tx, '2303');
    const costAcc = await this.accountByCode(tx, '7304');

    const id = randomUUID();
    const number = await nextNumber(tx, a.tenantId, 'lease_contract', 'LSE-');
    const val = BigInt(input.initialValueKobo);

    // TX101: Dr 1606 Right-of-use asset / Cr 2303 Recognised lease liability
    const entry = await this.posting.post(tx, a.tenantId, {
      entryDate: input.commencementDate,
      sourceType: 'lease_recognition',
      sourceId: id,
      currency: 'NGN',
      memo: `Lease initial recognition ${number}: ${input.title}`,
      postedBy: a.userId,
      journalType: 'J16',
      lines: [
        { accountCode: rouAcc.code, debit: val },
        { accountCode: liabAcc.code, credit: val },
      ],
    });

    await tx.query(
      `INSERT INTO lease_contracts
           (id, tenant_id, number, title, lessor_name, commencement_date, term_months,
            rou_asset_account_id, rou_accum_dep_account_id, liability_account_id, cost_account_id,
            initial_value_kobo, carrying_liability_kobo, monthly_payment_kobo, initial_entry_id, notes, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$12,$13,$14,$15,$16)`,
      [
        id,
        a.tenantId,
        number,
        input.title,
        input.lessorName,
        input.commencementDate,
        input.termMonths,
        rouAcc.id,
        rouDepAcc.id,
        liabAcc.id,
        costAcc.id,
        val.toString(),
        input.monthlyPaymentKobo,
        entry.id,
        input.notes ?? null,
        a.userId,
      ],
    );

    return { id, number, initialEntryId: entry.id };
  }

  recordLeasePayment(a: Actor, leaseId: string, input: z.infer<typeof leasePaymentSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const l = (
        await tx.query(
          `SELECT l.*, la.code AS liab_code, ca.code AS cost_code
             FROM lease_contracts l
             JOIN accounts la ON la.id = l.liability_account_id AND la.tenant_id = l.tenant_id
             JOIN accounts ca ON ca.id = l.cost_account_id AND ca.tenant_id = l.tenant_id
            WHERE l.id = $1 FOR UPDATE OF l`,
          [leaseId],
        )
      ).rows[0];
      if (!l) throw fail('LEASE_NOT_FOUND', 404, 'Lease contract not found');
      const principal = BigInt(input.principalKobo);
      const cost = BigInt(input.costKobo ?? '0');
      const carrying = BigInt(l.carrying_liability_kobo);
      if (principal > carrying) {
        throw fail(
          'EXCEEDS_LEASE_LIABILITY',
          409,
          `That is more than is still owed on the lease: ${formatNaira(carrying)}`,
        );
      }

      const bank = await this.resolveBank(tx, input.bankAccountId);
      const evId = randomUUID();
      const totalCash = principal + cost;

      // TX102: Dr 2303 Lease liability (+ Dr 7304 lease cost if any) / Cr Bank
      const entry = await this.posting.post(tx, a.tenantId, {
        entryDate: input.date,
        sourceType: 'lease_payment',
        sourceId: evId,
        currency: 'NGN',
        memo: `Lease payment ${l.number}: ${l.title}`,
        postedBy: a.userId,
        journalType: 'J10',
        lines: [
          { accountCode: l.liab_code as string, debit: principal },
          ...(cost > 0n ? [{ accountCode: l.cost_code as string, debit: cost }] : []),
          { accountCode: bank.code, credit: totalCash },
        ],
      });

      const nextLiab = carrying - principal;
      await tx.query(
        `INSERT INTO lease_events (id, tenant_id, lease_id, kind, event_date, principal_kobo, cost_kobo, entry_id, notes, created_by)
         VALUES ($1,$2,$3,'payment',$4,$5,$6,$7,$8,$9)`,
        [
          evId,
          a.tenantId,
          leaseId,
          input.date,
          principal.toString(),
          cost.toString(),
          entry.id,
          input.notes ?? null,
          a.userId,
        ],
      );
      await tx.query(
        `UPDATE lease_contracts
            SET carrying_liability_kobo = $2::bigint,
                status = CASE WHEN $2::bigint = 0 THEN 'completed' ELSE status END,
                updated_at = now()
          WHERE id = $1`,
        [leaseId, nextLiab.toString()],
      );

      return { eventId: evId, carryingLiabilityKobo: nextLiab.toString(), entryId: entry.id };
    });
  }

  recordLeaseDepreciation(
    a: Actor,
    leaseId: string,
    input: z.infer<typeof leaseDepreciationSchema>,
  ) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const l = (
        await tx.query(
          `SELECT l.*, ra.code AS accum_code
             FROM lease_contracts l
             JOIN accounts ra ON ra.id = l.rou_accum_dep_account_id AND ra.tenant_id = l.tenant_id
            WHERE l.id = $1 FOR UPDATE OF l`,
          [leaseId],
        )
      ).rows[0];
      if (!l) throw fail('LEASE_NOT_FOUND', 404, 'Lease contract not found');
      const amt = BigInt(input.amountKobo);
      const remaining = BigInt(l.initial_value_kobo) - BigInt(l.accum_rou_dep_kobo);
      if (amt > remaining) {
        throw fail(
          'EXCEEDS_ROU_CARRYING',
          409,
          `The lease has less value left than that: ${formatNaira(remaining)}`,
        );
      }

      const depExp = await this.accountByCode(tx, '6501');
      const evId = randomUUID();

      // TX103: Dr 6501 Depreciation / Cr 1611 Accumulated ROU depreciation
      const entry = await this.posting.post(tx, a.tenantId, {
        entryDate: input.date,
        sourceType: 'lease_depreciation',
        sourceId: evId,
        currency: 'NGN',
        memo: `Lease depreciation ${l.number}: ${l.title}`,
        postedBy: a.userId,
        journalType: 'J17',
        lines: [
          { accountCode: depExp.code, debit: amt },
          { accountCode: l.accum_code as string, credit: amt },
        ],
      });

      const nextAccum = BigInt(l.accum_rou_dep_kobo) + amt;
      await tx.query(
        `INSERT INTO lease_events (id, tenant_id, lease_id, kind, event_date, principal_kobo, cost_kobo, entry_id, notes, created_by)
         VALUES ($1,$2,$3,'depreciation',$4,0,$5,$6,$7,$8)`,
        [
          evId,
          a.tenantId,
          leaseId,
          input.date,
          amt.toString(),
          entry.id,
          input.notes ?? null,
          a.userId,
        ],
      );
      await tx.query(
        `UPDATE lease_contracts SET accum_rou_dep_kobo = $2, updated_at = now() WHERE id = $1`,
        [leaseId, nextAccum.toString()],
      );

      return { eventId: evId, accumRouDepKobo: nextAccum.toString(), entryId: entry.id };
    });
  }

  // ------------------------------------------------------------------ Capital WIP (AT62, TX091-TX092)

  createCwip(a: Actor, input: z.infer<typeof createCwipSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const cwipAcc = await this.accountByCode(tx, '1511');
      const target = (
        await tx.query(
          `SELECT id, type, is_active, COALESCE((flags->>'header')::boolean, false) AS is_header
             FROM accounts WHERE id = $1`,
          [input.targetAccountId],
        )
      ).rows[0];
      if (!target || !target.is_active || target.is_header || target.type !== 'asset') {
        throw fail(
          'INVALID_TARGET_ACCOUNT',
          422,
          'Commissioning target must be an active fixed asset account',
        );
      }

      const id = randomUUID();
      const number = await nextNumber(tx, a.tenantId, 'cwip_project', 'CWIP-');
      await tx.query(
        `INSERT INTO capital_wip_projects (id, tenant_id, number, title, cwip_account_id, target_account_id, budget_kobo, notes, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          id,
          a.tenantId,
          number,
          input.title,
          cwipAcc.id,
          input.targetAccountId,
          input.budgetKobo ?? null,
          input.notes ?? null,
          a.userId,
        ],
      );
      return { id, number };
    });
  }

  recordCwipSpend(a: Actor, projectId: string, input: z.infer<typeof cwipSpendSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const p = (
        await tx.query(
          `SELECT p.*, ca.code AS cwip_code
             FROM capital_wip_projects p
             JOIN accounts ca ON ca.id = p.cwip_account_id AND ca.tenant_id = p.tenant_id
            WHERE p.id = $1 FOR UPDATE OF p`,
          [projectId],
        )
      ).rows[0];
      if (!p) throw fail('CWIP_NOT_FOUND', 404, 'Capital project not found');
      if (p.status !== 'in_progress')
        throw fail('CWIP_NOT_ACTIVE', 409, 'This capital project is already closed');

      const bank = await this.resolveBank(tx, input.bankAccountId);
      const amt = BigInt(input.amountKobo);
      const spendId = randomUUID();

      // TX091: Dr 1511 CWIP / Cr Bank
      const entry = await this.posting.post(tx, a.tenantId, {
        entryDate: input.date,
        sourceType: 'cwip_spend',
        sourceId: spendId,
        currency: 'NGN',
        memo: `Capital project ${p.number}: ${input.description}`,
        postedBy: a.userId,
        journalType: 'J16',
        lines: [
          { accountCode: p.cwip_code as string, debit: amt },
          { accountCode: bank.code, credit: amt },
        ],
      });

      const nextAcc = BigInt(p.accumulated_kobo) + amt;
      await tx.query(
        `UPDATE capital_wip_projects SET accumulated_kobo = $2, updated_at = now() WHERE id = $1`,
        [projectId, nextAcc.toString()],
      );
      return { projectId, accumulatedKobo: nextAcc.toString(), entryId: entry.id };
    });
  }

  commissionCwip(a: Actor, projectId: string, input: z.infer<typeof cwipCommissionSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const p = (
        await tx.query(
          `SELECT p.*, ca.code AS cwip_code, ta.code AS target_code
             FROM capital_wip_projects p
             JOIN accounts ca ON ca.id = p.cwip_account_id AND ca.tenant_id = p.tenant_id
             JOIN accounts ta ON ta.id = p.target_account_id AND ta.tenant_id = p.tenant_id
            WHERE p.id = $1 FOR UPDATE OF p`,
          [projectId],
        )
      ).rows[0];
      if (!p) throw fail('CWIP_NOT_FOUND', 404, 'Capital project not found');
      if (p.status !== 'in_progress')
        throw fail('CWIP_NOT_ACTIVE', 409, 'This capital project is already closed');
      const total = BigInt(p.accumulated_kobo);
      if (total <= 0n)
        throw fail('ZERO_CWIP', 422, 'Record what was spent on the project before you finish it');

      // TX092: Dr Target PPE / Cr 1511 CWIP
      const entry = await this.posting.post(tx, a.tenantId, {
        entryDate: input.date,
        sourceType: 'cwip_commission',
        sourceId: projectId,
        currency: 'NGN',
        memo: `Commissioned ${p.number}: ${p.title}`,
        postedBy: a.userId,
        journalType: 'J16',
        lines: [
          { accountCode: p.target_code as string, debit: total },
          { accountCode: p.cwip_code as string, credit: total },
        ],
      });
      // from here on it is depreciated with everything else in the register
      const asset = await this.assets.registerBuilt(tx, a, {
        accountId: p.target_account_id as string,
        categoryId: input.categoryId,
        code: input.assetCode ?? (p.number as string),
        name: p.title as string,
        cost: total,
        date: input.date,
        usefulLifeMonths: input.usefulLifeMonths,
        residual:
          input.residualValueKobo === undefined ? undefined : BigInt(input.residualValueKobo),
        entryId: entry.id,
        notes: `Built as project ${p.number}`,
      });

      await tx.query(
        `UPDATE capital_wip_projects
            SET status = 'commissioned', commissioned_date = $2, commission_entry_id = $3, asset_id = $4, updated_at = now()
          WHERE id = $1`,
        [projectId, input.date, entry.id, asset.id],
      );
      return {
        projectId,
        status: 'commissioned' as const,
        commissionedKobo: total.toString(),
        entryId: entry.id,
        assetId: asset.id,
        assetCode: asset.code,
      };
    });
  }

  // ------------------------------------------------------------------ PPE Revaluation & Impairment (AT98, TX094-TX095)

  recordRevaluation(a: Actor, input: z.infer<typeof assetRevaluationSchema>) {
    return this.requests.submit(a, 'revaluation', input, {
      title: `${input.kind === 'impairment' ? 'Impairment' : 'Upward revaluation'} by ${input.valuer}: ${input.basis}`,
      amount: BigInt(input.amountKobo),
    });
  }

  private async recordRevaluationIn(
    tx: Tx,
    a: Actor,
    input: z.infer<typeof assetRevaluationSchema>,
  ) {
    const asset = (
      await tx.query(
        `SELECT id, code, type, is_active, COALESCE((flags->>'header')::boolean, false) AS is_header
             FROM accounts WHERE id = $1`,
        [input.assetAccountId],
      )
    ).rows[0];
    if (!asset || !asset.is_active || asset.is_header || asset.type !== 'asset') {
      throw fail('INVALID_ASSET_ACCOUNT', 422, 'Select an active fixed asset account');
    }

    const id = randomUUID();
    const number = await nextNumber(tx, a.tenantId, 'asset_revaluation', 'REV-');
    const amt = BigInt(input.amountKobo);

    let entryId: string;
    if (input.kind === 'revaluation_up') {
      // TX095 (J46): Dr Asset / Cr 3110 Revaluation reserves (OCI — never inflates P&L!)
      const revReserve = await this.accountByCode(tx, '3110');
      const entry = await this.posting.post(tx, a.tenantId, {
        entryDate: input.date,
        sourceType: 'asset_revaluation',
        sourceId: id,
        currency: 'NGN',
        memo: `PPE upward revaluation ${number} by ${input.valuer}`,
        postedBy: a.userId,
        journalType: 'J46',
        lines: [
          { accountCode: asset.code as string, debit: amt },
          { accountCode: revReserve.code, credit: amt },
        ],
      });
      entryId = entry.id;
    } else {
      // TX094 (J40): Dr 6503 Asset impairment / Cr 1513 Accumulated PPE impairment
      const impExp = await this.accountByCode(tx, '6503');
      const impAccum = await this.accountByCode(tx, '1513');
      const entry = await this.posting.post(tx, a.tenantId, {
        entryDate: input.date,
        sourceType: 'asset_impairment',
        sourceId: id,
        currency: 'NGN',
        memo: `PPE impairment ${number} by ${input.valuer}`,
        postedBy: a.userId,
        journalType: 'J40',
        lines: [
          { accountCode: impExp.code, debit: amt },
          { accountCode: impAccum.code, credit: amt },
        ],
      });
      entryId = entry.id;
    }

    await tx.query(
      `INSERT INTO asset_revaluations
           (id, tenant_id, number, kind, asset_account_id, valuation_date, amount_kobo, valuer, basis, entry_id, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [
        id,
        a.tenantId,
        number,
        input.kind,
        input.assetAccountId,
        input.date,
        amt.toString(),
        input.valuer,
        input.basis,
        entryId,
        a.userId,
      ],
    );

    await this.audit.record(tx, {
      module: 'accounting',
      action: `asset_${input.kind}`,
      category: 'financial',
      entityType: 'asset_revaluation',
      entityId: id,
      summary: `${number}: ${input.kind} of ${formatNaira(amt)} (${input.valuer})`,
    });

    return { id, number, kind: input.kind, amountKobo: amt.toString(), entryId };
  }
}
