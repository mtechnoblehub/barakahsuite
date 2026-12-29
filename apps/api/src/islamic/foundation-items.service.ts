import { randomBytes } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { createStockItemSchema, issueItemsSchema } from '@barakah/contracts';
import type { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { DomainError } from '../common/domain-error.js';
import { ensureMapped } from '../accounting/shared.js';
import { PostingEngine } from '../core/ledger/posting.engine.js';
import { DbService } from '../db/db.service.js';
import { changeFund, FUND_JOURNAL, fundKey, fundPosition, lockFund } from './fund-accounts.js';

const fail = (code: string, status: number, msg: string) => new DomainError(code, status, msg);

const issueNo = () =>
  `ISS-${new Date().getUTCFullYear()}-${randomBytes(3).toString('hex').toUpperCase()}`;

/** Quantities are kept to three decimal places; show them without trailing zeros. */
const qty = (v: string | number) => Number(Number(v).toFixed(3));

/**
 * Donated items for Zakah & Waqf: a list counted by quantity and unit of measure, never priced. Items
 * come in through donations of items, and go out to one beneficiary or to a group (a cluster).
 */
@Injectable()
export class FoundationItemsService {
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(PostingEngine) private readonly posting: PostingEngine,
  ) {}

  async listItems(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const { rows } = await tx.query<{
        id: string;
        name: string;
        unit: string;
        category: string | null;
        description: string | null;
        is_active: boolean;
        received: string;
        issued: string;
        last_move: string | null;
      }>(
        `SELECT i.id, i.name, i.unit, i.category, i.description, i.is_active,
                COALESCE(SUM(m.quantity) FILTER (WHERE m.direction = 'in'), 0)::text AS received,
                COALESCE(SUM(m.quantity) FILTER (WHERE m.direction = 'out'), 0)::text AS issued,
                MAX(m.move_date)::text AS last_move
           FROM foundation_stock_items i
           LEFT JOIN foundation_stock_moves m ON m.item_id = i.id
          GROUP BY i.id
          ORDER BY i.is_active DESC, lower(i.name)`,
      );
      return {
        items: rows.map((r) => ({
          id: r.id,
          name: r.name,
          unit: r.unit,
          category: r.category,
          description: r.description,
          isActive: r.is_active,
          received: qty(r.received),
          issued: qty(r.issued),
          onHand: qty(Number(r.received) - Number(r.issued)),
          lastMovement: r.last_move,
        })),
      };
    });
  }

  async createItem(tenantId: string, userId: string, input: z.infer<typeof createStockItemSchema>) {
    return this.db.forTenant(tenantId, async (tx) => {
      try {
        const { rows } = await tx.query<{ id: string }>(
          `INSERT INTO foundation_stock_items (tenant_id, name, unit, category, description, created_by)
           VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
          [
            tenantId,
            input.name.trim(),
            input.unit.trim(),
            input.category?.trim() || null,
            input.description?.trim() || null,
            userId,
          ],
        );
        await this.audit.record(tx, {
          module: 'islamic',
          action: 'donated_item.created',
          category: 'data',
          entityType: 'foundation_stock_item',
          entityId: rows[0]!.id,
          summary: `Added ${input.name.trim()} (${input.unit.trim()}) to the donated items list`,
        });
        return { id: rows[0]!.id };
      } catch (e) {
        if ((e as { code?: string }).code === '23505')
          throw fail('DUPLICATE_ITEM', 409, 'That item is already on the list in that unit.');
        throw e;
      }
    });
  }

  async listIssues(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const { rows } = await tx.query<{
        id: string;
        issue_no: string;
        recipient_type: 'individual' | 'cluster';
        beneficiary_name: string | null;
        cluster_name: string | null;
        cluster_size: number | null;
        location: string | null;
        project_name: string | null;
        issue_date: string;
        purpose: string;
        lines: Array<{ itemId: string; name: string; unit: string; quantity: number }>;
      }>(
        `SELECT s.id, s.issue_no, s.recipient_type, b.name AS beneficiary_name, s.cluster_name,
                s.cluster_size, s.location, p.name AS project_name, s.issue_date::text, s.purpose,
                COALESCE(
                  (SELECT json_agg(json_build_object('itemId', i.id, 'name', i.name, 'unit', i.unit,
                                                     'quantity', m.quantity::float8) ORDER BY i.name)
                     FROM foundation_stock_moves m JOIN foundation_stock_items i ON i.id = m.item_id
                    WHERE m.issue_id = s.id),
                  '[]'::json) AS lines
           FROM foundation_item_issues s
           LEFT JOIN islamic_beneficiaries b ON b.id = s.beneficiary_id
           LEFT JOIN projects p ON p.id = s.project_id
          ORDER BY s.issue_date DESC, s.created_at DESC
          LIMIT 300`,
      );
      return {
        issues: rows.map((r) => ({
          id: r.id,
          issueNo: r.issue_no,
          recipientType: r.recipient_type,
          beneficiaryName: r.beneficiary_name,
          clusterName: r.cluster_name,
          clusterSize: r.cluster_size,
          location: r.location,
          projectName: r.project_name,
          issueDate: r.issue_date,
          purpose: r.purpose,
          lines: r.lines.map((l) => ({ ...l, quantity: qty(l.quantity) })),
        })),
      };
    });
  }

  /** Gives items out. Refused if any line asks for more than is on hand. */
  async issue(tenantId: string, userId: string, input: z.infer<typeof issueItemsSchema>) {
    return this.db.forTenant(tenantId, async (tx) => {
      const ids = [...new Set(input.lines.map((l) => l.itemId))];
      if (ids.length !== input.lines.length)
        throw fail('DUPLICATE_LINE', 422, 'Each item can appear only once. Add the quantities up.');
      // lock the items so two issues at once cannot both take the last of something
      const { rows } = await tx.query<{ id: string; name: string; unit: string; on_hand: string }>(
        `SELECT i.id, i.name, i.unit,
                (COALESCE((SELECT SUM(quantity) FROM foundation_stock_moves
                            WHERE item_id = i.id AND direction = 'in'), 0)
                 - COALESCE((SELECT SUM(quantity) FROM foundation_stock_moves
                              WHERE item_id = i.id AND direction = 'out'), 0))::text AS on_hand
           FROM foundation_stock_items i
          WHERE i.id = ANY($1::uuid[])
          FOR UPDATE`,
        [ids],
      );
      if (rows.length !== ids.length)
        throw fail('NOT_FOUND', 404, 'One of the items was not found.');
      const byId = new Map(rows.map((r) => [r.id, r]));
      for (const l of input.lines) {
        const it = byId.get(l.itemId)!;
        if (l.quantity > Number(it.on_hand) + 1e-9)
          throw fail(
            'NOT_ENOUGH_STOCK',
            409,
            `Only ${qty(it.on_hand)} ${it.unit} of ${it.name} are on hand.`,
          );
      }
      if (input.recipientType === 'individual') {
        const b = await tx.query(`SELECT 1 FROM islamic_beneficiaries WHERE id = $1`, [
          input.beneficiaryId,
        ]);
        if (!b.rowCount) throw fail('NOT_FOUND', 404, 'Beneficiary not found.');
      }

      const no = issueNo();
      const { rows: made } = await tx.query<{ id: string }>(
        `INSERT INTO foundation_item_issues
           (tenant_id, issue_no, recipient_type, beneficiary_id, cluster_name, cluster_size, location,
            project_id, issue_date, purpose, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::date,$10,$11) RETURNING id`,
        [
          tenantId,
          no,
          input.recipientType,
          input.recipientType === 'individual' ? input.beneficiaryId : null,
          input.recipientType === 'cluster' ? input.clusterName!.trim() : null,
          input.recipientType === 'cluster' ? input.clusterSize : null,
          input.location?.trim() || null,
          input.projectId ?? null,
          input.issueDate,
          input.purpose.trim(),
          userId,
        ],
      );
      const id = made[0]!.id;
      for (const l of input.lines) {
        await tx.query(
          `INSERT INTO foundation_stock_moves
             (tenant_id, item_id, direction, quantity, issue_id, move_date, created_by)
           VALUES ($1, $2, 'out', $3, $4, $5::date, $6)`,
          [tenantId, l.itemId, l.quantity, id, input.issueDate, userId],
        );
      }
      if (input.fundId && input.valueKobo) {
        // items that were given a value when they came in leave the fund at the value given here
        const fund = await lockFund(tx, tenantId, input.fundId);
        if (fund.posting !== 'dedicated')
          throw fail('FUND_NOT_SET_UP', 409, `Set up the accounts of ${fund.name} first.`);
        const value = BigInt(input.valueKobo);
        if (value > (await fundPosition(tx, fund.id)).inKind)
          throw fail(
            'INSUFFICIENT_FUND_BALANCE',
            409,
            `${fund.name} does not hold donated goods worth that much.`,
          );
        await ensureMapped(tx, tenantId, ['IN_KIND_ASSETS']);
        const posted = await this.posting.post(tx, tenantId, {
          entryDate: input.issueDate,
          sourceType: 'donated_items_issue',
          sourceId: id,
          journalType: FUND_JOURNAL[fund.fund_type],
          currency: 'NGN',
          memo: `Donated items given out ${no}`,
          postedBy: userId,
          lines: [
            { accountKey: fundKey(fund), debit: value, fundId: fund.id },
            { accountKey: 'IN_KIND_ASSETS', credit: value, fundId: fund.id },
          ],
        });
        await tx.query(
          `UPDATE foundation_item_issues SET fund_id = $2, value_kobo = $3::bigint, entry_id = $4 WHERE id = $1`,
          [id, fund.id, value.toString(), posted.id],
        );
        await changeFund(tx, tenantId, {
          fundId: fund.id,
          kind: 'items_issued',
          amount: -value,
          date: input.issueDate,
          description: `${no}: ${input.purpose.trim()}`,
          sourceId: id,
          entryId: posted.id,
          userId,
        });
      }
      await this.audit.record(tx, {
        module: 'islamic',
        action: 'donated_items.issued',
        category: 'data',
        entityType: 'foundation_item_issue',
        entityId: id,
        summary: `Issued ${input.lines.length} item line(s) ${
          input.recipientType === 'cluster'
            ? `to ${input.clusterName} (${input.clusterSize} people)`
            : 'to a beneficiary'
        } as ${no}`,
      });
      return { id, issueNo: no };
    });
  }
}
