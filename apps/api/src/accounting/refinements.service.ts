import { randomBytes, randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { PostingEngine } from '../core/ledger/posting.engine.js';
import { DbService } from '../db/db.service.js';
import { QuickSaleService } from './quick-sale.service.js';
import { accountNumbered, bankCodeFor, fail, nextNumber, onFramework } from './shared.js';

const kobo = z
  .string()
  .regex(/^\d{1,15}$/, 'Amount in kobo, digits only')
  .refine((v) => BigInt(v) > 0n, 'Amount must be greater than zero');
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');

export const createExternalCommissionSchema = z
  .object({
    payeeName: z.string().trim().min(2).max(160),
    payeePhone: z.string().trim().max(40).optional(),
    invoiceId: z.string().uuid(),
    amountKobo: kobo,
    paymentDate: date,
    method: z.enum(['cash', 'bank_transfer', 'cheque', 'card', 'pos', 'mobile_money']),
    bankAccountId: z.string().uuid().optional(),
    notes: z.string().trim().max(400).optional(),
  })
  .strict();

export const createMarketplaceIntegrationSchema = z
  .object({
    provider: z.enum(['jumia', 'jiji', 'konga', 'shopify', 'woocommerce']),
    storeName: z.string().trim().min(2).max(120),
    apiKey: z.string().trim().max(200).optional(),
    syncInventory: z.boolean().default(true),
    autoInvoice: z.boolean().default(true),
    autoReceipt: z.boolean().default(true),
  })
  .strict();

export const updateMarketplaceIntegrationSchema = z
  .object({
    isActive: z.boolean().optional(),
    syncInventory: z.boolean().optional(),
    autoInvoice: z.boolean().optional(),
    autoReceipt: z.boolean().optional(),
  })
  .strict();

export const syncMarketplaceOrderSchema = z
  .object({
    orderRef: z.string().trim().min(2).max(80),
    method: z
      .enum(['bank_transfer', 'card', 'pos', 'mobile_money', 'cash'])
      .default('bank_transfer'),
    bankAccountId: z.string().uuid().optional(),
    lines: z
      .array(
        z
          .object({
            description: z.string().trim().min(1).max(200),
            itemId: z.string().uuid().optional(),
            quantity: z.string().regex(/^\d{1,9}(\.\d{1,3})?$/),
            unitPrice: kobo,
            taxRateBp: z.number().int().min(0).max(5000).default(0),
          })
          .strict(),
      )
      .min(1)
      .max(50),
  })
  .strict();

export const joinCooperativeSchema = z
  .object({
    notes: z.string().trim().max(400).optional(),
  })
  .strict();

export const coopSavingSchema = z
  .object({
    kind: z.enum(['savings', 'ajo_collection']),
    amountKobo: kobo,
    contributionDate: date,
    reference: z.string().trim().max(120).optional(),
    notes: z.string().trim().max(400).optional(),
  })
  .strict();

interface Actor {
  tenantId: string;
  userId: string;
}

@Injectable()
export class RefinementsService {
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(PostingEngine) private readonly posting: PostingEngine,
    @Inject(QuickSaleService) private readonly quickSale: QuickSaleService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  // ------------------------------------------------------------------ Feature flags (Admin Console)

  features(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const r = (
        await tx.query(
          `SELECT till_count_enabled, cooperative_enabled FROM tenant_settings LIMIT 1`,
        )
      ).rows[0];
      return {
        tillCountEnabled: r?.till_count_enabled ?? true,
        cooperativeEnabled: r?.cooperative_enabled ?? false,
      };
    });
  }

  // ------------------------------------------------------------------ External Invoice-Linked Commissions

  listExternalCommissions(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const rows = (
        await tx.query(
          `SELECT ec.*, ec.payment_date::text AS d, si.number AS invoice_number
             FROM external_commissions ec
             JOIN sales_invoices si ON si.id = ec.invoice_id AND si.tenant_id = ec.tenant_id
            ORDER BY ec.payment_date DESC, ec.created_at DESC
            LIMIT 100`,
        )
      ).rows;
      return {
        commissions: rows.map((r) => ({
          id: r.id as string,
          number: r.number as string,
          payeeName: r.payee_name as string,
          payeePhone: (r.payee_phone as string | null) ?? null,
          invoiceId: r.invoice_id as string,
          invoiceNumber: (r.invoice_number as string | null) ?? 'Draft',
          amountKobo: String(r.amount_kobo),
          date: r.d as string,
          method: r.method as string,
          notes: (r.notes as string | null) ?? null,
          entryId: (r.entry_id as string | null) ?? null,
        })),
      };
    });
  }

  createExternalCommission(a: Actor, input: z.infer<typeof createExternalCommissionSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const inv = (
        await tx.query(`SELECT id, number FROM sales_invoices WHERE id = $1`, [input.invoiceId])
      ).rows[0];
      if (!inv) {
        throw fail('INVOICE_NOT_FOUND', 404, 'Attach this external commission to a valid invoice');
      }

      const expAcc = !(await onFramework(tx))
        ? await accountNumbered(tx, '6401')
        : (
            await tx.query(
              `SELECT code FROM accounts
            WHERE is_active AND type = 'expense'
              AND NOT COALESCE((flags->>'header')::boolean, false)
            ORDER BY CASE WHEN code IN ('6401', '6400', '6200', '6703') THEN 0 ELSE 1 END, code ASC
            LIMIT 1`,
            )
          ).rows[0];
      if (!expAcc) throw fail('ACCOUNT_MISSING', 422, 'No active expense account found');

      const creditCode =
        input.method === 'cash'
          ? ((
              await tx.query(
                `SELECT a.code FROM account_mappings m
                   JOIN accounts a ON a.id = m.account_id AND a.tenant_id = m.tenant_id
                  WHERE m.key = 'CASH'`,
              )
            ).rows[0]?.code ?? '1101')
          : ((await bankCodeFor(tx, input.method, input.bankAccountId)) ??
            (
              await tx.query(
                `SELECT a.code FROM account_mappings m
                   JOIN accounts a ON a.id = m.account_id AND a.tenant_id = m.tenant_id
                  WHERE m.key = 'BANK_DEFAULT'`,
              )
            ).rows[0]?.code ??
            '1102');

      const id = randomUUID();
      const number = await nextNumber(tx, a.tenantId, 'external_commission', 'ECOM-');
      const amt = BigInt(input.amountKobo);

      const entry = await this.posting.post(tx, a.tenantId, {
        entryDate: input.paymentDate,
        sourceType: 'external_commission',
        sourceId: id,
        currency: 'NGN',
        memo: `External commission ${number} to ${input.payeeName} (Invoice ${inv.number ?? inv.id})`,
        postedBy: a.userId,
        journalType: 'J08',
        lines: [
          { accountCode: expAcc.code as string, debit: amt },
          { accountCode: creditCode as string, credit: amt },
        ],
      });

      await tx.query(
        `INSERT INTO external_commissions
           (id, tenant_id, number, payee_name, payee_phone, invoice_id, amount_kobo, payment_date, method, bank_account_id, notes, entry_id, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [
          id,
          a.tenantId,
          number,
          input.payeeName,
          input.payeePhone ?? null,
          input.invoiceId,
          input.amountKobo,
          input.paymentDate,
          input.method,
          input.bankAccountId ?? null,
          input.notes ?? null,
          entry.id,
          a.userId,
        ],
      );

      await this.audit.record(tx, {
        module: 'accounting',
        action: 'external_commission_recorded',
        category: 'financial',
        entityType: 'external_commission',
        entityId: id,
        summary: `External commission ${number} (${input.payeeName}) attached to invoice ${inv.number ?? inv.id}`,
      });

      return { id, number, entryId: entry.id };
    });
  }

  // ------------------------------------------------------------------ Marketplace Integrations (Jumia, Jiji, etc.)

  listMarketplaceIntegrations(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const rows = (
        await tx.query(`SELECT * FROM marketplace_integrations ORDER BY created_at DESC`)
      ).rows;
      return {
        integrations: rows.map((r) => ({
          id: r.id as string,
          provider: r.provider as string,
          storeName: r.store_name as string,
          apiKeyHint: (r.api_key_hint as string | null) ?? null,
          webhookSecret: r.webhook_secret as string,
          syncInventory: Boolean(r.sync_inventory),
          autoInvoice: Boolean(r.auto_invoice),
          autoReceipt: Boolean(r.auto_receipt),
          isActive: Boolean(r.is_active),
          lastSyncedAt: r.last_synced_at ? new Date(r.last_synced_at).toISOString() : null,
        })),
      };
    });
  }

  createMarketplaceIntegration(
    a: Actor,
    input: z.infer<typeof createMarketplaceIntegrationSchema>,
  ) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const id = randomUUID();
      const secret = `whsec_${randomBytes(16).toString('hex')}`;
      const hint = input.apiKey ? `${input.apiKey.slice(0, 4)}…${input.apiKey.slice(-4)}` : null;
      await tx.query(
        `INSERT INTO marketplace_integrations
           (id, tenant_id, provider, store_name, api_key_hint, webhook_secret, sync_inventory, auto_invoice, auto_receipt, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [
          id,
          a.tenantId,
          input.provider,
          input.storeName,
          hint,
          secret,
          input.syncInventory,
          input.autoInvoice,
          input.autoReceipt,
          a.userId,
        ],
      );
      return { id, webhookSecret: secret };
    });
  }

  updateMarketplaceIntegration(
    a: Actor,
    id: string,
    input: z.infer<typeof updateMarketplaceIntegrationSchema>,
  ) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const sets: string[] = [];
      const args: unknown[] = [id];
      const push = (col: string, val: unknown) => {
        args.push(val);
        sets.push(`${col} = $${args.length}`);
      };
      if (input.isActive !== undefined) push('is_active', input.isActive);
      if (input.syncInventory !== undefined) push('sync_inventory', input.syncInventory);
      if (input.autoInvoice !== undefined) push('auto_invoice', input.autoInvoice);
      if (input.autoReceipt !== undefined) push('auto_receipt', input.autoReceipt);
      if (sets.length > 0) {
        await tx.query(
          `UPDATE marketplace_integrations SET ${sets.join(', ')}, updated_at = now() WHERE id = $1`,
          args,
        );
      }
      return { id, updated: true };
    });
  }

  async syncMarketplaceOrder(
    a: Actor,
    integrationId: string,
    input: z.infer<typeof syncMarketplaceOrderSchema>,
  ) {
    const integ = await this.db.forTenant(a.tenantId, async (tx) => {
      const r = (
        await tx.query(`SELECT * FROM marketplace_integrations WHERE id = $1`, [integrationId])
      ).rows[0];
      if (!r || !r.is_active) {
        throw fail('INTEGRATION_INACTIVE', 404, 'Active marketplace integration not found');
      }
      return r;
    });

    // Automatically creates the Invoice, deducts Inventory, and records the Receipt
    const res = await this.quickSale.create(
      a,
      {
        method: input.method,
        bankAccountId: input.bankAccountId,
        reference: `${String(integ.provider).toUpperCase()}-${input.orderRef}`,
        lines: input.lines.map((l) => ({
          description: l.description,
          itemId: l.itemId,
          quantity: l.quantity,
          unitPrice: l.unitPrice,
          discountBp: 0,
          taxRateBp: l.taxRateBp,
        })),
      },
      `mkt-${integrationId}-${input.orderRef}`,
    );

    await this.db.forTenant(a.tenantId, async (tx) => {
      await tx.query(`UPDATE marketplace_integrations SET last_synced_at = now() WHERE id = $1`, [
        integrationId,
      ]);
    });

    return {
      integrationId,
      provider: integ.provider as string,
      invoiceId: res.invoice.id,
      invoiceNumber: res.invoice.number,
      receiptId: res.receipt.id,
      receiptNumber: res.receipt.number,
    };
  }

  // ------------------------------------------------------------------ Barakah Cooperative (Member view + Savings/Ajo)

  cooperativeOverview(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const f = (await tx.query(`SELECT cooperative_enabled FROM tenant_settings LIMIT 1`)).rows[0];
      const enabled = Boolean(f?.cooperative_enabled);
      const membership = (await tx.query(`SELECT * FROM barakah_coop_memberships LIMIT 1`)).rows[0];
      const savings = (
        await tx.query(
          `SELECT *, contribution_date::text AS d FROM barakah_coop_savings ORDER BY contribution_date DESC, created_at DESC LIMIT 100`,
        )
      ).rows;
      const [ajoGroupsQ, ajoPaysQ, withdrawalsQ, distsQ, ordersQ, myPledgesQ] = await Promise.all([
        tx.query(
          `SELECT g.id, g.name, g.amount_kobo::text, g.every, g.starts_on::text AS starts_on, g.status, m.turn
             FROM barakah_coop_ajo_groups g
             JOIN barakah_coop_ajo_members m ON m.group_id = g.id
            ORDER BY g.created_at DESC`,
        ),
        tx.query(
          `SELECT group_id, round, kind, amount_kobo::text, payment_date::text AS payment_date, reference
             FROM barakah_coop_ajo_payments
            ORDER BY payment_date DESC, created_at DESC`,
        ),
        tx.query(
          `SELECT id, amount_kobo::text, reason, bank_details, status, decision_note, created_at
             FROM barakah_coop_withdrawals
            ORDER BY created_at DESC LIMIT 50`,
        ),
        tx.query(
          `SELECT d.id, d.title, d.period_label, d.basis, d.distributed_at, l.amount_kobo::text
             FROM barakah_coop_distributions d
             JOIN barakah_coop_distribution_lines l ON l.distribution_id = d.id
            WHERE d.status = 'distributed'
            ORDER BY d.distributed_at DESC LIMIT 50`,
        ),
        tx.query(
          `SELECT id, title, supplier_name, item_description, unit_price_kobo::text, target_quantity,
                  closes_on::text AS closes_on, status
             FROM barakah_coop_group_orders
            WHERE status IN ('open', 'ordered', 'delivered')
            ORDER BY created_at DESC LIMIT 50`,
        ),
        tx.query(
          `SELECT order_id, quantity, total_kobo::text, notes
             FROM barakah_coop_group_order_pledges`,
        ),
      ]);
      const totalSavings = savings
        .filter((s) => s.kind === 'savings')
        .reduce((acc, s) => acc + BigInt(s.amount_kobo), 0n);
      const confirmedSavings = savings
        .filter((s) => s.kind === 'savings' && s.status === 'confirmed')
        .reduce((acc, s) => acc + BigInt(s.amount_kobo), 0n);
      const reservedWithdrawals = withdrawalsQ.rows
        .filter((w) => w.status === 'pending' || w.status === 'approved' || w.status === 'paid')
        .reduce((acc, w) => acc + BigInt(w.amount_kobo as string), 0n);
      const availableToWithdraw =
        confirmedSavings > reservedWithdrawals ? confirmedSavings - reservedWithdrawals : 0n;
      const totalAjo = savings
        .filter((s) => s.kind === 'ajo_collection')
        .reduce((acc, s) => acc + BigInt(s.amount_kobo), 0n);

      return {
        enabled,
        membership: membership
          ? {
              id: membership.id as string,
              memberNo: (membership.member_no as string | null) ?? null,
              status: membership.status as 'pending' | 'active' | 'suspended',
              joinedAt: new Date(membership.joined_at).toISOString(),
              notes: (membership.notes as string | null) ?? null,
            }
          : null,
        totals: {
          savingsKobo: totalSavings.toString(),
          confirmedSavingsKobo: confirmedSavings.toString(),
          availableToWithdrawKobo: availableToWithdraw.toString(),
          ajoKobo: totalAjo.toString(),
          combinedKobo: (totalSavings + totalAjo).toString(),
        },
        withdrawals: withdrawalsQ.rows.map((w) => ({
          id: w.id as string,
          amountKobo: String(w.amount_kobo),
          reason: w.reason as string,
          status: w.status as string,
          decisionNote: (w.decision_note as string | null) ?? null,
          createdAt: new Date(w.created_at).toISOString(),
        })),
        distributions: distsQ.rows.map((d) => ({
          id: d.id as string,
          title: d.title as string,
          periodLabel: d.period_label as string,
          basis: d.basis as string,
          amountKobo: String(d.amount_kobo),
          distributedAt: d.distributed_at ? new Date(d.distributed_at).toISOString() : null,
        })),
        groupOrders: ordersQ.rows.map((o) => {
          const mine = myPledgesQ.rows.find((p) => p.order_id === o.id);
          return {
            id: o.id as string,
            title: o.title as string,
            supplierName: o.supplier_name as string,
            itemDescription: o.item_description as string,
            unitPriceKobo: String(o.unit_price_kobo),
            targetQuantity: Number(o.target_quantity),
            closesOn: o.closes_on as string,
            status: o.status as string,
            myQuantity: mine ? Number(mine.quantity) : 0,
            myTotalKobo: mine ? String(mine.total_kobo) : '0',
          };
        }),
        ajoGroups: ajoGroupsQ.rows.map((g) => {
          const pays = ajoPaysQ.rows.filter((p) => p.group_id === g.id);
          const myContributed = pays
            .filter((p) => p.kind === 'contribution')
            .reduce((acc, p) => acc + BigInt(p.amount_kobo as string), 0n);
          const myPayout = pays
            .filter((p) => p.kind === 'payout')
            .reduce((acc, p) => acc + BigInt(p.amount_kobo as string), 0n);
          return {
            id: g.id as string,
            name: g.name as string,
            amountKobo: String(g.amount_kobo),
            every: g.every as string,
            startsOn: g.starts_on as string,
            status: g.status as string,
            myTurn: Number(g.turn),
            myContributedKobo: myContributed.toString(),
            myPayoutKobo: myPayout.toString(),
          };
        }),
        entries: savings.map((s) => ({
          id: s.id as string,
          kind: s.kind as 'savings' | 'ajo_collection',
          amountKobo: String(s.amount_kobo),
          date: s.d as string,
          reference: (s.reference as string | null) ?? null,
          notes: (s.notes as string | null) ?? null,
          status: s.status as string,
        })),
      };
    });
  }

  joinCooperative(a: Actor, input: z.infer<typeof joinCooperativeSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const f = (await tx.query(`SELECT cooperative_enabled FROM tenant_settings LIMIT 1`)).rows[0];
      if (!f?.cooperative_enabled) {
        throw fail(
          'COOPERATIVE_DISABLED',
          403,
          'Cooperative access is managed by Barakah Suite Admin. Contact support to enable it.',
        );
      }
      const existing = (await tx.query(`SELECT id, status FROM barakah_coop_memberships LIMIT 1`))
        .rows[0];
      if (existing) return { id: existing.id as string, status: existing.status as string };

      const id = randomUUID();
      await tx.query(
        `INSERT INTO barakah_coop_memberships (id, tenant_id, status, notes)
         VALUES ($1, $2, 'pending', $3)`,
        [id, a.tenantId, input.notes ?? null],
      );
      return { id, status: 'pending' as const };
    });
  }

  recordCoopSaving(a: Actor, input: z.infer<typeof coopSavingSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const mem = (await tx.query(`SELECT id, status FROM barakah_coop_memberships LIMIT 1`))
        .rows[0];
      if (!mem) {
        throw fail('NOT_A_MEMBER', 422, 'Join the Barakah Suite Cooperative first');
      }
      const id = randomUUID();
      await tx.query(
        `INSERT INTO barakah_coop_savings
           (id, tenant_id, kind, amount_kobo, contribution_date, reference, notes, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [
          id,
          a.tenantId,
          input.kind,
          input.amountKobo,
          input.contributionDate,
          input.reference ?? null,
          input.notes ?? null,
          a.userId,
        ],
      );
      return { id, kind: input.kind, amountKobo: input.amountKobo };
    });
  }

  requestCoopWithdrawal(
    a: Actor,
    input: { amountKobo: string; reason: string; bankDetails?: string },
  ) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const mem = (await tx.query(`SELECT status FROM barakah_coop_memberships LIMIT 1`)).rows[0];
      if (!mem || mem.status !== 'active')
        throw fail(
          'NOT_ACTIVE_MEMBER',
          409,
          'Only active cooperative members can request a withdrawal',
        );

      const [confQ, resQ] = await Promise.all([
        tx.query<{ v: string }>(
          `SELECT COALESCE(SUM(amount_kobo), 0)::text AS v FROM barakah_coop_savings WHERE kind = 'savings' AND status = 'confirmed'`,
        ),
        tx.query<{ v: string }>(
          `SELECT COALESCE(SUM(amount_kobo), 0)::text AS v FROM barakah_coop_withdrawals WHERE status IN ('pending', 'approved', 'paid')`,
        ),
      ]);
      const available = BigInt(confQ.rows[0]!.v) - BigInt(resQ.rows[0]!.v);
      const reqAmt = BigInt(input.amountKobo);
      if (reqAmt > available)
        throw fail(
          'EXCEEDS_CONFIRMED_SAVINGS',
          422,
          'Withdrawal request exceeds your confirmed available savings balance',
        );

      const id = randomUUID();
      await tx.query(
        `INSERT INTO barakah_coop_withdrawals (id, tenant_id, amount_kobo, reason, bank_details, requested_by)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [
          id,
          a.tenantId,
          reqAmt.toString(),
          input.reason.trim(),
          input.bankDetails?.trim() || null,
          a.userId,
        ],
      );
      return { id, status: 'pending' as const, amountKobo: reqAmt.toString() };
    });
  }

  pledgeGroupOrder(a: Actor, orderId: string, input: { quantity: number; notes?: string }) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const order = (
        await tx.query(
          `SELECT id, unit_price_kobo::text, status FROM barakah_coop_group_orders WHERE id = $1`,
          [orderId],
        )
      ).rows[0];
      if (!order) throw fail('NOT_FOUND', 404, 'Group-buying pool not found');
      if (order.status !== 'open')
        throw fail('ORDER_CLOSED', 409, 'This group-buying pool is no longer open for pledges');

      const total = BigInt(order.unit_price_kobo as string) * BigInt(input.quantity);
      await tx.query(
        `INSERT INTO barakah_coop_group_order_pledges (order_id, tenant_id, quantity, total_kobo, notes, created_by)
         VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (order_id, tenant_id) DO UPDATE SET
           quantity = EXCLUDED.quantity,
           total_kobo = EXCLUDED.total_kobo,
           notes = EXCLUDED.notes`,
        [
          orderId,
          a.tenantId,
          input.quantity,
          total.toString(),
          input.notes?.trim() || null,
          a.userId,
        ],
      );
      return { orderId, quantity: input.quantity, totalKobo: total.toString() };
    });
  }
}
