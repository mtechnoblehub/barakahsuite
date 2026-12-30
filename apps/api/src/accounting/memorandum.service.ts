import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  MEMORANDUM_REGISTER_CODES,
  MEMORANDUM_REGISTERS,
  type MemorandumRegisterCode,
  type MemorandumStatus,
  type createMemorandumSchema,
  type updateMemorandumStatusSchema,
} from '@barakah/contracts';
import type { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { DbService, type Tx } from '../db/db.service.js';
import { fail, nextNumber } from './shared.js';

interface Actor {
  tenantId: string;
  userId: string;
}

/** Off-ledger memorandum registers (M01-M09). Never post directly to the general ledger. */
@Injectable()
export class MemorandumService {
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  private mapRow(x: Record<string, unknown>) {
    const code = x.register_code as MemorandumRegisterCode;
    return {
      id: x.id as string,
      registerCode: code,
      registerLabel: MEMORANDUM_REGISTERS[code],
      reference: x.reference as string,
      title: x.title as string,
      counterparty: (x.counterparty as string | null) ?? null,
      contactId: (x.contact_id as string | null) ?? null,
      contactName: (x.contact_name as string | null) ?? null,
      recordDate: x.record_date_text as string,
      maturityDate: (x.maturity_date_text as string | null) ?? null,
      currency: x.currency as string,
      amountMinor: String(x.amount_minor),
      status: x.status as MemorandumStatus,
      linkedEntryId: (x.linked_entry_id as string | null) ?? null,
      notes: (x.notes as string | null) ?? null,
      closeReason: (x.close_reason as string | null) ?? null,
      closedAt: x.closed_at ? new Date(x.closed_at as string).toISOString() : null,
      createdAt: new Date(x.created_at as string).toISOString(),
    };
  }

  private async one(tx: Tx, id: string) {
    const r = await tx.query(
      `SELECT m.*, m.record_date::text AS record_date_text, m.maturity_date::text AS maturity_date_text,
              c.name AS contact_name
         FROM memorandum_records m
         LEFT JOIN contacts c ON c.id = m.contact_id AND c.tenant_id = m.tenant_id
        WHERE m.id = $1`,
      [id],
    );
    if (!r.rows[0]) throw fail('MEMORANDUM_NOT_FOUND', 404, 'Memorandum record not found');
    return this.mapRow(r.rows[0]);
  }

  list(
    tenantId: string,
    filter: { registerCode?: MemorandumRegisterCode; status?: MemorandumStatus },
  ) {
    return this.db.forTenant(tenantId, async (tx) => {
      const conds: string[] = [];
      const args: unknown[] = [];
      if (filter.registerCode) {
        args.push(filter.registerCode);
        conds.push(`m.register_code = $${args.length}`);
      }
      if (filter.status) {
        args.push(filter.status);
        conds.push(`m.status = $${args.length}`);
      }
      const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
      const rows = (
        await tx.query(
          `SELECT m.*, m.record_date::text AS record_date_text, m.maturity_date::text AS maturity_date_text,
                  c.name AS contact_name
             FROM memorandum_records m
             LEFT JOIN contacts c ON c.id = m.contact_id AND c.tenant_id = m.tenant_id
            ${where}
            ORDER BY m.record_date DESC, m.created_at DESC
            LIMIT 250`,
          args,
        )
      ).rows;

      const agg = (
        await tx.query(
          `SELECT register_code,
                  COUNT(*) FILTER (WHERE status = 'open')::int AS open_count,
                  COALESCE(SUM(amount_minor) FILTER (WHERE status = 'open' AND currency = 'NGN'), 0) AS open_ngn_minor
             FROM memorandum_records
            GROUP BY register_code`,
        )
      ).rows;
      const byCode = new Map(agg.map((a) => [a.register_code as string, a]));

      return {
        registers: MEMORANDUM_REGISTER_CODES.map((code) => ({
          code,
          label: MEMORANDUM_REGISTERS[code],
          openCount: Number(byCode.get(code)?.open_count ?? 0),
          openNgnMinor: String(byCode.get(code)?.open_ngn_minor ?? '0'),
        })),
        records: rows.map((r) => this.mapRow(r)),
      };
    });
  }

  create(a: Actor, input: z.infer<typeof createMemorandumSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      if (input.contactId) {
        const c = await tx.query(`SELECT id FROM contacts WHERE id = $1`, [input.contactId]);
        if (!c.rows[0]) throw fail('CONTACT_NOT_FOUND', 404, 'Contact not found');
      }
      const id = randomUUID();
      const reference =
        input.reference ??
        (await nextNumber(tx, a.tenantId, 'memorandum', `${input.registerCode}-`));
      const dup = await tx.query(`SELECT id FROM memorandum_records WHERE reference = $1`, [
        reference,
      ]);
      if (dup.rows[0]) {
        throw fail(
          'DUPLICATE_REFERENCE',
          409,
          `A memorandum record with reference ${reference} already exists`,
        );
      }

      await tx.query(
        `INSERT INTO memorandum_records
           (id, tenant_id, register_code, reference, title, counterparty, contact_id,
            record_date, maturity_date, currency, amount_minor, notes, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [
          id,
          a.tenantId,
          input.registerCode,
          reference,
          input.title,
          input.counterparty ?? null,
          input.contactId ?? null,
          input.recordDate,
          input.maturityDate ?? null,
          input.currency,
          input.amountMinor,
          input.notes ?? null,
          a.userId,
        ],
      );

      await this.audit.record(tx, {
        module: 'accounting',
        action: 'memorandum_created',
        category: 'financial',
        entityType: 'memorandum_record',
        entityId: id,
        summary: `Memorandum ${input.registerCode} (${reference}): ${input.title}`,
        changes: {
          registerCode: { from: null, to: input.registerCode },
          amountMinor: { from: null, to: input.amountMinor },
        },
      });

      return this.one(tx, id);
    });
  }

  updateStatus(a: Actor, id: string, input: z.infer<typeof updateMemorandumStatusSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const cur = (
        await tx.query(`SELECT * FROM memorandum_records WHERE id = $1 FOR UPDATE`, [id])
      ).rows[0];
      if (!cur) throw fail('MEMORANDUM_NOT_FOUND', 404, 'Memorandum record not found');
      if (cur.status !== 'open') {
        throw fail(
          'MEMORANDUM_ALREADY_CLOSED',
          409,
          `This memorandum record is already ${cur.status}`,
        );
      }
      if (input.linkedEntryId) {
        const je = await tx.query(`SELECT id FROM journal_entries WHERE id = $1`, [
          input.linkedEntryId,
        ]);
        if (!je.rows[0]) throw fail('JOURNAL_NOT_FOUND', 404, 'Linked journal entry not found');
      }

      await tx.query(
        `UPDATE memorandum_records
            SET status = $2,
                linked_entry_id = COALESCE($3, linked_entry_id),
                close_reason = $4,
                closed_by = $5,
                closed_at = now(),
                updated_at = now()
          WHERE id = $1`,
        [id, input.status, input.linkedEntryId ?? null, input.reason, a.userId],
      );

      await this.audit.record(tx, {
        module: 'accounting',
        action: 'memorandum_closed',
        category: 'financial',
        entityType: 'memorandum_record',
        entityId: id,
        summary: `Memorandum ${cur.reference} marked ${input.status}: ${input.reason}`,
        changes: { status: { from: cur.status, to: input.status } },
      });

      return this.one(tx, id);
    });
  }
}
