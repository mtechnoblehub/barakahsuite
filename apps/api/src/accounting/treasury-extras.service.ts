import { randomUUID } from 'node:crypto';
import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import type {
  createArApOffsetSchema,
  createTransitTransferSchema,
  receiveTransitTransferSchema,
} from '@barakah/contracts';
import type { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { Clock } from '../common/clock.js';
import { PostingEngine } from '../core/ledger/posting.engine.js';
import { DbService, type Tx } from '../db/db.service.js';
import { PostingRequestsService } from './posting-requests.service.js';
import { accountNumbered, fail, lagosDate, nextNumber, onFramework } from './shared.js';
import { formatNaira } from '../notifications/format.js';

interface Actor {
  tenantId: string;
  userId: string;
}

/** Cash-in-transit transfer clearing (TX041-TX042) and legally-permitted AR/AP offset (TX028). */
@Injectable()
export class TreasuryExtrasService implements OnModuleInit {
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(PostingEngine) private readonly posting: PostingEngine,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(Clock) private readonly clock: Clock,
    @Inject(PostingRequestsService) private readonly requests: PostingRequestsService,
  ) {}

  onModuleInit() {
    this.requests.handle<z.infer<typeof createArApOffsetSchema>>('ar_ap_offset', (tx, a, input) =>
      this.createArApOffsetIn(tx, a, input),
    );
  }

  private async cashInTransitCode(tx: Tx): Promise<string> {
    const mapped = await tx.query(
      `SELECT a.code FROM account_mappings m
         JOIN accounts a ON a.id = m.account_id AND a.tenant_id = m.tenant_id
        WHERE m.key = 'CASH_IN_TRANSIT'`,
    );
    if (mapped.rows[0]) return mapped.rows[0].code as string;
    if (!(await onFramework(tx))) return (await accountNumbered(tx, '1107')).code;
    const byCode = await tx.query(
      `SELECT code FROM accounts WHERE code = '1107' AND is_active AND NOT COALESCE((flags->>'header')::boolean, false)`,
    );
    if (byCode.rows[0]) return byCode.rows[0].code as string;
    throw fail('CASH_IN_TRANSIT_MISSING', 422, 'Cash in transit account (1107) is not active');
  }

  private async bankLedgerCode(tx: Tx, bankId: string, label: string): Promise<string> {
    const r = (
      await tx.query(
        `SELECT b.id, a.code FROM bank_accounts b
           JOIN accounts a ON a.id = b.ledger_account_id AND a.tenant_id = b.tenant_id
          WHERE b.id = $1 AND b.is_active`,
        [bankId],
      )
    ).rows[0];
    if (!r) throw fail('BANK_NOT_FOUND', 404, `${label} bank account not found or inactive`);
    return r.code as string;
  }

  overview(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const [transfers, offsets] = await Promise.all([
        tx.query(
          `SELECT t.*, t.dispatch_date::text AS dd, t.received_date::text AS rd,
                  sb.name AS source_bank_name, db.name AS dest_bank_name
             FROM cash_transfers_in_transit t
             JOIN bank_accounts sb ON sb.id = t.source_bank_id AND sb.tenant_id = t.tenant_id
             JOIN bank_accounts db ON db.id = t.destination_bank_id AND db.tenant_id = t.tenant_id
            ORDER BY t.dispatch_date DESC, t.created_at DESC
            LIMIT 100`,
        ),
        tx.query(
          `SELECT o.*, o.offset_date::text AS od, c.name AS contact_name
             FROM ar_ap_offsets o
             JOIN contacts c ON c.id = o.contact_id AND c.tenant_id = o.tenant_id
            ORDER BY o.offset_date DESC, o.created_at DESC
            LIMIT 100`,
        ),
      ]);

      return {
        transitTransfers: transfers.rows.map((t) => ({
          id: t.id as string,
          number: t.number as string,
          sourceBankId: t.source_bank_id as string,
          sourceBankName: t.source_bank_name as string,
          destinationBankId: t.destination_bank_id as string,
          destinationBankName: t.dest_bank_name as string,
          dispatchDate: t.dd as string,
          receivedDate: (t.rd as string | null) ?? null,
          amountKobo: String(t.amount_kobo),
          reference: (t.reference as string | null) ?? null,
          notes: (t.notes as string | null) ?? null,
          status: t.status as 'in_transit' | 'received' | 'cancelled',
          dispatchEntryId: t.dispatch_entry_id as string,
          receiptEntryId: (t.receipt_entry_id as string | null) ?? null,
        })),
        arApOffsets: offsets.rows.map((o) => ({
          id: o.id as string,
          number: o.number as string,
          contactId: o.contact_id as string,
          contactName: o.contact_name as string,
          date: o.od as string,
          amountKobo: String(o.amount_kobo),
          agreementRef: o.agreement_ref as string,
          notes: (o.notes as string | null) ?? null,
          status: o.status as 'posted' | 'reversed',
          entryId: o.entry_id as string,
        })),
      };
    });
  }

  // ------------------------------------------------------------------ Cash-in-Transit (TX041-TX042)

  dispatchTransfer(a: Actor, input: z.infer<typeof createTransitTransferSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const srcCode = await this.bankLedgerCode(tx, input.sourceBankId, 'Source');
      await this.bankLedgerCode(tx, input.destinationBankId, 'Destination');
      const transitCode = await this.cashInTransitCode(tx);

      const id = randomUUID();
      const number = await nextNumber(tx, a.tenantId, 'cash_transfer_transit', 'CIT-');
      const amount = BigInt(input.amountKobo);

      // TX041: Dr 1107 Cash in transit / Cr Source bank (J11)
      const entry = await this.posting.post(tx, a.tenantId, {
        entryDate: input.date,
        sourceType: 'cash_transfer_dispatch',
        sourceId: id,
        currency: 'NGN',
        memo: `Cash transfer in transit ${number}${input.reference ? ` (${input.reference})` : ''}`,
        postedBy: a.userId,
        journalType: 'J11',
        lines: [
          { accountCode: transitCode, debit: amount },
          { accountCode: srcCode, credit: amount },
        ],
      });

      await tx.query(
        `INSERT INTO cash_transfers_in_transit
           (id, tenant_id, number, source_bank_id, destination_bank_id, dispatch_date,
            amount_kobo, reference, notes, dispatch_entry_id, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [
          id,
          a.tenantId,
          number,
          input.sourceBankId,
          input.destinationBankId,
          input.date,
          amount.toString(),
          input.reference ?? null,
          input.notes ?? null,
          entry.id,
          a.userId,
        ],
      );

      await this.audit.record(tx, {
        module: 'accounting',
        action: 'transit_transfer_dispatched',
        category: 'financial',
        entityType: 'cash_transfer_in_transit',
        entityId: id,
        summary: `Cash transfer ${number} dispatched (${formatNaira(amount)})`,
      });

      return { id, number, status: 'in_transit' as const, dispatchEntryId: entry.id };
    });
  }

  receiveTransfer(a: Actor, id: string, input: z.infer<typeof receiveTransitTransferSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const t = (
        await tx.query(`SELECT * FROM cash_transfers_in_transit WHERE id = $1 FOR UPDATE`, [id])
      ).rows[0];
      if (!t) throw fail('TRANSFER_NOT_FOUND', 404, 'Transit transfer not found');
      if (t.status !== 'in_transit') {
        throw fail('TRANSFER_NOT_IN_TRANSIT', 409, `Transfer ${t.number} is already ${t.status}`);
      }
      const dispatchDate = lagosDate(new Date(t.dispatch_date));
      if (input.date < dispatchDate) {
        throw fail('DATE_BEFORE_DISPATCH', 422, 'Receipt date cannot be before dispatch date');
      }

      const destCode = await this.bankLedgerCode(
        tx,
        t.destination_bank_id as string,
        'Destination',
      );
      const transitCode = await this.cashInTransitCode(tx);
      const amount = BigInt(t.amount_kobo);

      // TX042: Dr Destination bank / Cr 1107 Cash in transit (J11)
      const entry = await this.posting.post(tx, a.tenantId, {
        entryDate: input.date,
        sourceType: 'cash_transfer_receipt',
        sourceId: id,
        currency: 'NGN',
        memo: `Cash transfer ${t.number} received in destination bank`,
        postedBy: a.userId,
        journalType: 'J11',
        lines: [
          { accountCode: destCode, debit: amount },
          { accountCode: transitCode, credit: amount },
        ],
      });

      await tx.query(
        `UPDATE cash_transfers_in_transit
            SET status = 'received', received_date = $2, receipt_entry_id = $3, updated_at = now()
          WHERE id = $1`,
        [id, input.date, entry.id],
      );

      await this.audit.record(tx, {
        module: 'accounting',
        action: 'transit_transfer_received',
        category: 'financial',
        entityType: 'cash_transfer_in_transit',
        entityId: id,
        summary: `Cash transfer ${t.number} received (${formatNaira(amount)})`,
      });

      return {
        id,
        number: t.number as string,
        status: 'received' as const,
        receiptEntryId: entry.id,
      };
    });
  }

  cancelTransfer(a: Actor, id: string, reason: string) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const t = (
        await tx.query(`SELECT * FROM cash_transfers_in_transit WHERE id = $1 FOR UPDATE`, [id])
      ).rows[0];
      if (!t) throw fail('TRANSFER_NOT_FOUND', 404, 'Transit transfer not found');
      if (t.status !== 'in_transit') {
        throw fail('TRANSFER_NOT_IN_TRANSIT', 409, `Transfer ${t.number} is already ${t.status}`);
      }

      const rev = await this.posting.reverse(tx, a.tenantId, t.dispatch_entry_id as string, {
        entryDate: lagosDate(this.clock.now()),
        memo: `Cancelled cash transfer ${t.number}: ${reason}`,
        postedBy: a.userId,
      });

      await tx.query(
        `UPDATE cash_transfers_in_transit
            SET status = 'cancelled', reversal_entry_id = $2, cancel_reason = $3, updated_at = now()
          WHERE id = $1`,
        [id, rev.id, reason],
      );

      return {
        id,
        number: t.number as string,
        status: 'cancelled' as const,
        reversalEntryId: rev.id,
      };
    });
  }

  // ------------------------------------------------------------------ Legally-permitted AR/AP Offset (TX028)

  createArApOffset(a: Actor, input: z.infer<typeof createArApOffsetSchema>) {
    return this.requests.submit(a, 'ar_ap_offset', input, {
      title: `Set-off (${input.agreementRef})`,
      amount: BigInt(input.amountKobo),
    });
  }

  private async createArApOffsetIn(
    tx: Tx,
    a: Actor,
    input: z.infer<typeof createArApOffsetSchema>,
  ) {
    await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
      `ar-ap-offset:${a.tenantId}:${input.contactId}`,
    ]);
    const c = (
      await tx.query(
        `SELECT id, name, is_customer, is_supplier FROM contacts WHERE id = $1 FOR UPDATE`,
        [input.contactId],
      )
    ).rows[0];
    if (!c) throw fail('CONTACT_NOT_FOUND', 404, 'Contact not found');
    if (!c.is_customer || !c.is_supplier) {
      throw fail(
        'NOT_DUAL_PARTY',
        422,
        `${c.name} must be both a customer and a supplier before a set-off can be recorded`,
      );
    }

    // Compute contact's open AR balance (net debit on AR_CONTROL) and open AP balance (net credit on AP_CONTROL)
    const bals = (
      await tx.query(
        `SELECT m.key, COALESCE(SUM(l.debit - l.credit), 0) AS net
           FROM account_mappings m
           LEFT JOIN journal_lines l
             ON l.account_id = m.account_id
            AND l.tenant_id = m.tenant_id
            AND l.contact_id = $1
          WHERE m.key IN ('AR_CONTROL', 'AP_CONTROL')
          GROUP BY m.key`,
        [input.contactId],
      )
    ).rows;
    const byKey = new Map(bals.map((r) => [r.key as string, BigInt(r.net)]));
    const openAr = byKey.get('AR_CONTROL') ?? 0n;
    const openAp = -(byKey.get('AP_CONTROL') ?? 0n);
    const amount = BigInt(input.amountKobo);

    if (openAr <= 0n || openAp <= 0n) {
      throw fail(
        'NO_MUTUAL_BALANCE',
        409,
        `${c.name} must owe you and be owed by you. They owe you ${formatNaira(openAr)} and you owe them ${formatNaira(openAp)}`,
      );
    }
    const maxOffset = openAr < openAp ? openAr : openAp;
    if (amount > maxOffset) {
      throw fail(
        'EXCEEDS_MUTUAL_BALANCE',
        409,
        `You can set off at most ${formatNaira(maxOffset)}, not ${formatNaira(amount)}`,
      );
    }

    const id = randomUUID();
    const number = await nextNumber(tx, a.tenantId, 'ar_ap_offset', 'OFF-');

    // TX028: Dr 2101 Trade accounts payable / Cr 1201 Trade receivables (both tagged with contactId; zero cash!)
    const entry = await this.posting.post(tx, a.tenantId, {
      entryDate: input.date,
      sourceType: 'ar_ap_offset',
      sourceId: id,
      currency: 'NGN',
      memo: `Set-off ${number} for ${c.name} (Ref: ${input.agreementRef})`,
      postedBy: a.userId,
      journalType: 'J21',
      lines: [
        { accountKey: 'AP_CONTROL', debit: amount, contactId: input.contactId },
        { accountKey: 'AR_CONTROL', credit: amount, contactId: input.contactId },
      ],
    });

    await tx.query(
      `INSERT INTO ar_ap_offsets
         (id, tenant_id, number, contact_id, offset_date, amount_kobo, agreement_ref, notes, entry_id, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [
        id,
        a.tenantId,
        number,
        input.contactId,
        input.date,
        amount.toString(),
        input.agreementRef,
        input.notes ?? null,
        entry.id,
        a.userId,
      ],
    );

    // Allocate against open sales invoices (explicit or FIFO oldest-first) so open balances & ageing stay accurate
    const openInvoices = (
      await tx.query<{ id: string; outstanding: string }>(
        `SELECT i.id,
                (i.total - COALESCE((SELECT SUM(a.amount) FROM allocations a WHERE a.tenant_id = i.tenant_id AND a.invoice_id = i.id), 0))::text AS outstanding
           FROM sales_invoices i
          WHERE i.contact_id = $1 AND i.status NOT IN ('draft', 'cancelled')
          ORDER BY i.due_date ASC, i.issued_at ASC, i.id ASC
          FOR UPDATE`,
        [input.contactId],
      )
    ).rows
      .map((r) => ({ id: r.id, outstanding: BigInt(r.outstanding) }))
      .filter((r) => r.outstanding > 0n);

    if (input.invoiceAllocations?.length) {
      const byInv = new Map(openInvoices.map((x) => [x.id, x.outstanding]));
      let sum = 0n;
      for (const alloc of input.invoiceAllocations) {
        const amt = BigInt(alloc.amountKobo);
        const avail = byInv.get(alloc.invoiceId) ?? 0n;
        if (amt > avail) {
          throw fail(
            'INVOICE_OVERALLOCATION',
            409,
            'Set-off allocation exceeds the open invoice balance',
          );
        }
        sum += amt;
        byInv.set(alloc.invoiceId, avail - amt);
        await tx.query(
          `INSERT INTO allocations (id, tenant_id, invoice_id, contact_id, source_type, source_id, amount, created_by, entry_id)
           VALUES ($1,$2,$3,$4,'ar_ap_offset',$5,$6,$7,$8)`,
          [
            randomUUID(),
            a.tenantId,
            alloc.invoiceId,
            input.contactId,
            id,
            amt.toString(),
            a.userId,
            entry.id,
          ],
        );
      }
      if (sum > amount) {
        throw fail(
          'ALLOCATION_EXCEEDS_OFFSET',
          422,
          'Invoice allocations cannot exceed the set-off amount',
        );
      }
    } else {
      let rem = amount;
      for (const inv of openInvoices) {
        if (rem <= 0n) break;
        const take = rem < inv.outstanding ? rem : inv.outstanding;
        rem -= take;
        await tx.query(
          `INSERT INTO allocations (id, tenant_id, invoice_id, contact_id, source_type, source_id, amount, created_by, entry_id)
           VALUES ($1,$2,$3,$4,'ar_ap_offset',$5,$6,$7,$8)`,
          [
            randomUUID(),
            a.tenantId,
            inv.id,
            input.contactId,
            id,
            take.toString(),
            a.userId,
            entry.id,
          ],
        );
      }
    }

    // Allocate against open supplier bills (explicit or FIFO oldest-first) so open balances & ageing stay accurate
    const openBills = (
      await tx.query<{ id: string; outstanding: string }>(
        `SELECT b.id,
                (b.total - COALESCE((SELECT SUM(a.amount) FROM payables_allocations a WHERE a.tenant_id = b.tenant_id AND a.bill_id = b.id), 0))::text AS outstanding
           FROM bills b
          WHERE b.contact_id = $1 AND b.status NOT IN ('draft', 'cancelled')
          ORDER BY b.due_date ASC, b.created_at ASC, b.id ASC
          FOR UPDATE`,
        [input.contactId],
      )
    ).rows
      .map((r) => ({ id: r.id, outstanding: BigInt(r.outstanding) }))
      .filter((r) => r.outstanding > 0n);

    if (input.billAllocations?.length) {
      const byBill = new Map(openBills.map((x) => [x.id, x.outstanding]));
      let sum = 0n;
      for (const alloc of input.billAllocations) {
        const amt = BigInt(alloc.amountKobo);
        const avail = byBill.get(alloc.billId) ?? 0n;
        if (amt > avail) {
          throw fail(
            'BILL_OVERALLOCATION',
            409,
            'Set-off allocation exceeds the open bill balance',
          );
        }
        sum += amt;
        byBill.set(alloc.billId, avail - amt);
        await tx.query(
          `INSERT INTO payables_allocations (id, tenant_id, bill_id, contact_id, source_type, source_id, amount, created_by, entry_id)
           VALUES ($1,$2,$3,$4,'ar_ap_offset',$5,$6,$7,$8)`,
          [
            randomUUID(),
            a.tenantId,
            alloc.billId,
            input.contactId,
            id,
            amt.toString(),
            a.userId,
            entry.id,
          ],
        );
      }
      if (sum > amount) {
        throw fail(
          'ALLOCATION_EXCEEDS_OFFSET',
          422,
          'Bill allocations cannot exceed the set-off amount',
        );
      }
    } else {
      let rem = amount;
      for (const bill of openBills) {
        if (rem <= 0n) break;
        const take = rem < bill.outstanding ? rem : bill.outstanding;
        rem -= take;
        await tx.query(
          `INSERT INTO payables_allocations (id, tenant_id, bill_id, contact_id, source_type, source_id, amount, created_by, entry_id)
           VALUES ($1,$2,$3,$4,'ar_ap_offset',$5,$6,$7,$8)`,
          [
            randomUUID(),
            a.tenantId,
            bill.id,
            input.contactId,
            id,
            take.toString(),
            a.userId,
            entry.id,
          ],
        );
      }
    }

    await this.audit.record(tx, {
      module: 'accounting',
      action: 'ar_ap_offset_posted',
      category: 'financial',
      entityType: 'ar_ap_offset',
      entityId: id,
      summary: `Set-off ${number} for ${c.name} (${formatNaira(amount)}, agreement ${input.agreementRef})`,
    });

    return { id, number, amountKobo: amount.toString(), entryId: entry.id };
  }

  reverseArApOffset(a: Actor, id: string, reason: string) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const o = (await tx.query(`SELECT * FROM ar_ap_offsets WHERE id = $1 FOR UPDATE`, [id]))
        .rows[0];
      if (!o) throw fail('OFFSET_NOT_FOUND', 404, 'Set-off not found');
      if (o.status === 'reversed') {
        throw fail('ALREADY_REVERSED', 409, 'This set-off has already been reversed');
      }

      const rev = await this.posting.reverse(tx, a.tenantId, o.entry_id as string, {
        entryDate: lagosDate(this.clock.now()),
        memo: `Reversal of Set-off ${o.number}: ${reason}`,
        postedBy: a.userId,
      });

      await tx.query(
        `DELETE FROM allocations WHERE source_type = 'ar_ap_offset' AND source_id = $1`,
        [id],
      );
      await tx.query(
        `DELETE FROM payables_allocations WHERE source_type = 'ar_ap_offset' AND source_id = $1`,
        [id],
      );

      await tx.query(
        `UPDATE ar_ap_offsets
            SET status = 'reversed', reversal_entry_id = $2, reversal_reason = $3
          WHERE id = $1`,
        [id, rev.id, reason],
      );

      return {
        id,
        number: o.number as string,
        status: 'reversed' as const,
        reversalEntryId: rev.id,
      };
    });
  }
}
