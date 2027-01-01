import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type {
  createAumHoldingSchema,
  createInvestmentPoolSchema,
  createQuasiEquitySchema,
  createTakafulOperatorFundSchema,
  createUnitFundSchema,
  poolMovementSchema,
  poolReserveSchema,
  poolTransferSchema,
  quasiEquityMovementSchema,
  recordAumFeeSchema,
  recordTakafulOperatorTxnSchema,
  recordUnitFundTxnSchema,
  releasePoolReserveSchema,
  updateAumHoldingSchema,
} from '@barakah/contracts';
import type { z } from 'zod';
import {
  accountNumbered,
  bankCodeFor,
  fail,
  naira,
  nextNumber,
  onFramework,
} from '../accounting/shared.js';
import { AuditService } from '../audit/audit.service.js';
import {
  addRegisterEvent,
  EntryUndoRegistry,
  hasRegisterEvent,
  undoRegisterEvent,
  usedSince,
  type UndoEntry,
} from '../core/ledger/entry-undo.js';
import { PostingEngine } from '../core/ledger/posting.engine.js';
import { DbService, type Tx } from '../db/db.service.js';
import { formatNaira } from '../notifications/format.js';

interface Actor {
  tenantId: string;
  userId: string;
}

/**
 * Institutional Islamic Finance (AAOIFI FAS 45 Quasi-Equity, FAS 46 Off-BS AUM, FAS 47 Investment Pools).
 * Quasi-equity, investment pools and PER/IRR reserves are strictly gated to entities configured with
 * accounting_framework = 'aaoifi' (Module v2.0 §18, AT84-AT86).
 */
@Injectable()
export class IslamicInstitutionalService {
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(PostingEngine) private readonly posting: PostingEngine,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(EntryUndoRegistry) undo: EntryUndoRegistry,
  ) {
    undo.handle('investment_pool_movement', { undo: (tx, _a, e) => this.undoPoolMovement(tx, e) });
    undo.handle('investment_pool_transfer', { undo: (tx, _a, e) => this.undoPoolTransfer(tx, e) });
    undo.handle('investment_pool_reserve', { undo: (tx, _a, e) => this.undoPoolReserve(tx, e) });
    undo.handle(['quasi_equity_subscription', 'quasi_equity_redemption'], {
      undo: (tx, _a, e) => this.undoQuasiEquity(tx, e),
    });
    undo.handle('aum_fee', {
      can: hasRegisterEvent,
      undo: async (tx, _a, e) => {
        const v = await undoRegisterEvent(tx, e);
        await tx.query(
          `UPDATE aum_custody_holdings SET earned_fees_kobo = earned_fees_kobo - $2, updated_at = now() WHERE id = $1`,
          [v.ownerId, v.amount.toString()],
        );
        return {};
      },
    });
  }

  /** Marks the record of an entry as undone, and returns it. */
  private async undone(
    tx: Tx,
    table:
      | 'investment_pool_movements'
      | 'investment_pool_transfers'
      | 'investment_pool_reserves'
      | 'quasi_equity_movements',
    e: UndoEntry,
  ) {
    const r = (
      await tx.query(
        `UPDATE ${table} SET reversed_at = now() WHERE entry_id = $1 AND reversed_at IS NULL RETURNING *`,
        [e.id],
      )
    ).rows[0];
    if (!r) throw fail('ALREADY_REVERSED', 409, 'This entry has already been reversed');
    return r;
  }

  private async changePool(tx: Tx, id: string, delta: bigint) {
    const pool = (
      await tx.query(`SELECT name, carrying_kobo FROM investment_pools WHERE id = $1 FOR UPDATE`, [
        id,
      ])
    ).rows[0]!;
    const next = BigInt(pool.carrying_kobo) + delta;
    if (next < 0n)
      throw usedSince(
        `${pool.name} holds only ${naira(BigInt(pool.carrying_kobo))} now. Reverse what left it since first`,
      );
    await tx.query(
      `UPDATE investment_pools SET carrying_kobo = $2, updated_at = now() WHERE id = $1`,
      [id, next.toString()],
    );
  }

  private async undoPoolMovement(tx: Tx, e: UndoEntry) {
    const m = await this.undone(tx, 'investment_pool_movements', e);
    const amount = BigInt(m.amount_kobo);
    await this.changePool(tx, m.pool_id, m.kind === 'withdrawn' ? amount : -amount);
    return {};
  }

  private async undoPoolTransfer(tx: Tx, e: UndoEntry) {
    const t = await this.undone(tx, 'investment_pool_transfers', e);
    // in one order always, so two of these cannot wait for each other
    const moves: Array<[string, bigint]> = [
      [t.source_pool_id, BigInt(t.amount_kobo)],
      [t.destination_pool_id, -BigInt(t.amount_kobo)],
    ];
    for (const [id, delta] of moves.sort((x, y) => (x[0] < y[0] ? -1 : 1)))
      await this.changePool(tx, id, delta);
    return {};
  }

  private async undoPoolReserve(tx: Tx, e: UndoEntry) {
    const r = await this.undone(tx, 'investment_pool_reserves', e);
    const col = r.reserve_type === 'per' ? 'per_balance_kobo' : 'irr_balance_kobo';
    await tx.query(
      `UPDATE investment_pools SET ${col} = ${col} - $2, updated_at = now() WHERE id = $1`,
      [r.pool_id, r.amount_kobo],
    );
    return {};
  }

  private async undoQuasiEquity(tx: Tx, e: UndoEntry) {
    const m = await this.undone(tx, 'quasi_equity_movements', e);
    const q = (
      await tx.query(`SELECT * FROM quasi_equity_accounts WHERE id = $1 FOR UPDATE`, [m.account_id])
    ).rows[0]!;
    const amount = BigInt(m.amount_kobo);
    const next = BigInt(q.balance_kobo) + (m.kind === 'subscription' ? -amount : amount);
    if (next < 0n)
      throw usedSince(`${q.investor_name} has taken money out since. Reverse that first`);
    await tx.query(
      `UPDATE quasi_equity_accounts
          SET balance_kobo = $2::bigint, status = CASE WHEN $2::bigint > 0 THEN 'active' ELSE status END, updated_at = now()
        WHERE id = $1`,
      [m.account_id, next.toString()],
    );
    return {};
  }

  private async assertAaoifiProfile(tx: Tx) {
    const s = (await tx.query(`SELECT accounting_framework FROM tenant_settings LIMIT 1`)).rows[0];
    if (s?.accounting_framework !== 'aaoifi') {
      throw fail(
        'AAOIFI_PROFILE_REQUIRED',
        409,
        'Change the accounting framework to AAOIFI in company settings before you use investor accounts, investment pools or their reserves',
      );
    }
  }

  private async ensureAaoifiAccount(tx: Tx, code: '3601' | '3602' | '3603'): Promise<string> {
    if (!(await onFramework(tx))) return (await accountNumbered(tx, code)).code;
    const acc = (await tx.query(`SELECT id, code, is_active FROM accounts WHERE code = $1`, [code]))
      .rows[0];
    if (!acc)
      throw fail('ACCOUNT_MISSING', 422, `AAOIFI account ${code} is missing from the chart`);
    if (!acc.is_active) {
      await tx.query(`UPDATE accounts SET is_active = true WHERE id = $1`, [acc.id]);
    }
    return acc.code as string;
  }

  private async resolveBankCode(tx: Tx, bankAccountId?: string): Promise<string> {
    const bankCode = await bankCodeFor(tx, 'bank_transfer', bankAccountId);
    if (bankCode) return bankCode;
    const def = (
      await tx.query(
        `SELECT a.code FROM account_mappings m
           JOIN accounts a ON a.id = m.account_id AND a.tenant_id = m.tenant_id
          WHERE m.key = 'BANK_DEFAULT'`,
      )
    ).rows[0];
    if (!def) throw fail('BANK_ACCOUNT_MISSING', 422, 'No default bank account found');
    return def.code as string;
  }

  overview(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const [settings, pools, quasi, aum] = await Promise.all([
        tx.query(`SELECT accounting_framework, entity_profile FROM tenant_settings LIMIT 1`),
        tx.query(
          `SELECT p.*, a.code AS acc_code, a.name AS acc_name
             FROM investment_pools p
             JOIN accounts a ON a.id = p.asset_account_id AND a.tenant_id = p.tenant_id
            ORDER BY p.status ASC, p.created_at DESC`,
        ),
        tx.query(
          `SELECT q.*, p.name AS pool_name
             FROM quasi_equity_accounts q
             LEFT JOIN investment_pools p ON p.id = q.pool_id AND p.tenant_id = q.tenant_id
            ORDER BY q.status ASC, q.created_at DESC`,
        ),
        tx.query(
          `SELECT h.*, h.valuation_date::text AS vd
             FROM aum_custody_holdings h
            ORDER BY h.status ASC, h.valuation_date DESC`,
        ),
      ]);

      return {
        aaoifiEnabled: settings.rows[0]?.accounting_framework === 'aaoifi',
        accountingFramework: (settings.rows[0]?.accounting_framework as string) ?? 'ifrs_sme_2027',
        pools: pools.rows.map((p) => ({
          id: p.id as string,
          number: p.number as string,
          name: p.name as string,
          mandate: p.mandate as 'unrestricted' | 'restricted',
          assetAccountId: p.asset_account_id as string,
          assetAccountCode: p.acc_code as string,
          assetAccountName: p.acc_name as string,
          carryingKobo: String(p.carrying_kobo),
          perBalanceKobo: String(p.per_balance_kobo),
          irrBalanceKobo: String(p.irr_balance_kobo),
          shariahApprovalRef: p.shariah_approval_ref as string,
          status: p.status as 'active' | 'closed',
        })),
        quasiEquityAccounts: quasi.rows.map((q) => ({
          id: q.id as string,
          number: q.number as string,
          investorName: q.investor_name as string,
          poolId: (q.pool_id as string | null) ?? null,
          poolName: (q.pool_name as string | null) ?? null,
          mandate: q.mandate as 'unrestricted' | 'restricted',
          profitShareBp: Number(q.profit_share_bp),
          balanceKobo: String(q.balance_kobo),
          shariahRef: q.shariah_ref as string,
          status: q.status as 'active' | 'redeemed',
        })),
        aumHoldings: aum.rows.map((h) => ({
          id: h.id as string,
          number: h.number as string,
          clientName: h.client_name as string,
          custodianName: h.custodian_name as string,
          assetDescription: h.asset_description as string,
          mandate: h.mandate as string,
          units: String(h.units),
          valuationKobo: String(h.valuation_kobo),
          valuationDate: h.vd as string,
          earnedFeesKobo: String(h.earned_fees_kobo),
          status: h.status as 'active' | 'closed',
        })),
      };
    });
  }

  // ------------------------------------------------------------------ Investment Pools (FAS 47, AT84)

  createPool(a: Actor, input: z.infer<typeof createInvestmentPoolSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      await this.assertAaoifiProfile(tx);
      const acc = (
        await tx.query(
          `SELECT id, type, is_active, COALESCE((flags->>'header')::boolean, false) AS is_header
             FROM accounts WHERE id = $1`,
          [input.assetAccountId],
        )
      ).rows[0];
      if (!acc || !acc.is_active || acc.is_header || acc.type !== 'asset') {
        throw fail('INVALID_POOL_ACCOUNT', 422, 'Investment pool must use an active asset account');
      }

      const id = randomUUID();
      const number = await nextNumber(tx, a.tenantId, 'investment_pool', 'POOL-');
      await tx.query(
        `INSERT INTO investment_pools (id, tenant_id, number, name, mandate, asset_account_id, shariah_approval_ref, notes, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          id,
          a.tenantId,
          number,
          input.name,
          input.mandate,
          input.assetAccountId,
          input.shariahApprovalRef,
          input.notes ?? null,
          a.userId,
        ],
      );
      return { id, number };
    });
  }

  private assertOpen(pool: { name: string; status: string }) {
    if (pool.status !== 'active') throw fail('POOL_CLOSED', 409, `${pool.name} is closed`);
  }
  private assertHolds(pool: { name: string; carrying_kobo: string }, amount: bigint) {
    if (amount > BigInt(pool.carrying_kobo))
      throw fail(
        'EXCEEDS_POOL_BALANCE',
        409,
        `${pool.name} holds only ${naira(BigInt(pool.carrying_kobo))}`,
      );
  }

  /** What a pool holds starts here: money invested through it, or an investment the books already had. */
  recordPoolMovement(a: Actor, poolId: string, input: z.infer<typeof poolMovementSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      await this.assertAaoifiProfile(tx);
      const pool = (
        await tx.query(
          `SELECT p.*, a.code AS acc_code
             FROM investment_pools p
             JOIN accounts a ON a.id = p.asset_account_id AND a.tenant_id = p.tenant_id
            WHERE p.id = $1 FOR UPDATE OF p`,
          [poolId],
        )
      ).rows[0];
      if (!pool) throw fail('POOL_NOT_FOUND', 404, 'Investment pool not found');
      this.assertOpen(pool);
      const amount = BigInt(input.amountKobo);
      const id = randomUUID();
      let entryId: string | null = null;
      if (input.kind === 'withdrawn') this.assertHolds(pool, amount);
      if (input.kind === 'already_held') {
        // two people giving the same investment to two pools would count it twice
        await tx.query(`SELECT 1 FROM accounts WHERE id = $1 FOR UPDATE`, [pool.asset_account_id]);
        const free = BigInt(
          (
            await tx.query(
              `SELECT COALESCE((SELECT SUM(debit - credit) FROM journal_lines WHERE account_id = $1), 0)
                    - COALESCE((SELECT SUM(carrying_kobo) FROM investment_pools WHERE asset_account_id = $1), 0) AS free`,
              [pool.asset_account_id],
            )
          ).rows[0].free,
        );
        if (amount > free)
          throw fail(
            'EXCEEDS_ACCOUNT_BALANCE',
            409,
            `Account ${pool.acc_code} has only ${naira(free > 0n ? free : 0n)} that is not in a pool yet`,
          );
      } else {
        const bank = await this.resolveBankCode(tx, input.bankAccountId);
        const asset = pool.acc_code as string;
        const entry = await this.posting.post(tx, a.tenantId, {
          entryDate: input.date,
          sourceType: 'investment_pool_movement',
          sourceId: id,
          currency: 'NGN',
          memo: `${input.kind === 'funded' ? 'Invested through' : 'Taken out of'} ${pool.number} ${pool.name}`,
          postedBy: a.userId,
          journalType: 'J28',
          lines:
            input.kind === 'funded'
              ? [
                  { accountCode: asset, debit: amount },
                  { accountCode: bank, credit: amount },
                ]
              : [
                  { accountCode: bank, debit: amount },
                  { accountCode: asset, credit: amount },
                ],
        });
        entryId = entry.id;
      }
      const next = BigInt(pool.carrying_kobo) + (input.kind === 'withdrawn' ? -amount : amount);
      await tx.query(
        `UPDATE investment_pools SET carrying_kobo = $2, updated_at = now() WHERE id = $1`,
        [poolId, next.toString()],
      );
      await tx.query(
        `INSERT INTO investment_pool_movements (id, tenant_id, pool_id, kind, movement_date, amount_kobo, entry_id, notes, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          id,
          a.tenantId,
          poolId,
          input.kind,
          input.date,
          amount.toString(),
          entryId,
          input.notes ?? null,
          a.userId,
        ],
      );
      await this.audit.record(tx, {
        module: 'islamic',
        action: `investment_pool_${input.kind}`,
        category: 'financial',
        entityType: 'investment_pool',
        entityId: poolId,
        summary: `${pool.number}: ${input.kind.replace('_', ' ')} ${formatNaira(amount)}`,
      });
      return { id, carryingKobo: next.toString(), entryId };
    });
  }

  transferBetweenPools(a: Actor, input: z.infer<typeof poolTransferSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      await this.assertAaoifiProfile(tx);
      const pools = (
        await tx.query(
          `SELECT p.*, a.code AS acc_code
             FROM investment_pools p
             JOIN accounts a ON a.id = p.asset_account_id AND a.tenant_id = p.tenant_id
            WHERE p.id IN ($1, $2) FOR UPDATE OF p`,
          [input.sourcePoolId, input.destinationPoolId],
        )
      ).rows;
      const src = pools.find((p) => p.id === input.sourcePoolId);
      const dst = pools.find((p) => p.id === input.destinationPoolId);
      if (!src || !dst) throw fail('POOL_NOT_FOUND', 404, 'Source or destination pool not found');

      const amount = BigInt(input.amountKobo);
      this.assertOpen(src);
      this.assertOpen(dst);
      this.assertHolds(src, amount);
      const id = randomUUID();
      const number = await nextNumber(tx, a.tenantId, 'pool_transfer', 'PTR-');

      // TX204 (J45): Dr Destination pool asset / Cr Source pool asset — conserves total value, no invented income!
      const entry = await this.posting.post(tx, a.tenantId, {
        entryDate: input.date,
        sourceType: 'investment_pool_transfer',
        sourceId: id,
        currency: 'NGN',
        memo: `Pool transfer ${number}: ${src.name} -> ${dst.name} (${input.valuationBasis})`,
        postedBy: a.userId,
        journalType: 'J45',
        lines: [
          { accountCode: dst.acc_code as string, debit: amount },
          { accountCode: src.acc_code as string, credit: amount },
        ],
      });

      const nextSrc = BigInt(src.carrying_kobo) - amount;
      const nextDst = BigInt(dst.carrying_kobo) + amount;

      await tx.query(
        `UPDATE investment_pools SET carrying_kobo = $2, updated_at = now() WHERE id = $1`,
        [src.id, nextSrc.toString()],
      );
      await tx.query(
        `UPDATE investment_pools SET carrying_kobo = $2, updated_at = now() WHERE id = $1`,
        [dst.id, nextDst.toString()],
      );
      await tx.query(
        `INSERT INTO investment_pool_transfers
           (id, tenant_id, number, source_pool_id, destination_pool_id, transfer_date, amount_kobo, valuation_basis, entry_id, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [
          id,
          a.tenantId,
          number,
          input.sourcePoolId,
          input.destinationPoolId,
          input.date,
          amount.toString(),
          input.valuationBasis,
          entry.id,
          a.userId,
        ],
      );

      return {
        id,
        number,
        entryId: entry.id,
        sourceCarryingKobo: nextSrc.toString(),
        destinationCarryingKobo: nextDst.toString(),
      };
    });
  }

  allocatePoolReserve(a: Actor, poolId: string, input: z.infer<typeof poolReserveSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      await this.assertAaoifiProfile(tx);
      const pool = (
        await tx.query(`SELECT * FROM investment_pools WHERE id = $1 FOR UPDATE`, [poolId])
      ).rows[0];
      if (!pool) throw fail('POOL_NOT_FOUND', 404, 'Investment pool not found');

      const srcAcc = (
        await tx.query(
          `SELECT id, code, is_active, COALESCE((flags->>'header')::boolean, false) AS is_header
             FROM accounts WHERE id = $1`,
          [input.sourceAccountId],
        )
      ).rows[0];
      if (!srcAcc || !srcAcc.is_active || srcAcc.is_header) {
        throw fail('INVALID_SOURCE_ACCOUNT', 422, 'Select an active source account');
      }

      const reserveCode = await this.ensureAaoifiAccount(
        tx,
        input.reserveType === 'per' ? '3602' : '3603',
      );
      const amount = BigInt(input.amountKobo);
      const id = randomUUID();

      // TX205 (J41): Dr Eligible pool result/fund component / Cr 3602 PER or 3603 IRR
      const entry = await this.posting.post(tx, a.tenantId, {
        entryDate: input.date,
        sourceType: 'investment_pool_reserve',
        sourceId: id,
        currency: 'NGN',
        memo: `${input.reserveType.toUpperCase()} allocation for ${pool.name} (${input.shariahRef})`,
        postedBy: a.userId,
        journalType: 'J41',
        lines: [
          { accountCode: srcAcc.code as string, debit: amount },
          { accountCode: reserveCode, credit: amount },
        ],
      });

      const col = input.reserveType === 'per' ? 'per_balance_kobo' : 'irr_balance_kobo';
      const nextBal = BigInt(pool[col]) + amount;
      await tx.query(`UPDATE investment_pools SET ${col} = $2, updated_at = now() WHERE id = $1`, [
        poolId,
        nextBal.toString(),
      ]);
      await tx.query(
        `INSERT INTO investment_pool_reserves
           (id, tenant_id, pool_id, reserve_type, allocation_date, amount_kobo, source_account_id, beneficiary_note, shariah_ref, entry_id, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [
          id,
          a.tenantId,
          poolId,
          input.reserveType,
          input.date,
          amount.toString(),
          input.sourceAccountId,
          input.beneficiaryNote,
          input.shariahRef,
          entry.id,
          a.userId,
        ],
      );

      return {
        id,
        reserveType: input.reserveType,
        balanceKobo: nextBal.toString(),
        entryId: entry.id,
      };
    });
  }

  // ------------------------------------------------------------------ Quasi-Equity (FAS 45, AT85)

  createQuasiEquity(a: Actor, input: z.infer<typeof createQuasiEquitySchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      await this.assertAaoifiProfile(tx);
      const id = randomUUID();
      const number = await nextNumber(tx, a.tenantId, 'quasi_equity', 'QE-');
      await tx.query(
        `INSERT INTO quasi_equity_accounts
           (id, tenant_id, number, investor_name, pool_id, mandate, profit_share_bp, shariah_ref, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          id,
          a.tenantId,
          number,
          input.investorName,
          input.poolId ?? null,
          input.mandate,
          input.profitShareBp,
          input.shariahRef,
          a.userId,
        ],
      );
      return { id, number };
    });
  }

  recordQuasiEquityMovement(
    a: Actor,
    accountId: string,
    input: z.infer<typeof quasiEquityMovementSchema>,
  ) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      await this.assertAaoifiProfile(tx);
      const q = (
        await tx.query(`SELECT * FROM quasi_equity_accounts WHERE id = $1 FOR UPDATE`, [accountId])
      ).rows[0];
      if (!q) throw fail('QUASI_EQUITY_NOT_FOUND', 404, 'Quasi-equity account not found');

      const amount = BigInt(input.amountKobo);
      const curBal = BigInt(q.balance_kobo);
      if (input.kind === 'redemption' && amount > curBal) {
        throw fail(
          'EXCEEDS_QUASI_EQUITY_BALANCE',
          409,
          `The investor cannot take out more than ${formatNaira(curBal)}`,
        );
      }

      const qeCode = await this.ensureAaoifiAccount(tx, '3601');
      const bankCode = await this.resolveBankCode(tx, input.bankAccountId);
      const movId = randomUUID();

      // TX201 (subscription): Dr Bank / Cr 3601; TX202 (redemption): Dr 3601 / Cr Bank
      const lines =
        input.kind === 'subscription'
          ? [
              { accountCode: bankCode, debit: amount },
              { accountCode: qeCode, credit: amount },
            ]
          : [
              { accountCode: qeCode, debit: amount },
              { accountCode: bankCode, credit: amount },
            ];

      const entry = await this.posting.post(tx, a.tenantId, {
        entryDate: input.date,
        sourceType: `quasi_equity_${input.kind}`,
        sourceId: movId,
        currency: 'NGN',
        memo: `Quasi-equity ${input.kind} ${q.number} (${q.investor_name})`,
        postedBy: a.userId,
        journalType: 'J28',
        lines,
      });

      const nextBal = input.kind === 'subscription' ? curBal + amount : curBal - amount;
      await tx.query(
        `UPDATE quasi_equity_accounts
            SET balance_kobo = $2::bigint,
                status = CASE WHEN $2::bigint = 0 AND $3 = 'redemption' THEN 'redeemed' ELSE 'active' END,
                updated_at = now()
          WHERE id = $1`,
        [accountId, nextBal.toString(), input.kind],
      );
      await tx.query(
        `INSERT INTO quasi_equity_movements (id, tenant_id, account_id, kind, movement_date, amount_kobo, entry_id, notes, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          movId,
          a.tenantId,
          accountId,
          input.kind,
          input.date,
          amount.toString(),
          entry.id,
          input.notes ?? null,
          a.userId,
        ],
      );

      return { movementId: movId, balanceKobo: nextBal.toString(), entryId: entry.id };
    });
  }

  // ------------------------------------------------------------------ Off-Balance-Sheet AUM (FAS 46, AT86)

  createAumHolding(a: Actor, input: z.infer<typeof createAumHoldingSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      // Strictly off-balance-sheet custody record (TX203, AT86): ZERO GL entries!
      const id = randomUUID();
      const number = await nextNumber(tx, a.tenantId, 'aum_holding', 'AUM-');
      await tx.query(
        `INSERT INTO aum_custody_holdings
           (id, tenant_id, number, client_name, custodian_name, asset_description, mandate, units, valuation_kobo, valuation_date, notes, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [
          id,
          a.tenantId,
          number,
          input.clientName,
          input.custodianName,
          input.assetDescription,
          input.mandate,
          input.units,
          input.valuationKobo,
          input.valuationDate,
          input.notes ?? null,
          a.userId,
        ],
      );

      await this.audit.record(tx, {
        module: 'islamic',
        action: 'aum_holding_recorded',
        category: 'financial',
        entityType: 'aum_custody_holding',
        entityId: id,
        summary: `Assets held for a client: ${number}, for ${input.clientName}`,
      });

      return { id, number };
    });
  }

  recordAumFee(a: Actor, holdingId: string, input: z.infer<typeof recordAumFeeSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const h = (
        await tx.query(`SELECT * FROM aum_custody_holdings WHERE id = $1 FOR UPDATE`, [holdingId])
      ).rows[0];
      if (!h) throw fail('AUM_NOT_FOUND', 404, 'That holding was not found');

      const amount = BigInt(input.amountKobo);
      const feeId = randomUUID();
      const debitCode = input.receivedInCash
        ? await this.resolveBankCode(tx, input.bankAccountId)
        : (await accountNumbered(tx, '1206')).code; // Commission/fee receivable

      // TX193 / TX203: Only earned operator Wakala/management fee enters the operator's GL!
      const entry = await this.posting.post(tx, a.tenantId, {
        entryDate: input.date,
        sourceType: 'aum_fee',
        sourceId: feeId,
        currency: 'NGN',
        memo: `Management fee ${h.number} (${h.client_name}): ${input.description}`,
        postedBy: a.userId,
        journalType: 'J28',
        lines: [
          { accountCode: debitCode, debit: amount },
          { accountKey: 'WAKALA_FEES', credit: amount },
        ],
      });

      await addRegisterEvent(tx, a, {
        id: feeId,
        kind: 'aum_fee',
        ownerId: holdingId,
        amount,
        entryId: entry.id,
      });
      const nextFees = BigInt(h.earned_fees_kobo) + amount;
      await tx.query(
        `UPDATE aum_custody_holdings SET earned_fees_kobo = $2, updated_at = now() WHERE id = $1`,
        [holdingId, nextFees.toString()],
      );

      return { feeId, earnedFeesKobo: nextFees.toString(), entryId: entry.id };
    });
  }

  /** FAS 47: Release / drawdown PER (3602) or IRR (3603) reserve to smooth returns or absorb losses. */
  releasePoolReserve(a: Actor, poolId: string, input: z.infer<typeof releasePoolReserveSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      await this.assertAaoifiProfile(tx);
      const p = (
        await tx.query(`SELECT * FROM investment_pools WHERE id = $1 FOR UPDATE`, [poolId])
      ).rows[0];
      if (!p) throw fail('POOL_NOT_FOUND', 404, 'Investment pool not found');
      const amount = BigInt(input.amountKobo);
      const col = input.reserveKind === 'per' ? 'per_balance_kobo' : 'irr_balance_kobo';
      const avail = BigInt(p[col]);
      if (amount > avail) {
        throw fail(
          'INSUFFICIENT_RESERVE',
          409,
          `${input.reserveKind.toUpperCase()} balance is only ${naira(avail)}`,
        );
      }

      const reserveCode = (await accountNumbered(tx, input.reserveKind === 'per' ? '3602' : '3603'))
        .code;
      const destCode = (await accountNumbered(tx, '4208')).code;
      const eventId = randomUUID();

      const entry = await this.posting.post(tx, a.tenantId, {
        entryDate: input.date,
        sourceType: `pool_${input.reserveKind}_release`,
        sourceId: eventId,
        currency: 'NGN',
        memo: `Release ${input.reserveKind.toUpperCase()} from ${p.code}: ${input.description}`,
        postedBy: a.userId,
        journalType: 'J45',
        lines: [
          { accountCode: reserveCode, debit: amount },
          { accountCode: destCode, credit: amount },
        ],
      });

      const nextBal = avail - amount;
      await tx.query(`UPDATE investment_pools SET ${col} = $2, updated_at = now() WHERE id = $1`, [
        poolId,
        nextBal.toString(),
      ]);

      return {
        poolId,
        reserveKind: input.reserveKind,
        remainingKobo: nextBal.toString(),
        entryId: entry.id,
      };
    });
  }

  /** Close an investment pool once its carrying balance is zero. */
  closePool(a: Actor, poolId: string) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      await this.assertAaoifiProfile(tx);
      const p = (
        await tx.query(
          `SELECT id, number, carrying_kobo FROM investment_pools WHERE id = $1 FOR UPDATE`,
          [poolId],
        )
      ).rows[0];
      if (!p) throw fail('POOL_NOT_FOUND', 404, 'Investment pool not found');
      if (BigInt(p.carrying_kobo) !== 0n) {
        throw fail('POOL_NOT_EMPTY', 409, `Pool ${p.number} still has non-zero carrying value`);
      }
      await tx.query(
        `UPDATE investment_pools SET status = 'closed', updated_at = now() WHERE id = $1`,
        [poolId],
      );
      return { poolId, status: 'closed' as const };
    });
  }

  /** FAS 46: Update off-balance-sheet AUM custody valuation or close holding (zero GL lines). */
  updateAumHolding(a: Actor, holdingId: string, input: z.infer<typeof updateAumHoldingSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      await this.assertAaoifiProfile(tx);
      const h = (
        await tx.query(`SELECT id FROM aum_custody_holdings WHERE id = $1 FOR UPDATE`, [holdingId])
      ).rows[0];
      if (!h) throw fail('AUM_NOT_FOUND', 404, 'AUM custody holding not found');
      await tx.query(
        `UPDATE aum_custody_holdings
            SET valuation_kobo = COALESCE($2::bigint, valuation_kobo),
                valuation_date = COALESCE($3::date, valuation_date),
                units = COALESCE($4, units),
                status = COALESCE($5, status),
                notes = COALESCE($6, notes),
                updated_at = now()
          WHERE id = $1`,
        [
          holdingId,
          input.valuationKobo ?? null,
          input.valuationDate ?? null,
          input.units ?? null,
          input.status ?? null,
          input.notes ?? null,
        ],
      );
      return { holdingId, status: input.status ?? 'active', postedGlLines: 0 };
    });
  }

  // ---------------------------------------------------------------- Tier 3B: Takaful Operator Perspective (AAOIFI FAS 43)

  listTakafulFunds(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const funds = (
        await tx.query(`SELECT * FROM takaful_operator_funds ORDER BY created_at DESC`)
      ).rows;
      const txns = (
        await tx.query(
          `SELECT * FROM takaful_operator_transactions ORDER BY txn_date DESC, created_at DESC LIMIT 200`,
        )
      ).rows;
      return {
        funds: funds.map((f) => ({
          id: f.id as string,
          code: f.code as string,
          name: f.name as string,
          model: f.model as string,
          wakalaFeeBp: Number(f.wakala_fee_bp),
          surplusShareParticipantBp: Number(f.surplus_share_participant_bp),
          tabarruBalanceKobo: String(f.tabarru_balance_kobo),
          wakalaFeeEarnedKobo: String(f.wakala_fee_earned_kobo),
          qardSupportKobo: String(f.qard_support_kobo),
          status: f.status as string,
        })),
        transactions: txns,
      };
    });
  }

  createTakafulFund(a: Actor, input: z.infer<typeof createTakafulOperatorFundSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const id = randomUUID();
      await tx.query(
        `INSERT INTO takaful_operator_funds
           (id, tenant_id, code, name, model, wakala_fee_bp, surplus_share_participant_bp, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [
          id,
          a.tenantId,
          input.code.toUpperCase(),
          input.name,
          input.model,
          input.wakalaFeeBp,
          input.surplusShareParticipantBp,
          a.userId,
        ],
      );
      return { id, code: input.code.toUpperCase(), name: input.name, status: 'active' as const };
    });
  }

  recordTakafulTransaction(
    a: Actor,
    fundId: string,
    input: z.infer<typeof recordTakafulOperatorTxnSchema>,
  ) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const f = (
        await tx.query(`SELECT * FROM takaful_operator_funds WHERE id = $1 FOR UPDATE`, [fundId])
      ).rows[0];
      if (!f) throw fail('TAKAFUL_FUND_NOT_FOUND', 404, 'Takaful risk fund not found');
      const amt = BigInt(input.amountKobo);
      let tabarruDelta = 0n;
      let wakalaFee = 0n;
      let qardDelta = 0n;
      let participantShare = 0n;
      let operatorShare = 0n;

      if (input.txnType === 'contribution') {
        wakalaFee = (amt * BigInt(Number(f.wakala_fee_bp))) / 10_000n;
        tabarruDelta = amt - wakalaFee;
      } else if (input.txnType === 'claim_paid') {
        tabarruDelta = -amt;
      } else if (input.txnType === 'qard_support') {
        tabarruDelta = amt;
        qardDelta = amt;
      } else if (input.txnType === 'qard_repayment') {
        const curQard = BigInt(f.qard_support_kobo as string);
        if (amt > curQard)
          throw fail('EXCEEDS_QARD_SUPPORT', 422, 'Repayment exceeds Qard support balance');
        tabarruDelta = -amt;
        qardDelta = -amt;
      } else if (input.txnType === 'surplus_distribution') {
        const curTabarru = BigInt(f.tabarru_balance_kobo as string);
        if (amt > curTabarru)
          throw fail(
            'INSUFFICIENT_SURPLUS',
            422,
            'Surplus distribution exceeds Tabarru risk fund balance',
          );
        participantShare = (amt * BigInt(Number(f.surplus_share_participant_bp))) / 10_000n;
        operatorShare = amt - participantShare;
        tabarruDelta = -amt;
      }

      const txnId = randomUUID();
      await tx.query(
        `INSERT INTO takaful_operator_transactions
           (id, tenant_id, fund_id, txn_type, txn_date, amount_kobo, wakala_fee_kobo, net_tabarru_kobo,
            participant_share_kobo, operator_share_kobo, counterparty, description, created_by)
         VALUES ($1,$2,$3,$4,$5::date,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [
          txnId,
          a.tenantId,
          fundId,
          input.txnType,
          input.txnDate,
          amt.toString(),
          wakalaFee.toString(),
          tabarruDelta.toString(),
          participantShare.toString(),
          operatorShare.toString(),
          input.counterparty ?? null,
          input.description,
          a.userId,
        ],
      );

      const updated = (
        await tx.query(
          `UPDATE takaful_operator_funds
              SET tabarru_balance_kobo = tabarru_balance_kobo + $2::bigint,
                  wakala_fee_earned_kobo = wakala_fee_earned_kobo + $3::bigint,
                  qard_support_kobo = qard_support_kobo + $4::bigint,
                  updated_at = now()
            WHERE id = $1
            RETURNING tabarru_balance_kobo::text, wakala_fee_earned_kobo::text, qard_support_kobo::text`,
          [fundId, tabarruDelta.toString(), wakalaFee.toString(), qardDelta.toString()],
        )
      ).rows[0]!;

      return {
        transactionId: txnId,
        wakalaFeeKobo: wakalaFee.toString(),
        netTabarruDeltaKobo: tabarruDelta.toString(),
        participantShareKobo: participantShare.toString(),
        operatorShareKobo: operatorShare.toString(),
        tabarruBalanceKobo: updated.tabarru_balance_kobo as string,
        wakalaFeeEarnedKobo: updated.wakala_fee_earned_kobo as string,
        qardSupportKobo: updated.qard_support_kobo as string,
      };
    });
  }

  // ---------------------------------------------------------------- Tier 3B: Islamic Fund Manager Unitized NAV (AAOIFI FAS 14)

  listUnitFunds(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const funds = (await tx.query(`SELECT * FROM islamic_unit_funds ORDER BY created_at DESC`))
        .rows;
      const txns = (
        await tx.query(
          `SELECT * FROM islamic_unit_transactions ORDER BY txn_date DESC, created_at DESC LIMIT 200`,
        )
      ).rows;
      return {
        funds: funds.map((f) => ({
          id: f.id as string,
          code: f.code as string,
          name: f.name as string,
          currency: f.currency as string,
          totalUnitsMilli: String(f.total_units_milli),
          navKobo: String(f.nav_kobo),
          navPerUnitKobo: String(f.nav_per_unit_kobo),
          managementFeeBp: Number(f.management_fee_bp),
          status: f.status as string,
        })),
        transactions: txns,
      };
    });
  }

  createUnitFund(a: Actor, input: z.infer<typeof createUnitFundSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const id = randomUUID();
      await tx.query(
        `INSERT INTO islamic_unit_funds
           (id, tenant_id, code, name, currency, initial_nav_per_unit_kobo, nav_per_unit_kobo,
            management_fee_bp, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$6,$7,$8)`,
        [
          id,
          a.tenantId,
          input.code.toUpperCase(),
          input.name,
          input.currency.toUpperCase(),
          input.initialNavPerUnitKobo,
          input.managementFeeBp,
          a.userId,
        ],
      );
      return {
        id,
        code: input.code.toUpperCase(),
        navPerUnitKobo: input.initialNavPerUnitKobo,
        status: 'active' as const,
      };
    });
  }

  recordUnitFundTransaction(
    a: Actor,
    fundId: string,
    input: z.infer<typeof recordUnitFundTxnSchema>,
  ) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const f = (
        await tx.query(`SELECT * FROM islamic_unit_funds WHERE id = $1 FOR UPDATE`, [fundId])
      ).rows[0];
      if (!f) throw fail('UNIT_FUND_NOT_FOUND', 404, 'Islamic unit fund not found');

      let totalUnits = BigInt(f.total_units_milli as string);
      let nav = BigInt(f.nav_kobo as string);
      let navPerUnit = BigInt(f.nav_per_unit_kobo as string);
      const amt = BigInt(input.amountKobo);
      let unitsDelta = 0n;

      if (input.txnType === 'subscription') {
        // units_milli = (amount_kobo * 1000) / nav_per_unit_kobo
        unitsDelta = (amt * 1000n) / navPerUnit;
        totalUnits += unitsDelta;
        nav += amt;
      } else if (input.txnType === 'redemption') {
        unitsDelta = -((amt * 1000n) / navPerUnit);
        if (totalUnits + unitsDelta < 0n || amt > nav)
          throw fail('INSUFFICIENT_UNITS', 422, 'Redemption exceeds fund units or NAV');
        totalUnits += unitsDelta;
        nav -= amt;
      } else if (input.txnType === 'nav_valuation') {
        // Mark total NAV to market; recompute NAV per unit = (nav * 1000) / total_units_milli
        nav = amt;
        if (totalUnits > 0n) {
          navPerUnit = (nav * 1000n) / totalUnits;
          if (navPerUnit <= 0n) navPerUnit = 1n;
        }
      } else if (input.txnType === 'dividend_distribution') {
        if (amt > nav) throw fail('INSUFFICIENT_NAV', 422, 'Dividend exceeds fund NAV');
        nav -= amt;
        if (totalUnits > 0n) {
          navPerUnit = (nav * 1000n) / totalUnits;
          if (navPerUnit <= 0n) navPerUnit = 1n;
        }
      }

      const txnId = randomUUID();
      await tx.query(
        `INSERT INTO islamic_unit_transactions
           (id, tenant_id, fund_id, txn_type, txn_date, investor_name, amount_kobo, units_milli,
            nav_per_unit_kobo, notes, created_by)
         VALUES ($1,$2,$3,$4,$5::date,$6,$7,$8,$9,$10,$11)`,
        [
          txnId,
          a.tenantId,
          fundId,
          input.txnType,
          input.txnDate,
          input.investorName ?? null,
          amt.toString(),
          unitsDelta.toString(),
          navPerUnit.toString(),
          input.notes ?? null,
          a.userId,
        ],
      );

      await tx.query(
        `UPDATE islamic_unit_funds
            SET total_units_milli = $2, nav_kobo = $3, nav_per_unit_kobo = $4, updated_at = now()
          WHERE id = $1`,
        [fundId, totalUnits.toString(), nav.toString(), navPerUnit.toString()],
      );

      return {
        transactionId: txnId,
        unitsDeltaMilli: unitsDelta.toString(),
        totalUnitsMilli: totalUnits.toString(),
        navKobo: nav.toString(),
        navPerUnitKobo: navPerUnit.toString(),
      };
    });
  }
}
