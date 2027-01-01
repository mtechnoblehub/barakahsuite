import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { AuditService } from '../audit/audit.service.js';
import { SalesService } from '../accounting/sales.service.js';
import { ensureMapped, lagosDate } from '../accounting/shared.js';
import { PostingExceptionsService } from '../accounting/posting-exceptions.service.js';
import { Clock } from '../common/clock.js';
import { PostingEngine } from '../core/ledger/posting.engine.js';
import { DomainError } from '../common/domain-error.js';
import { DbService, type Tx } from '../db/db.service.js';
import { Logger } from '../logger/logger.js';
import { redact } from '../audit/redact.js';
import {
  type ProviderPayment,
  VirtualAccountProvider,
  VirtualAccountProviderError,
} from './provider.js';

const fail = (code: string, status: number, message: string, path?: string) =>
  new DomainError(code, status, message, path ? [{ path, message, code }] : undefined);

/** Give up retrying after this many failed attempts; staff or the business can try again from the app. */
export const MAX_ATTEMPTS = 8;
/** While one process is asking the provider for an account, others leave that account alone for this long. */
const LEASE_MS = 2 * 60_000;
/** Retry after 1, 2, 4 ... minutes, at most an hour. */
export const backoffMs = (attempts: number) =>
  Math.min(60, 2 ** Math.max(0, attempts - 1)) * 60_000;

export const referenceFor = (tenantId: string) => `BVA-${tenantId}`;

export interface VirtualAccountBank {
  key: string;
  name: string;
}

/**
 * Virtual accounts: chosen at sign-up, opened with the provider straight after, retried in the background if the
 * provider could not be reached, and the money paid into them recorded as the provider reports it.
 */
@Injectable()
export class VirtualAccountsService {
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(VirtualAccountProvider) readonly provider: VirtualAccountProvider | null,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(Clock) private readonly clock: Clock,
    @Inject(Logger) private readonly log: Logger,
    @Inject(PostingEngine) private readonly posting: PostingEngine,
    @Inject(SalesService) private readonly sales: SalesService,
    @Inject(PostingExceptionsService) private readonly exceptions: PostingExceptionsService,
  ) {
    this.exceptions.handle('virtual_account_payment', (a, id) =>
      this.db.forTenant(a.tenantId, (tx) => this.postOne(tx, a.tenantId, id)),
    );
  }

  /** The partner banks offered at sign-up: switched on by staff, and with a provider connection on this server. */
  async banks(tx?: Tx): Promise<VirtualAccountBank[]> {
    const provider = this.provider;
    if (!provider) return [];
    const q = (t: Tx) =>
      t.query<{ key: string; name: string }>(
        `SELECT key, name FROM virtual_account_banks WHERE enabled ORDER BY sort_order, name`,
      );
    const rows = (tx ? await q(tx) : await this.db.withoutTenant(q)).rows;
    return rows.filter((b) => provider.connectionFor(b.key) !== null);
  }

  /**
   * Called inside the sign-up transaction: checks the bank and records the account as pending. Nothing is asked of
   * the provider here, so a slow or failing provider never stops anyone from signing up; call provision() after
   * the transaction commits.
   */
  async reserveAtSignup(
    tx: Tx,
    i: { tenantId: string; userId: string; bankKey: string | undefined; businessName: string },
  ): Promise<boolean> {
    const offered = await this.banks(tx);
    if (!offered.length) return false; // no partner bank is live yet: sign-up goes ahead without one
    if (!i.bankKey)
      throw fail(
        'VIRTUAL_ACCOUNT_BANK_REQUIRED',
        422,
        'Choose the bank for your business account',
        'virtualAccountBank',
      );
    if (!offered.some((b) => b.key === i.bankKey))
      throw fail(
        'VIRTUAL_ACCOUNT_BANK_UNAVAILABLE',
        422,
        'That bank is not available. Choose another',
        'virtualAccountBank',
      );
    await this.insertPending(tx, i.tenantId, i.userId, i.bankKey, i.businessName);
    return true;
  }

  private async insertPending(
    tx: Tx,
    tenantId: string,
    userId: string,
    bankKey: string,
    businessName: string,
  ) {
    await tx.query(
      `INSERT INTO virtual_accounts (id, tenant_id, bank_key, provider, account_name, reference, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [
        randomUUID(),
        tenantId,
        bankKey,
        this.provider!.name,
        businessName.trim().slice(0, 160),
        referenceFor(tenantId),
        userId,
      ],
    );
  }

  /**
   * Asks the provider for the account number. Safe to call more than once and from several processes: a lease on
   * the row means only one of them asks at a time. Never throws; the outcome is recorded on the row.
   */
  async provision(tenantId: string): Promise<'active' | 'pending' | 'failed' | 'skipped'> {
    const provider = this.provider;
    if (!provider) return 'skipped';
    const now = this.clock.now();
    const claimed = await this.db.forTenantJob(
      tenantId,
      async (tx) =>
        (
          await tx.query(
            `UPDATE virtual_accounts SET next_attempt_at = $2, attempts = attempts + 1, updated_at = now()
            WHERE tenant_id = $1 AND status IN ('pending', 'failed') AND next_attempt_at <= $3
            RETURNING id, bank_key, account_name, reference, attempts`,
            [tenantId, new Date(now.getTime() + LEASE_MS).toISOString(), now.toISOString()],
          )
        ).rows[0],
    );
    if (!claimed) return 'skipped';
    try {
      // outside any transaction: the provider call must not hold database locks
      const acct = await provider.createAccount(claimed.bank_key, {
        name: claimed.account_name,
        reference: claimed.reference,
      });
      await this.db.forTenantJob(tenantId, async (tx) => {
        await tx.query(
          `UPDATE virtual_accounts
              SET status = $2, account_number = $3, provider_account_id = $4, provisioned_at = now(),
                  last_error = NULL, updated_at = now()
            WHERE id = $1`,
          [
            claimed.id,
            acct.status === 'active'
              ? 'active'
              : acct.status === 'suspended'
                ? 'suspended'
                : 'closed',
            acct.accountNumber,
            acct.providerAccountId,
          ],
        );
        await tx.query(
          `INSERT INTO virtual_account_directory (account_number, tenant_id, bank_key) VALUES ($1,$2,$3)
           ON CONFLICT (account_number) DO NOTHING`,
          [acct.accountNumber, tenantId, claimed.bank_key],
        );
        await this.audit.record(tx, {
          tenantId,
          actorType: 'system',
          actorId: null,
          actorRole: null,
          module: 'banking',
          action: 'create',
          entityType: 'virtual_account',
          entityId: claimed.id,
          summary: `Virtual account ${acct.accountNumber} opened`,
        });
      });
      return 'active';
    } catch (e) {
      const retryable = !(e instanceof VirtualAccountProviderError) || e.retryable;
      const giveUp = !retryable || claimed.attempts >= MAX_ATTEMPTS;
      const message = (e instanceof Error ? e.message : String(e)).slice(0, 300);
      this.log.warn({ err: e, tenantId, attempts: claimed.attempts }, 'virtual account not opened');
      await this.db.forTenantJob(tenantId, (tx) =>
        tx.query(
          `UPDATE virtual_accounts SET status = $2, last_error = $3, next_attempt_at = $4, updated_at = now()
            WHERE id = $1`,
          [
            claimed.id,
            giveUp ? 'failed' : 'pending',
            message,
            new Date(this.clock.now().getTime() + backoffMs(claimed.attempts)).toISOString(),
          ],
        ),
      );
      return giveUp ? 'failed' : 'pending';
    }
  }

  /** The business's virtual account, its recent payments and what has come in. */
  async get(tenantId: string) {
    const banks = await this.banks();
    return this.db.forTenant(tenantId, async (tx) => {
      const a = (
        await tx.query(
          `SELECT v.id, v.bank_key, b.name AS bank_name, v.status, v.account_name, v.account_number,
                  v.last_error, v.provisioned_at, v.created_at
             FROM virtual_accounts v JOIN virtual_account_banks b ON b.key = v.bank_key`,
        )
      ).rows[0];
      if (!a) return { account: null, banks, payments: [], totals: null };
      const payments = (
        await tx.query(
          `SELECT p.id, p.payer_name, p.reference, p.amount, p.currency, p.status, p.received_at, p.entry_id, p.receipt_id,
                  r.number AS receipt_number, c.name AS customer
             FROM virtual_account_payments p
             LEFT JOIN receipts r ON r.id = p.receipt_id AND r.tenant_id = p.tenant_id
             LEFT JOIN contacts c ON c.id = r.contact_id AND c.tenant_id = r.tenant_id
            ORDER BY p.received_at DESC LIMIT 100`,
        )
      ).rows;
      const totals = (
        await tx.query(
          `SELECT COALESCE(sum(amount) FILTER (WHERE status = 'received'), 0)::text AS received,
                  COALESCE(sum(amount) FILTER (WHERE status = 'review'), 0)::text AS in_review,
                  count(*) FILTER (WHERE status <> 'reversed')::int AS count
             FROM virtual_account_payments`,
        )
      ).rows[0];
      return {
        account: {
          id: a.id,
          bankKey: a.bank_key,
          bankName: a.bank_name,
          status: a.status as string,
          accountName: a.account_name,
          accountNumber: a.account_number as string | null,
          // the provider's own wording can name internals; the business sees a plain message
          problem:
            a.status === 'failed' ? 'We could not open the account with the bank yet.' : null,
          openedAt: a.provisioned_at,
          requestedAt: a.created_at,
        },
        banks,
        payments: payments.map((p) => ({
          id: p.id,
          payerName: p.payer_name,
          reference: p.reference,
          amount: String(p.amount),
          currency: p.currency,
          status: p.status,
          receivedAt: p.received_at,
          canAssign: p.status === 'received' && Boolean(p.entry_id) && !p.receipt_id,
          receipt: p.receipt_id
            ? {
                id: p.receipt_id as string,
                number: p.receipt_number as string,
                customer: p.customer as string,
              }
            : null,
        })),
        totals: { received: totals.received, inReview: totals.in_review, count: totals.count },
      };
    });
  }

  /**
   * For a business without an account (one that signed up before this, or with Google), or whose account could
   * not be opened: choose a bank and try now.
   */
  async open(a: { tenantId: string; userId: string }, bankKey: string) {
    const offered = await this.banks();
    if (!offered.some((b) => b.key === bankKey))
      throw fail(
        'VIRTUAL_ACCOUNT_BANK_UNAVAILABLE',
        422,
        'That bank is not available. Choose another',
        'bankKey',
      );
    await this.db.forTenant(a.tenantId, async (tx) => {
      const cur = (await tx.query(`SELECT id, status FROM virtual_accounts FOR UPDATE`)).rows[0];
      const name = (await tx.query(`SELECT name FROM tenants WHERE id = $1`, [a.tenantId])).rows[0]
        ?.name as string;
      if (!cur) {
        await this.insertPending(tx, a.tenantId, a.userId, bankKey, name);
      } else if (cur.status === 'failed' || cur.status === 'pending') {
        // a new choice starts the attempts afresh
        await tx.query(
          `UPDATE virtual_accounts SET bank_key = $2, status = 'pending', attempts = 0, last_error = NULL,
                  next_attempt_at = $3, updated_at = now() WHERE id = $1`,
          [cur.id, bankKey, this.clock.now().toISOString()],
        );
      } else {
        throw fail('VIRTUAL_ACCOUNT_EXISTS', 409, 'Your business already has a virtual account');
      }
      await this.audit.record(tx, {
        module: 'banking',
        action: 'create',
        entityType: 'virtual_account',
        summary: `Asked for a virtual account with ${offered.find((b) => b.key === bankKey)!.name}`,
      });
    });
    await this.provision(a.tenantId);
    return this.get(a.tenantId);
  }

  /** Staff asking for another try at an account that could not be opened. */
  async retry(tenantId: string): Promise<'active' | 'pending' | 'failed' | 'skipped'> {
    const nowIso = this.clock.now().toISOString();
    const reset = await this.db.forTenantJob(tenantId, (tx) =>
      tx.query(
        `UPDATE virtual_accounts SET status = 'pending', attempts = 0, next_attempt_at = $2, updated_at = now()
          WHERE tenant_id = $1 AND status IN ('pending', 'failed')`,
        [tenantId, nowIso],
      ),
    );
    if (!reset.rowCount)
      throw fail(
        'NOTHING_TO_RETRY',
        409,
        'This business has no virtual account waiting to be opened',
      );
    return this.provision(tenantId);
  }

  // ------------------------------------------------------------------ payments

  /**
   * Records the provider's payments. Each is matched to a business by its account number; one already recorded only
   * has its status brought up to date. Returns how many were new.
   */
  async recordPayments(payments: ProviderPayment[]): Promise<number> {
    const provider = this.provider;
    if (!provider || !payments.length) return 0;
    const numbers = [...new Set(payments.map((p) => p.accountNumber))];
    const owners = new Map<string, string>(
      (
        await this.db.withoutTenant((tx) =>
          tx.query<{ account_number: string; tenant_id: string }>(
            `SELECT account_number, tenant_id FROM virtual_account_directory WHERE account_number = ANY($1)`,
            [numbers],
          ),
        )
      ).rows.map((r) => [r.account_number, r.tenant_id]),
    );
    let added = 0;
    const byTenant = new Map<string, ProviderPayment[]>();
    for (const p of payments) {
      const t = owners.get(p.accountNumber);
      if (!t) continue; // an account on the same merchant that is not one of ours
      byTenant.set(t, [...(byTenant.get(t) ?? []), p]);
    }
    for (const [tenantId, list] of byTenant) {
      try {
        added += await this.db.forTenantJob(tenantId, async (tx) => {
          let n = 0;
          for (const p of list) {
            const acct = (
              await tx.query(`SELECT id FROM virtual_accounts WHERE account_number = $1`, [
                p.accountNumber,
              ])
            ).rows[0];
            if (!acct) continue;
            const r = await tx.query(
              `INSERT INTO virtual_account_payments
                 (id, tenant_id, virtual_account_id, provider, provider_payment_id, payer_name, reference, amount, status, received_at)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
               ON CONFLICT (provider, provider_payment_id) DO UPDATE
                 SET status = EXCLUDED.status, updated_at = now()
                 WHERE virtual_account_payments.status IS DISTINCT FROM EXCLUDED.status
               RETURNING (xmax = 0) AS inserted`,
              [
                randomUUID(),
                tenantId,
                acct.id,
                provider.name,
                p.providerPaymentId,
                p.payerName,
                p.reference,
                p.amountKobo.toString(),
                p.status,
                p.receivedAt.toISOString(),
              ],
            );
            if (r.rows[0]?.inserted) n++;
          }
          return n;
        });
      } catch (e) {
        this.log.error({ err: e, tenantId }, 'could not record virtual account payments');
      }
      await this.postToBooks(tenantId);
    }
    return added;
  }

  /**
   * Puts recorded payments in the books, as money whose sender is not yet known, and takes out what the bank reversed.
   * Each on its own: a payment that cannot be posted (its period is closed, say) is kept and tried again next time.
   */
  private async postToBooks(tenantId: string) {
    const waiting = await this.db
      .forTenantJob(tenantId, async (tx) =>
        tx.query<{ id: string }>(
          `SELECT id FROM virtual_account_payments
            WHERE (status = 'received' AND posts_to_books AND entry_id IS NULL)
               OR (status = 'reversed' AND entry_id IS NOT NULL AND reversal_entry_id IS NULL)
            ORDER BY received_at, id LIMIT 500`,
        ),
      )
      .catch((e) => {
        this.log.error({ err: e, tenantId }, 'could not list virtual account payments to post');
        return { rows: [] as Array<{ id: string }> };
      });
    for (const { id } of waiting.rows) {
      try {
        await this.db.forTenantJob(tenantId, async (tx) => {
          await this.postOne(tx, tenantId, id);
          await this.exceptions.clear(tx, 'virtual_account_payment', id);
        });
      } catch (e) {
        this.log.warn(
          { err: e, tenantId, paymentId: id },
          'virtual account payment not posted yet',
        );
        if (e instanceof DomainError)
          await this.db.forTenantJob(tenantId, async (tx) => {
            const p = (
              await tx.query(
                `SELECT amount, payer_name FROM virtual_account_payments WHERE id=$1`,
                [id],
              )
            ).rows[0];
            await this.exceptions.report(tx, tenantId, {
              source: 'virtual_account_payment',
              sourceId: id,
              title: `Payment${p.payer_name ? ` from ${p.payer_name}` : ''} into the virtual account`,
              reason: e.message,
              amount: BigInt(p.amount),
            });
          });
      }
    }
  }

  private async postOne(tx: Tx, tenantId: string, id: string) {
    const p = (
      await tx.query(`SELECT * FROM virtual_account_payments WHERE id=$1 FOR UPDATE`, [id])
    ).rows[0];
    if (p.status === 'received' && !p.entry_id) {
      await ensureMapped(tx, tenantId, ['VIRTUAL_ACCOUNT', 'UNIDENTIFIED_RECEIPTS']);
      const amount = BigInt(p.amount);
      const entry = await this.posting.post(tx, tenantId, {
        entryDate: lagosDate(new Date(p.received_at)),
        sourceType: 'virtual_account_payment',
        sourceId: id,
        currency: p.currency,
        memo: `Paid into the virtual account${p.payer_name ? ` by ${p.payer_name}` : ''}`,
        journalType: 'J09',
        lines: [
          { accountKey: 'VIRTUAL_ACCOUNT', debit: amount },
          { accountKey: 'UNIDENTIFIED_RECEIPTS', credit: amount },
        ],
      });
      await tx.query(`UPDATE virtual_account_payments SET entry_id=$2 WHERE id=$1`, [id, entry.id]);
    } else if (p.status === 'reversed' && p.entry_id && !p.reversal_entry_id) {
      const reason = 'The bank reversed the payment';
      if (p.receipt_id)
        await this.sales.reverseReceiptIn(tx, { tenantId, userId: null }, p.receipt_id, reason);
      const rev = await this.posting.reverse(tx, tenantId, p.entry_id, {
        entryDate: lagosDate(this.clock.now()),
        memo: reason,
      });
      await tx.query(`UPDATE virtual_account_payments SET reversal_entry_id=$2 WHERE id=$1`, [
        id,
        rev.id,
      ]);
    }
  }

  /** Names the customer a payment came from: it becomes their receipt and pays their invoices. */
  async assign(
    a: { tenantId: string; userId: string },
    id: string,
    i: { contactId: string; allocations?: Array<{ invoiceId: string; amount: string }> },
  ) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const p = (
        await tx.query(`SELECT * FROM virtual_account_payments WHERE id=$1 FOR UPDATE`, [id])
      ).rows[0];
      if (!p) throw fail('PAYMENT_NOT_FOUND', 404, 'Payment not found');
      if (p.receipt_id)
        throw fail('ALREADY_ASSIGNED', 409, 'This payment already belongs to a customer');
      if (p.status !== 'received' || !p.entry_id)
        throw fail('PAYMENT_NOT_POSTED', 409, 'This payment is not in the books yet');
      // the day the money came in, unless those books have since been closed
      const paid = lagosDate(new Date(p.received_at));
      const open = (
        await tx.query(
          `SELECT 1 FROM fiscal_periods WHERE status='open' AND $1::date BETWEEN start_date AND end_date`,
          [paid],
        )
      ).rowCount;
      const receipt = await this.sales.receiptWithin(
        tx,
        a,
        {
          contactId: i.contactId,
          receivedDate: open ? paid : lagosDate(this.clock.now()),
          method: 'bank_transfer',
          amount: String(p.amount),
          reference: p.reference?.slice(0, 120) || undefined,
          notes: `Paid into the virtual account${p.payer_name ? ` by ${p.payer_name}` : ''}`,
          allocations: i.allocations,
        },
        undefined,
        { channel: 'virtual_account' },
      );
      await tx.query(`UPDATE virtual_account_payments SET receipt_id=$2 WHERE id=$1`, [
        id,
        receipt.id,
      ]);
      return receipt;
    });
  }

  /** Fetches recent payments on one connection (or all) and records them. */
  async sync(connection?: string): Promise<number> {
    const provider = this.provider;
    if (!provider) return 0;
    let added = 0;
    for (const c of connection ? [connection] : provider.connections()) {
      try {
        added += await this.recordPayments(await provider.listPayments(c));
      } catch (e) {
        this.log.warn({ err: e, connection: c }, 'virtual account payment sync failed');
      }
    }
    return added;
  }

  /**
   * A webhook from the provider. Its body only says something happened, so it is treated as a cue: the provider's
   * payment list (with its own payment ids) is read and recorded, which also picks up anything missed earlier.
   */
  async handleWebhook(
    raw: Buffer,
    headers: Record<string, string | string[] | undefined>,
  ): Promise<{ status: string }> {
    const provider = this.provider;
    if (!provider) throw fail('NOT_FOUND', 404, 'Not found');
    const notice = provider.verifyWebhook(raw, headers, this.clock.now());
    if (!notice) throw fail('INVALID_SIGNATURE', 401, 'The signature is not valid');

    let payload: unknown = null;
    try {
      payload = JSON.parse(raw.toString('utf8'));
    } catch {
      payload = null;
    }
    const stored = await this.db.withoutTenant(async (tx) => {
      const ins = await tx.query(
        `INSERT INTO payment_provider_events (id, provider, event_key, event_type, payload)
         VALUES ($1,$2,$3,$4,$5) ON CONFLICT (provider, event_key) DO NOTHING RETURNING id`,
        [
          randomUUID(),
          provider.name,
          notice.eventKey,
          notice.type,
          JSON.stringify(redact(payload)),
        ],
      );
      return ins.rows[0]?.id as string | undefined;
    });
    if (!stored) return { status: 'duplicate' };

    let connection: string | undefined;
    if (notice.accountNumber) {
      const bank = (
        await this.db.withoutTenant((tx) =>
          tx.query(`SELECT bank_key FROM virtual_account_directory WHERE account_number = $1`, [
            notice.accountNumber,
          ]),
        )
      ).rows[0]?.bank_key as string | undefined;
      connection = (bank && provider.connectionFor(bank)) || undefined;
    }
    const added = await this.sync(connection);
    await this.db.withoutTenant((tx) =>
      tx.query(
        `UPDATE payment_provider_events SET status = 'processed', note = $2, processed_at = now() WHERE id = $1`,
        [stored, `${added} new payment(s)`],
      ),
    );
    return { status: 'processed' };
  }
}
