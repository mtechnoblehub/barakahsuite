import { randomBytes, randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  type AccountMappingKey,
  type amendFinancingContractSchema,
  type approveFinancingContractSchema,
  type createFinancingContractSchema,
  type decideProfitBasisSchema,
  type FinancingEventRule,
  financingRule,
  type FinancingSide,
  type FinancingSideRule,
  financingType,
  type financingPartySchema,
  type generateFinancingScheduleSchema,
  type JournalType,
  type payFinancingInstalmentSchema,
  type PostTo,
  type profitBasisSchema,
  type recordFinancingEventSchema,
  type restructureFinancingSchema,
  type reverseFinancingEventSchema,
  sharePartnership,
  splitPayment,
} from '@barakah/contracts';
import type { z } from 'zod';
import { ensureMapped, fail, LATER_MAPPINGS, type LaterMapping } from '../accounting/shared.js';
import { AuditService } from '../audit/audit.service.js';
import type { PostingRequest } from '../core/ledger/domain/posting.js';
import { PostingEngine } from '../core/ledger/posting.engine.js';
import { DbService, type Tx } from '../db/db.service.js';
import { membersWithPermission } from '../notifications/recipients.js';
import { ownMoney } from './fund-accounts.js';

type Line = PostingRequest['lines'][number];
type Side = Pick<Line, 'accountKey' | 'accountCode' | 'contactId'>;

const refNo = (prefix: string) =>
  `${prefix}-${new Date().getUTCFullYear()}-${randomBytes(3).toString('hex').toUpperCase()}`;
const naira = (v: bigint) =>
  `₦${(v / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',')}.${(v % 100n).toString().padStart(2, '0')}`;

interface Contract {
  id: string;
  contract_no: string;
  type: string;
  side: FinancingSide;
  title: string;
  party_name: string;
  party_contact_id: string | null;
  project_id: string | null;
  start_date: string;
  amount_kobo: string;
  profit_kobo: string;
  share_bp: number;
  capital_treatment: 'equity' | 'liability' | null;
  status: 'draft' | 'active' | 'closed' | 'cancelled';
  created_by: string | null;
}
interface Position {
  /** outstanding under the contract */
  carry: bigint;
  asset: bigint;
  /** profit or rent that is due and not yet paid: to the financier, or to us when we are the one financing */
  profit: bigint;
  /** agreed profit already counted or given up */
  used: bigint;
}
interface EventRow extends Partial<Omit<Position, 'used'>> {
  used?: bigint;
  id: string;
  contractId: string;
  kind: string;
  amount: bigint;
  date: string;
  method?: string | null;
  reference?: string | null;
  proof?: string | null;
  note?: string | null;
  basisId?: string | null;
  customerId?: string | null;
  supplierId?: string | null;
  entryId: string | null;
  reversesId?: string | null;
}

export const carryKey = (
  rule: FinancingSideRule,
  treatment: 'equity' | 'liability' | null,
): AccountMappingKey | undefined =>
  typeof rule.carry === 'object' ? rule.carry[treatment ?? 'liability'] : rule.carry;

/**
 * Financiers and Islamic contracts: management framework, section 13. What is agreed is never counted as money. Each
 * kind of contract posts by its own rules (see FINANCING_TYPES), and profit is shared only from an approved basis.
 */
@Injectable()
export class FinancingService {
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(PostingEngine) private readonly posting: PostingEngine,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  private log(tx: Tx, action: string, entityType: string, entityId: string, summary: string) {
    return this.audit.record(tx, {
      module: 'islamic',
      action,
      category: 'financial',
      entityType,
      entityId,
      summary,
    });
  }

  /** Someone else approves, unless nobody else in the business is able to. */
  private async secondPerson(tx: Tx, askedBy: string | null, userId: string) {
    if (askedBy !== userId) return;
    const able = await membersWithPermission(tx, 'islamic:financing:approve');
    if (able.some((m) => m.userId !== userId))
      throw fail('SELF_APPROVAL', 403, 'Someone else has to approve what you recorded.');
  }

  // ------------------------------------------------------------- financiers and partners

  async parties(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => ({
      parties: (
        await tx.query(
          `SELECT p.id, p.name, p.kind, p.contact_id, c.name AS contact_name, p.phone, p.email, p.notes,
                  (SELECT COUNT(*) FROM financing_contracts f WHERE f.party_id = p.id AND f.status = 'active')::int AS active_contracts,
                  (COALESCE((SELECT SUM(e.carry_delta) FROM financing_events e JOIN financing_contracts f ON f.id = e.contract_id
                             WHERE f.party_id = p.id AND (f.side = 'received' OR f.type = 'hawala')), 0)
                   + COALESCE((SELECT SUM(q.principal_kobo - q.repaid_kobo - q.waived_kobo) FROM qard_received q WHERE q.party_id = p.id), 0))::text AS holds_kobo,
                  COALESCE((SELECT SUM(e.profit_delta) FROM financing_events e JOIN financing_contracts f ON f.id = e.contract_id
                             WHERE f.party_id = p.id AND f.side = 'received'), 0)::text AS profit_owed_kobo,
                  COALESCE((SELECT SUM(e.profit_delta) FROM financing_events e JOIN financing_contracts f ON f.id = e.contract_id
                             WHERE f.party_id = p.id AND f.side = 'provided'), 0)::text AS profit_due_kobo,
                  COALESCE((SELECT SUM(e.carry_delta) FROM financing_events e JOIN financing_contracts f ON f.id = e.contract_id
                             -- a guarantee we expect to pay is owed to someone else, and a debt passed on is owed to them
                             WHERE f.party_id = p.id AND f.side = 'provided' AND f.type NOT IN ('kafala', 'hawala')), 0)::text AS provided_kobo
             FROM financing_parties p LEFT JOIN contacts c ON c.id = p.contact_id ORDER BY lower(p.name)`,
        )
      ).rows,
    }));
  }

  async saveParty(
    tenantId: string,
    userId: string,
    id: string | null,
    input: z.infer<typeof financingPartySchema>,
  ) {
    return this.db.forTenant(tenantId, async (tx) => {
      const same = await tx.query(
        `SELECT 1 FROM financing_parties WHERE lower(btrim(name)) = lower($1) AND id IS DISTINCT FROM $2::uuid`,
        [input.name, id],
      );
      if (same.rowCount)
        throw fail('PARTY_EXISTS', 409, `${input.name} is already in the list. Use that one.`);
      if (
        input.contactId &&
        !(await tx.query(`SELECT 1 FROM contacts WHERE id = $1`, [input.contactId])).rowCount
      )
        throw fail('NOT_FOUND', 404, 'Customer or supplier not found.');
      const values = [
        input.name,
        input.kind,
        input.contactId ?? null,
        input.phone || null,
        input.email || null,
        input.notes || null,
      ];
      const r = id
        ? await tx.query(
            `UPDATE financing_parties SET name=$2, kind=$3, contact_id=$4, phone=$5, email=$6, notes=$7, updated_at=now() WHERE id=$1 RETURNING id`,
            [id, ...values],
          )
        : await tx.query(
            `INSERT INTO financing_parties (tenant_id, name, kind, contact_id, phone, email, notes, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
            [tenantId, ...values, userId],
          );
      if (!r.rowCount) throw fail('NOT_FOUND', 404, 'Financier not found.');
      const savedId = r.rows[0].id as string;
      await this.log(tx, 'financing_party.saved', 'financing_party', savedId, input.name);
      return { id: savedId };
    });
  }

  /** Everything between the business and one financier, in date order. */
  async partyStatement(tenantId: string, id: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const party = (
        await tx.query(
          `SELECT p.id, p.name, p.kind, p.phone, p.email, p.notes, p.contact_id, c.name AS contact_name
             FROM financing_parties p LEFT JOIN contacts c ON c.id = p.contact_id WHERE p.id = $1`,
          [id],
        )
      ).rows[0];
      if (!party) throw fail('NOT_FOUND', 404, 'Financier not found.');
      const contracts = await this.contractRows(tx, 'WHERE f.party_id = $1', [id]);
      const events = (
        await tx.query(
          `SELECT e.event_date::text AS date, f.contract_no, f.type, f.side, e.kind, e.amount_kobo::text, e.carry_delta::text,
                  e.profit_delta::text, e.reference, e.reverses_id IS NOT NULL AS reversal
             FROM financing_events e JOIN financing_contracts f ON f.id = e.contract_id
            WHERE f.party_id = $1 ORDER BY e.event_date, e.created_at`,
          [id],
        )
      ).rows;
      const qard = (
        await tx.query(
          `SELECT id, loan_no, principal_kobo::text, repaid_kobo::text, waived_kobo::text,
                  (principal_kobo - repaid_kobo - waived_kobo)::text AS owed_kobo, received_date::text, due_date::text, purpose
             FROM qard_received WHERE party_id = $1 ORDER BY received_date`,
          [id],
        )
      ).rows;
      return { party, contracts, events, qard };
    });
  }

  // ------------------------------------------------------------- contracts

  private async contractRows(tx: Tx, where = '', params: unknown[] = []) {
    return (
      await tx.query(
        `SELECT f.id, f.contract_no, f.type, f.side, f.title, f.status, f.party_id, p.name AS party_name, f.project_id, j.name AS project_name,
                f.start_date::text, f.end_date::text, f.amount_kobo::text, f.profit_kobo::text, f.share_bp, f.capital_treatment, f.loss_rule,
                f.terms, f.collateral, f.agreement_status, f.signing_method, f.agreement_ref, f.shariah_approved_by, f.shariah_reference,
                f.close_reason, f.created_by, u.name AS created_by_name, a.name AS approved_by_name, f.approved_at,
                COALESCE(e.carry, 0)::text AS outstanding_kobo, COALESCE(e.asset, 0)::text AS asset_kobo,
                COALESCE(e.profit, 0)::text AS profit_owed_kobo, (f.profit_kobo - COALESCE(e.used, 0))::text AS profit_left_kobo
           FROM financing_contracts f
           JOIN financing_parties p ON p.id = f.party_id
           LEFT JOIN projects j ON j.id = f.project_id
           LEFT JOIN users u ON u.id = f.created_by
           LEFT JOIN users a ON a.id = f.approved_by
           LEFT JOIN LATERAL (SELECT SUM(carry_delta) AS carry, SUM(asset_delta) AS asset, SUM(profit_delta) AS profit, SUM(agreed_used) AS used
                                FROM financing_events WHERE contract_id = f.id) e ON true
          ${where} ORDER BY f.created_at DESC`,
        params,
      )
    ).rows;
  }

  async contracts(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => ({
      contracts: await this.contractRows(tx),
      projects: (await tx.query(`SELECT id, code, name FROM projects ORDER BY name`)).rows,
    }));
  }

  async contract(tenantId: string, id: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const contract = (await this.contractRows(tx, 'WHERE f.id = $1', [id]))[0];
      if (!contract) throw fail('NOT_FOUND', 404, 'Contract not found.');
      const events = (
        await tx.query(
          `SELECT e.id, e.kind, e.amount_kobo::text, e.carry_delta::text, e.asset_delta::text, e.profit_delta::text, e.agreed_used::text,
                  e.event_date::text, e.method, e.reference, e.proof, e.note, e.basis_id, b.basis_no, e.entry_id, e.reverses_id,
                  r.id IS NOT NULL AS reversed, u.name AS by_name
             FROM financing_events e
             LEFT JOIN financing_events r ON r.reverses_id = e.id
             LEFT JOIN profit_bases b ON b.id = e.basis_id
             LEFT JOIN users u ON u.id = e.created_by
            WHERE e.contract_id = $1 ORDER BY e.event_date, e.created_at`,
          [id],
        )
      ).rows;
      const changes = (
        await tx.query(
          `SELECT c.changes, c.reason, c.created_at, u.name AS by_name FROM financing_changes c LEFT JOIN users u ON u.id = c.created_by
            WHERE c.contract_id = $1 ORDER BY c.created_at`,
          [id],
        )
      ).rows;
      // the accounts a person may pick for the events that ask for one
      const accounts = (
        await tx.query(
          `SELECT id, code, name, type FROM accounts WHERE is_active AND NOT is_control AND subtype NOT IN ('header', 'cash', 'bank')
              AND type IN ('asset', 'expense', 'income', 'liability') ORDER BY code`,
        )
      ).rows;
      // whoever owes us or is owed, for the events that settle it
      const contacts = Object.values(financingRule(contract.type, contract.side)!.events).some(
        (e) => [e.dr, e.cr].some((p) => p === 'CUSTOMER' || p === 'SUPPLIER'),
      )
        ? (
            await tx.query(
              `SELECT c.id, c.name, COALESCE(SUM(l.debit - l.credit) FILTER (WHERE m.key = 'AR_CONTROL'), 0)::text AS owes_kobo,
                      COALESCE(SUM(l.credit - l.debit) FILTER (WHERE m.key = 'AP_CONTROL'), 0)::text AS owed_kobo
                 FROM contacts c JOIN journal_lines l ON l.contact_id = c.id
                 JOIN account_mappings m ON m.account_id = l.account_id AND m.key IN ('AR_CONTROL', 'AP_CONTROL')
                GROUP BY c.id, c.name
               HAVING COALESCE(SUM(l.debit - l.credit) FILTER (WHERE m.key = 'AR_CONTROL'), 0) > 0
                   OR COALESCE(SUM(l.credit - l.debit) FILTER (WHERE m.key = 'AP_CONTROL'), 0) > 0
                ORDER BY lower(c.name)`,
            )
          ).rows
        : [];
      return { contract, events, changes, accounts, contacts };
    });
  }

  async create(
    tenantId: string,
    userId: string,
    input: z.infer<typeof createFinancingContractSchema>,
  ) {
    return this.db.forTenant(tenantId, async (tx) => {
      const party = (
        await tx.query(`SELECT name FROM financing_parties WHERE id = $1`, [input.partyId])
      ).rows[0];
      if (!party) throw fail('NOT_FOUND', 404, 'Financier not found.');
      await this.projectExists(tx, input.projectId);
      const rule = financingRule(input.type, input.side)!;
      const no = refNo('IFC');
      const id = randomUUID();
      await tx.query(
        `INSERT INTO financing_contracts (id, tenant_id, contract_no, type, side, party_id, title, project_id, start_date, end_date, amount_kobo,
           profit_kobo, share_bp, capital_treatment, loss_rule, terms, collateral, agreement_status, signing_method, agreement_ref, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::bigint,$12::bigint,$13,$14,$15,$16,$17,$18,$19,$20,$21)`,
        [
          id,
          tenantId,
          no,
          input.type,
          input.side,
          input.partyId,
          input.title,
          input.projectId ?? null,
          input.startDate,
          input.endDate ?? null,
          input.amountKobo,
          input.profitKobo,
          input.shareBp,
          typeof rule.carry === 'object' ? input.capitalTreatment : null,
          input.lossRule || null,
          input.terms || null,
          input.collateral || null,
          input.agreementStatus,
          input.signingMethod ?? null,
          input.agreementRef || null,
          userId,
        ],
      );
      await this.log(
        tx,
        'financing.created',
        'financing_contract',
        id,
        `${no}: ${financingType(input.type).label} with ${party.name}, ${naira(BigInt(input.amountKobo))} agreed`,
      );
      return { id, contractNo: no, status: 'draft' };
    });
  }

  private async projectExists(tx: Tx, id?: string | null) {
    if (id && !(await tx.query(`SELECT 1 FROM projects WHERE id = $1`, [id])).rowCount)
      throw fail('NOT_FOUND', 404, 'Project not found.');
  }

  private async lock(tx: Tx, id: string): Promise<Contract> {
    const c = (
      await tx.query(
        `SELECT f.id, f.contract_no, f.type, f.side, f.title, p.name AS party_name, p.contact_id AS party_contact_id, f.project_id, f.start_date::text, f.amount_kobo::text,
                f.profit_kobo::text, f.share_bp, f.capital_treatment, f.status, f.created_by
           FROM financing_contracts f JOIN financing_parties p ON p.id = f.party_id WHERE f.id = $1 FOR UPDATE OF f`,
        [id],
      )
    ).rows[0] as Contract | undefined;
    if (!c) throw fail('NOT_FOUND', 404, 'Contract not found.');
    return c;
  }
  private async position(tx: Tx, id: string): Promise<Position> {
    const r = (
      await tx.query(
        `SELECT COALESCE(SUM(carry_delta), 0)::text AS carry, COALESCE(SUM(asset_delta), 0)::text AS asset,
                COALESCE(SUM(profit_delta), 0)::text AS profit, COALESCE(SUM(agreed_used), 0)::text AS used
           FROM financing_events WHERE contract_id = $1`,
        [id],
      )
    ).rows[0];
    return {
      carry: BigInt(r.carry),
      asset: BigInt(r.asset),
      profit: BigInt(r.profit),
      used: BigInt(r.used),
    };
  }

  async approve(
    tenantId: string,
    userId: string,
    id: string,
    input: z.infer<typeof approveFinancingContractSchema>,
  ) {
    return this.db.forTenant(tenantId, async (tx) => {
      const c = await this.lock(tx, id);
      if (c.status !== 'draft')
        throw fail('INVALID_STATE', 409, 'Only a draft contract can be approved.');
      await this.secondPerson(tx, c.created_by, userId);
      await tx.query(
        `UPDATE financing_contracts SET status='active', shariah_approved_by=$2, shariah_reference=$3, approved_by=$4, approved_at=now(), updated_at=now() WHERE id=$1`,
        [id, input.shariahApprovedBy, input.shariahReference, userId],
      );
      await this.syncMemoIn(tx, tenantId, userId, id);
      await this.log(
        tx,
        'financing.approved',
        'financing_contract',
        id,
        `${c.contract_no} approved; Shariah approval ${input.shariahReference} by ${input.shariahApprovedBy}`,
      );
      return { status: 'active' };
    });
  }

  /** Changes the terms. The old terms and the reason are kept, and nothing already recorded is altered. */
  async amend(
    tenantId: string,
    userId: string,
    id: string,
    input: z.infer<typeof amendFinancingContractSchema>,
  ) {
    return this.db.forTenant(tenantId, async (tx) => {
      const c = await this.lock(tx, id);
      if (c.status !== 'draft' && c.status !== 'active')
        throw fail('INVALID_STATE', 409, 'This contract is finished and cannot be changed.');
      const rule = financingRule(c.type, c.side)!;
      const pos = await this.position(tx, id);
      const used = await this.agreedSoFar(tx, c, rule);
      if (input.amountKobo && BigInt(input.amountKobo) < used)
        throw fail('VALIDATION_ERROR', 422, `${naira(used)} has already been recorded.`);
      if (input.profitKobo !== undefined) {
        if (!rule.priced)
          throw fail('VALIDATION_ERROR', 422, 'This contract has no fixed profit to change.');
        if (BigInt(input.profitKobo) < pos.used)
          throw fail('VALIDATION_ERROR', 422, `${naira(pos.used)} of profit is already counted.`);
        // once the price is agreed it can fall, never rise: more time is never sold for more money
        if (c.status === 'active' && BigInt(input.profitKobo) > BigInt(c.profit_kobo))
          throw fail('PROFIT_CANNOT_RISE', 422, 'The agreed profit cannot go up after approval.');
      }
      if (input.shareBp !== undefined && !rule.partnership)
        throw fail('VALIDATION_ERROR', 422, 'Only a partnership shares profit.');
      const columns: Array<[string, unknown]> = [
        ['title', input.title],
        ['end_date', input.endDate],
        ['amount_kobo', input.amountKobo],
        ['profit_kobo', input.profitKobo],
        ['share_bp', input.shareBp],
        ['loss_rule', input.lossRule],
        ['terms', input.terms],
        ['collateral', input.collateral],
        ['agreement_status', input.agreementStatus],
        ['signing_method', input.signingMethod],
        ['agreement_ref', input.agreementRef],
      ];
      const set = columns.filter(([, v]) => v !== undefined);
      if (!set.length) throw fail('VALIDATION_ERROR', 400, 'Nothing was changed.');
      const names = set.map(([k]) => k);
      const before = (
        await tx.query(
          `SELECT ${names.map((n) => `${n}::text`).join(', ')} FROM financing_contracts WHERE id=$1`,
          [id],
        )
      ).rows[0];
      await tx.query(
        `UPDATE financing_contracts SET ${names.map((n, i) => `${n}=$${i + 2}`).join(', ')}, updated_at=now() WHERE id=$1`,
        [id, ...set.map(([, v]) => v)],
      );
      const changes = Object.fromEntries(
        set.map(([k, v]) => [k, { from: before[k], to: v === null ? null : String(v) }]),
      );
      await tx.query(
        `INSERT INTO financing_changes (tenant_id, contract_id, changes, reason, created_by) VALUES ($1,$2,$3,$4,$5)`,
        [tenantId, id, JSON.stringify(changes), input.reason, userId],
      );
      await this.log(
        tx,
        'financing.amended',
        'financing_contract',
        id,
        `${c.contract_no} changed (${names.join(', ')}): ${input.reason}`,
      );
      return { changes };
    });
  }

  /** Ends a contract. One with anything still outstanding stays open. */
  async close(tenantId: string, userId: string, id: string, why: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const c = await this.lock(tx, id);
      if (c.status !== 'draft' && c.status !== 'active')
        throw fail('INVALID_STATE', 409, 'This contract is already finished.');
      const p = await this.position(tx, id);
      if (p.carry !== 0n || p.asset !== 0n || p.profit !== 0n)
        throw fail(
          'STILL_OUTSTANDING',
          409,
          'Something is still outstanding on this contract. Settle it first.',
        );
      const status = c.status === 'draft' ? 'cancelled' : 'closed';
      await tx.query(
        `UPDATE financing_contracts SET status=$2, close_reason=$3, closed_at=now(), updated_at=now() WHERE id=$1`,
        [id, status, why],
      );
      await tx.query(
        `UPDATE memorandum_records
            SET status = $2, closed_by = $3, closed_at = now(), close_reason = $4, updated_at = now()
          WHERE id = (SELECT memo_record_id FROM financing_contracts WHERE id = $1)
            AND status = 'open'`,
        [id, status === 'cancelled' ? 'cancelled' : 'cleared', userId, why],
      );
      await this.log(
        tx,
        `financing.${status}`,
        'financing_contract',
        id,
        `${c.contract_no}: ${why}`,
      );
      return { status, by: userId };
    });
  }

  // ------------------------------------------------------------- what happens under a contract

  /** What has been recorded against the agreed amount, less anything reversed. */
  private async agreedSoFar(tx: Tx, c: Contract, rule: FinancingSideRule): Promise<bigint> {
    return this.totalOf(
      tx,
      c.id,
      Object.entries(rule.events)
        .filter(([, e]) => e.withinAgreed)
        .map(([k]) => k),
    );
  }

  /** What these events of a contract come to, less anything reversed. */
  private async totalOf(tx: Tx, contractId: string, kinds: string[]): Promise<bigint> {
    const r = await tx.query(
      `SELECT COALESCE(SUM(CASE WHEN reverses_id IS NULL THEN amount_kobo ELSE -amount_kobo END), 0)::text AS v
         FROM financing_events WHERE contract_id = $1 AND kind = ANY($2::text[])`,
      [contractId, kinds],
    );
    return BigInt(r.rows[0].v);
  }

  /** What a customer owes or a supplier is owed, lowered here without any money moving. */
  private async settles(
    tx: Tx,
    tenantId: string,
    c: Contract,
    rule: FinancingEventRule,
    who: 'CUSTOMER' | 'SUPPLIER',
    picked: string | undefined,
    amount: bigint,
  ): Promise<string> {
    const word = who === 'CUSTOMER' ? 'customer' : 'supplier';
    const contactId = rule.ofParty === who ? c.party_contact_id : picked;
    if (!contactId)
      throw rule.ofParty === who
        ? fail(
            'PARTY_NOT_LINKED',
            422,
            `Link ${c.party_name} to their ${word} record first, so the right balance is lowered.`,
          )
        : fail('CONTACT_REQUIRED', 422, `Choose the ${word}.`);
    await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
      `ar-ap-offset:${tenantId}:${contactId}`,
    ]);
    const name = (await tx.query(`SELECT name FROM contacts WHERE id = $1`, [contactId])).rows[0]
      ?.name as string | undefined;
    if (!name) throw fail('NOT_FOUND', 404, `That ${word} was not found.`);
    const net = BigInt(
      (
        await tx.query(
          `SELECT COALESCE(SUM(l.debit - l.credit), 0)::text AS v FROM journal_lines l JOIN account_mappings m ON m.account_id = l.account_id
            WHERE l.contact_id = $1 AND m.key = $2`,
          [contactId, who === 'CUSTOMER' ? 'AR_CONTROL' : 'AP_CONTROL'],
        )
      ).rows[0].v,
    );
    const open = who === 'CUSTOMER' ? net : -net;
    if (amount > open)
      throw fail(
        'MORE_THAN_OWED',
        422,
        who === 'CUSTOMER'
          ? `${name} owes you ${naira(open > 0n ? open : 0n)}.`
          : `You owe ${name} ${naira(open > 0n ? open : 0n)}.`,
      );
    return contactId;
  }

  /** An account a person picked: one that can be posted to and that no register keeps. */
  private async chosen(tx: Tx, rule: FinancingEventRule, accountId?: string): Promise<Side> {
    if (!accountId)
      throw fail('ACCOUNT_REQUIRED', 422, `Choose the ${rule.choose!.label.toLowerCase()}.`);
    const a = (
      await tx.query(
        `SELECT code, name, type, subtype, is_active, is_control FROM accounts WHERE id = $1`,
        [accountId],
      )
    ).rows[0];
    if (!a) throw fail('NOT_FOUND', 404, 'Account not found.');
    if (!a.is_active || a.subtype === 'header')
      throw fail('ACCOUNT_INACTIVE', 422, `${a.code} ${a.name} cannot be posted to.`);
    if (
      a.is_control ||
      ['cash', 'bank'].includes(a.subtype) ||
      !rule.choose!.types.includes(a.type)
    )
      throw fail(
        'ACCOUNT_NOT_ALLOWED',
        422,
        `${a.code} ${a.name} cannot be used here. Choose another account.`,
      );
    return { accountCode: a.code };
  }

  private async insertEvent(tx: Tx, tenantId: string, userId: string, e: EventRow) {
    await tx.query(
      `INSERT INTO financing_events (id, tenant_id, contract_id, kind, amount_kobo, carry_delta, asset_delta, profit_delta, agreed_used,
         event_date, method, reference, proof, note, basis_id, entry_id, reverses_id, created_by, customer_id, supplier_id)
       VALUES ($1,$2,$3,$4,$5::bigint,$6::bigint,$7::bigint,$8::bigint,$9::bigint,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)`,
      [
        e.id,
        tenantId,
        e.contractId,
        e.kind,
        e.amount.toString(),
        (e.carry ?? 0n).toString(),
        (e.asset ?? 0n).toString(),
        (e.profit ?? 0n).toString(),
        (e.used ?? 0n).toString(),
        e.date,
        e.method ?? null,
        e.reference || null,
        e.proof || null,
        e.note || null,
        e.basisId ?? null,
        e.entryId,
        e.reversesId ?? null,
        userId,
        e.customerId ?? null,
        e.supplierId ?? null,
      ],
    );
  }

  async record(
    tenantId: string,
    userId: string,
    id: string,
    input: z.infer<typeof recordFinancingEventSchema>,
  ) {
    return this.db.forTenant(tenantId, async (tx) => {
      const c = await this.lock(tx, id);
      const type = financingType(c.type);
      const side = financingRule(c.type, c.side)!;
      const rule = side.events[input.kind];
      if (!rule) throw fail('VALIDATION_ERROR', 422, 'That cannot happen under this contract.');
      if (c.status !== 'active')
        throw fail('NOT_APPROVED', 409, 'The contract has to be approved first.');
      if (input.date < c.start_date)
        throw fail('VALIDATION_ERROR', 422, `The contract starts on ${c.start_date}.`);
      const amount = BigInt(input.amountKobo);
      // something carried can turn out to be worth nothing
      if (amount <= 0n && rule.how !== 'sell')
        throw fail('VALIDATION_ERROR', 422, 'Amount must be more than zero');
      if (rule.proof && !input.proof)
        throw fail('PROOF_REQUIRED', 422, `Needed first: ${rule.proof.toLowerCase()}.`);
      const pos = await this.position(tx, id);
      const received = c.side === 'received';

      if (rule.withinAgreed) {
        const left = BigInt(c.amount_kobo) - (await this.agreedSoFar(tx, c, side));
        if (amount > left)
          throw fail(
            'MORE_THAN_AGREED',
            422,
            `Only ${naira(left)} is left of what was agreed. Change the contract first.`,
          );
      }
      if (rule.upTo) {
        const left =
          (await this.totalOf(tx, id, rule.upTo.kinds)) -
          (await this.totalOf(tx, id, [input.kind]));
        if (amount > left)
          throw fail('MORE_THAN_RECORDED', 422, `Only ${naira(left)} ${rule.upTo.what}.`);
      }
      if (!input.confirmDuplicate) {
        const twin = await tx.query(
          `SELECT 1 FROM financing_events e WHERE e.contract_id = $1 AND e.kind = $2 AND e.amount_kobo = $3::bigint AND e.event_date = $4::date
              AND e.reverses_id IS NULL AND NOT EXISTS (SELECT 1 FROM financing_events r WHERE r.reverses_id = e.id)`,
          [id, input.kind, input.amountKobo, input.date],
        );
        if (twin.rowCount)
          throw fail(
            'POSSIBLE_DUPLICATE',
            409,
            'The same amount is already recorded for this day. Is this another one?',
          );
      }

      const settled: { customerId?: string; supplierId?: string } = {};
      const keys = new Set<AccountMappingKey>();
      const own = carryKey(side, c.capital_treatment);
      const to = async (p: PostTo): Promise<Side> => {
        if (p === 'MONEY') return ownMoney(tx, input.method, input.bankAccountId);
        if (p === 'CHOSEN') return this.chosen(tx, rule, input.accountId);
        if (p === 'CUSTOMER' || p === 'SUPPLIER') {
          const contactId = await this.settles(tx, tenantId, c, rule, p, input.contactId, amount);
          settled[p === 'CUSTOMER' ? 'customerId' : 'supplierId'] = contactId;
          return { accountKey: p === 'CUSTOMER' ? 'AR_CONTROL' : 'AP_CONTROL', contactId };
        }
        const key = p === 'CARRY' ? own! : p === 'ASSET' ? side.asset! : p;
        keys.add(key);
        return { accountKey: key };
      };
      const lines: Line[] = [];
      const put = async (p: PostTo, dr: bigint, cr: bigint) => {
        if (dr === cr) return;
        lines.push({ ...(await to(p)), ...(dr > cr ? { debit: dr - cr } : { credit: cr - dr }) });
      };
      const change: Partial<Position> = {};
      const need = (have: bigint, wanted: bigint, what: string) => {
        if (wanted > have) throw fail('MORE_THAN_OUTSTANDING', 422, `Only ${naira(have)} ${what}.`);
      };
      const profitLeft = BigInt(c.profit_kobo) - pos.used;
      let recorded = amount;

      if (rule.how === 'move') {
        if (rule.carry === -1) need(pos.carry, amount, 'is outstanding');
        if (rule.asset === -1) need(pos.asset, amount, 'is held for this contract');
        if (rule.profit === -1) need(pos.profit, amount, 'is due and unpaid');
        if (rule.whole && amount !== pos.asset)
          throw fail('WHOLE_ONLY', 422, `Everything held, ${naira(pos.asset)}, is sold together.`);
        await put(rule.dr!, amount, 0n);
        await put(rule.cr!, 0n, amount);
        change.carry = BigInt(rule.carry ?? 0) * amount;
        change.asset = BigInt(rule.asset ?? 0) * amount;
        change.profit = BigInt(rule.profit ?? 0) * amount;
      } else if (rule.how === 'payment') {
        if (pos.carry <= 0n)
          throw fail('NOTHING_OUTSTANDING', 409, 'Nothing has been delivered or is still owed.');
        need(pos.carry + profitLeft, amount, 'is left to pay');
        const s = splitPayment(amount, pos.carry, profitLeft);
        const profitTo = side.priced!.profitTo;
        if (received) {
          await put('CARRY', s.cost, 0n);
          await put(profitTo, s.profit, 0n);
          await put('MONEY', 0n, amount);
        } else {
          await put('MONEY', amount, 0n);
          await put('CARRY', 0n, s.cost);
          await put(profitTo, 0n, s.profit);
        }
        change.carry = -s.cost;
        change.used = s.profit;
      } else if (rule.how === 'accrue') {
        if (pos.carry <= 0n)
          throw fail('NOTHING_OUTSTANDING', 409, 'No profit is earned before delivery.');
        need(profitLeft, amount, 'of agreed profit is not yet counted');
        const profitTo = side.priced!.profitTo;
        await put(received ? profitTo : 'CARRY', amount, 0n);
        await put(received ? 'CARRY' : profitTo, 0n, amount);
        change.carry = amount;
        change.used = amount;
      } else if (rule.how === 'rebate') {
        // profit not yet counted is simply not asked for; the rest was counted, and is taken back
        const counted = await this.profitCounted(tx, id);
        const fromLeft = amount < profitLeft ? amount : profitLeft;
        const back = amount - fromLeft;
        need(
          profitLeft + (counted < pos.carry ? counted : pos.carry),
          amount,
          'of profit can be given up',
        );
        if (back > 0n) {
          const profitTo = side.priced!.profitTo;
          await put(received ? 'CARRY' : profitTo, back, 0n);
          await put(received ? profitTo : 'CARRY', 0n, back);
        }
        change.carry = -back;
        change.used = fromLeft;
      } else if (rule.how === 'memo') {
        if (rule.asset === -1) need(pos.asset, amount, 'is held as a pledge');
        change.asset = BigInt(rule.asset ?? 0) * amount;
      } else if (rule.how === 'pledge_sale') {
        // what the sale brought is theirs until it settles what they owe; the goods leave at the value they came in at
        if (!input.valueKobo)
          throw fail('VALIDATION_ERROR', 422, 'Say what the goods were valued at when pledged.');
        const value = BigInt(input.valueKobo);
        need(pos.asset, value, 'is held as a pledge');
        await put('MONEY', amount, 0n);
        await put('CARRY', 0n, amount);
        change.carry = amount;
        change.asset = -value;
      } else {
        const value = input.valueKobo ? BigInt(input.valueKobo) : amount;
        const held = rule.asset ? pos.asset : pos.carry;
        need(held, value, 'is held under this contract');
        if (value <= 0n) throw fail('VALIDATION_ERROR', 422, 'Say what was given up.');
        await put('MONEY', amount, 0n);
        await put(rule.asset ? 'ASSET' : 'CARRY', 0n, value);
        if (amount > value) await put('INVESTMENT_INCOME', 0n, amount - value);
        if (amount < value) await put('INVESTMENT_LOSS', value - amount, 0n);
        if (rule.asset) change.asset = -value;
        else change.carry = -value;
        if (amount === 0n) recorded = value;
      }

      const eventId = randomUUID();
      let entryId: string | null = null;
      if (lines.length) {
        entryId = await this.post(tx, tenantId, userId, c, {
          eventId,
          date: input.date,
          memo: `${type.label} ${c.contract_no}, ${c.party_name}: ${rule.label}`,
          journal: rule.journal ?? 'J28',
          lines,
          keys,
          // nothing moved through a bank, so the cash flow statement has nothing to show
          noMoney: rule.how === 'move' && rule.dr !== 'MONEY' && rule.cr !== 'MONEY',
        });
      }
      await this.insertEvent(tx, tenantId, userId, {
        id: eventId,
        contractId: id,
        kind: input.kind,
        amount: recorded,
        ...change,
        date: input.date,
        method:
          rule.how !== 'memo' && (rule.dr === 'MONEY' || rule.cr === 'MONEY' || !rule.dr)
            ? input.method
            : null,
        ...settled,
        reference: input.reference,
        proof: input.proof,
        note: input.note,
        entryId,
      });
      await this.log(
        tx,
        `financing.${input.kind}`,
        'financing_contract',
        id,
        `${c.contract_no}: ${rule.label}, ${naira(recorded)}`,
      );
      const now = await this.position(tx, id);
      return {
        id: eventId,
        entryId,
        outstandingKobo: now.carry.toString(),
        profitOwedKobo: now.profit.toString(),
        profitLeftKobo: (BigInt(c.profit_kobo) - now.used).toString(),
      };
    });
  }

  /** Agreed profit already in the books: what was used, less what was only given up. */
  private async profitCounted(tx: Tx, id: string): Promise<bigint> {
    const r = await tx.query(
      `SELECT COALESCE(SUM(CASE WHEN kind = 'rebate' THEN carry_delta ELSE agreed_used END), 0)::text AS v
         FROM financing_events WHERE contract_id = $1`,
      [id],
    );
    return BigInt(r.rows[0].v);
  }

  private async post(
    tx: Tx,
    tenantId: string,
    userId: string,
    c: Contract,
    e: {
      eventId: string;
      date: string;
      memo: string;
      journal: JournalType;
      lines: Line[];
      keys: Set<AccountMappingKey>;
      noMoney?: boolean;
      source?: string;
    },
  ): Promise<string> {
    const later = [...e.keys].filter((k): k is LaterMapping => k in LATER_MAPPINGS);
    if (later.length) await ensureMapped(tx, tenantId, later);
    const { id } = await this.posting.post(tx, tenantId, {
      entryDate: e.date,
      sourceType: e.source ?? 'financing',
      sourceId: e.eventId,
      journalType: e.journal,
      currency: 'NGN',
      memo: e.memo,
      postedBy: userId,
      lines: e.lines.map((l) => ({
        ...l,
        ...(c.project_id ? { projectId: c.project_id } : {}),
        ...(e.noMoney ? { cashFlow: 'financing' as const } : {}),
      })),
    });
    return id;
  }

  /** Undoes one event with an opposite entry. What came to depend on it has to be undone first. */
  async reverse(
    tenantId: string,
    userId: string,
    eventId: string,
    input: z.infer<typeof reverseFinancingEventSchema>,
  ) {
    return this.db.forTenant(tenantId, async (tx) => {
      const e = (
        await tx.query(`SELECT contract_id, basis_id FROM financing_events WHERE id = $1`, [
          eventId,
        ])
      ).rows[0];
      if (!e) throw fail('NOT_FOUND', 404, 'Entry not found.');
      if (e.basis_id)
        throw fail(
          'REVERSE_THE_BASIS',
          409,
          'This came from a shared profit or loss. Reverse the whole sharing instead.',
        );
      await this.undo(tx, tenantId, userId, eventId, input);
      return { ok: true };
    });
  }

  private async undo(
    tx: Tx,
    tenantId: string,
    userId: string,
    eventId: string,
    input: { date: string; reason: string },
  ) {
    const found = (
      await tx.query(`SELECT contract_id FROM financing_events WHERE id = $1`, [eventId])
    ).rows[0];
    const c = await this.lock(tx, found.contract_id);
    const e = (
      await tx.query(
        `SELECT e.*, e.event_date::text AS day, EXISTS (SELECT 1 FROM financing_events r WHERE r.reverses_id = e.id) AS reversed
           FROM financing_events e WHERE e.id = $1`,
        [eventId],
      )
    ).rows[0];
    if (e.reverses_id || e.reversed)
      throw fail('ALREADY_REVERSED', 409, 'This has already been reversed.');
    if (c.status !== 'active')
      throw fail('INVALID_STATE', 409, 'The contract is finished. Nothing in it can be changed.');
    if (input.date < e.day)
      throw fail('VALIDATION_ERROR', 422, 'It cannot be reversed before it happened.');
    const pos = await this.position(tx, c.id);
    const after = {
      carry: pos.carry - BigInt(e.carry_delta),
      asset: pos.asset - BigInt(e.asset_delta),
      profit: pos.profit - BigInt(e.profit_delta),
      used: pos.used - BigInt(e.agreed_used),
    };
    if (after.carry < 0n || after.asset < 0n || after.profit < 0n || after.used < 0n)
      throw fail(
        'LATER_ENTRIES_DEPEND',
        409,
        'Later entries on this contract depend on this one. Reverse those first.',
      );
    for (const [kind, r] of Object.entries(financingRule(c.type, c.side)!.events))
      if (
        r.upTo?.kinds.includes(e.kind) &&
        (await this.totalOf(tx, c.id, [kind])) >
          (await this.totalOf(tx, c.id, r.upTo.kinds)) - BigInt(e.amount_kobo)
      )
        throw fail('LATER_ENTRIES_DEPEND', 409, `Reverse "${r.label}" first.`);
    const id = randomUUID();
    const entryId = e.entry_id
      ? (
          await this.posting.reverse(tx, tenantId, e.entry_id, {
            entryDate: input.date,
            memo: `${c.contract_no} reversed: ${input.reason}`,
            postedBy: userId,
          })
        ).id
      : null;
    await this.insertEvent(tx, tenantId, userId, {
      id,
      contractId: c.id,
      kind: e.kind,
      amount: BigInt(e.amount_kobo),
      carry: -BigInt(e.carry_delta),
      asset: -BigInt(e.asset_delta),
      profit: -BigInt(e.profit_delta),
      used: -BigInt(e.agreed_used),
      date: input.date,
      method: e.method,
      note: input.reason,
      basisId: e.basis_id,
      customerId: e.customer_id,
      supplierId: e.supplier_id,
      entryId,
      reversesId: eventId,
    });
    await this.log(
      tx,
      'financing.reversed',
      'financing_contract',
      c.id,
      `${c.contract_no}: ${input.reason}`,
    );
  }

  // ------------------------------------------------------------- sharing profit and loss

  /** What the books say was earned, before anything is given to financiers. */
  private async booksResult(tx: Tx, from: string, to: string, projectId?: string | null) {
    const r = await tx.query(
      `SELECT COALESCE(SUM(jl.credit - jl.debit), 0)::text AS v
         FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id JOIN accounts a ON a.id = jl.account_id
         LEFT JOIN journal_entries o ON o.id = je.reversal_of_id
        WHERE a.type IN ('income', 'expense') AND je.entry_date BETWEEN $1::date AND $2::date
          AND COALESCE(o.source_type, je.source_type) NOT IN ('financing_sharing', 'year_end_close')
          AND jl.fund_id IS NULL AND ($3::uuid IS NULL OR jl.project_id = $3::uuid)`,
      [from, to, projectId ?? null],
    );
    return BigInt(r.rows[0].v);
  }

  /** The partnerships a basis covers, and what each one gets. */
  private async shares(
    tx: Tx,
    b: {
      projectId: string | null;
      to: string;
      result: bigint;
      own: bigint;
      businessBears: boolean;
    },
  ) {
    const all = (
      await this.contractRows(
        tx,
        `WHERE f.status = 'active' AND f.side = 'received' AND f.share_bp > 0 AND f.start_date <= $1::date
           AND f.project_id IS NOT DISTINCT FROM $2::uuid`,
        [b.to, b.projectId],
      )
    ).filter((c) => financingRule(c.type, c.side)?.partnership);
    // the capital each one had in on the last day, so giving it back afterwards does not lose them their share
    const held = await tx.query(
      `SELECT e.contract_id, SUM(e.carry_delta)::text AS capital FROM financing_events e
        WHERE e.contract_id = ANY($1::uuid[]) AND e.event_date <= $2::date AND e.reverses_id IS NULL
          AND NOT EXISTS (SELECT 1 FROM financing_events r WHERE r.reverses_id = e.id)
        GROUP BY e.contract_id HAVING SUM(e.carry_delta) > 0`,
      [all.map((c) => c.id), b.to],
    );
    const capital = new Map<string, bigint>(
      held.rows.map((h) => [h.contract_id as string, BigInt(h.capital)]),
    );
    const rows = all.filter((c) => capital.has(c.id));
    const total = rows.reduce((s, c) => s + (c.share_bp as number), 0);
    if (total > 10_000)
      throw fail(
        'SHARES_OVER_100',
        422,
        'The financiers’ shares add up to more than 100% of the profit. Correct the contracts first.',
      );
    const amounts =
      b.result < 0n && b.businessBears
        ? rows.map((c) => ({ id: c.id as string, amount: 0n }))
        : sharePartnership(
            b.result,
            rows.map((c) => ({
              id: c.id as string,
              shareBp: c.share_bp as number,
              capital: capital.get(c.id)!,
            })),
            b.own,
          ).map((s, i) => {
            // a loss never takes more than is still there
            const left = BigInt(rows[i]!.outstanding_kobo);
            return s.amount < -left ? { ...s, amount: -left } : s;
          });
    return rows.map((c, i) => ({
      contractId: c.id as string,
      contractNo: c.contract_no as string,
      partyName: c.party_name as string,
      type: c.type as string,
      shareBp: c.share_bp as number,
      capitalKobo: capital.get(c.id)!.toString(),
      amountKobo: amounts[i]!.amount.toString(),
    }));
  }

  private async noOverlap(
    tx: Tx,
    b: { projectId?: string | null; from: string; to: string; except?: string },
  ) {
    // the whole business includes every project, so the two can never both be shared for the same days
    const r = await tx.query(
      `SELECT basis_no FROM profit_bases WHERE status IN ('pending', 'approved') AND id IS DISTINCT FROM $4::uuid
          AND daterange(from_date, to_date, '[]') && daterange($1::date, $2::date, '[]')
          AND (project_id IS NULL OR $3::uuid IS NULL OR project_id = $3::uuid) LIMIT 1`,
      [b.from, b.to, b.projectId ?? null, b.except ?? null],
    );
    if (r.rowCount)
      throw fail(
        'PROFIT_ALREADY_SHARED',
        409,
        `Some of these days are already covered by ${r.rows[0].basis_no}. The same profit cannot be shared twice.`,
      );
  }

  async preview(tenantId: string, input: z.infer<typeof profitBasisSchema>) {
    return this.db.forTenant(tenantId, async (tx) => {
      const books = await this.booksResult(tx, input.from, input.to, input.projectId);
      return {
        booksKobo: books.toString(),
        shares: await this.shares(tx, {
          projectId: input.projectId ?? null,
          to: input.to,
          result: BigInt(input.resultKobo),
          own: BigInt(input.ownCapitalKobo),
          businessBears: input.businessBearsLoss,
        }),
      };
    });
  }

  async booksProfit(tenantId: string, from: string, to: string, projectId?: string) {
    return this.db.forTenant(tenantId, async (tx) => ({
      booksKobo: (await this.booksResult(tx, from, to, projectId)).toString(),
    }));
  }

  async requestBasis(tenantId: string, userId: string, input: z.infer<typeof profitBasisSchema>) {
    return this.db.forTenant(tenantId, async (tx) => {
      await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`profit-basis:${tenantId}`]);
      await this.projectExists(tx, input.projectId);
      await this.noOverlap(tx, input);
      const books = await this.booksResult(tx, input.from, input.to, input.projectId);
      const result = BigInt(input.resultKobo);
      if (result !== books && !input.note)
        throw fail(
          'EXPLAIN_DIFFERENCE',
          422,
          `The books show ${books < 0n ? '-' : ''}${naira(books < 0n ? -books : books)} for these dates. Explain the difference.`,
        );
      if (result < 0n && input.businessBearsLoss && !input.note)
        throw fail('REASON_REQUIRED', 422, 'Say why the business bears this loss alone.');
      const shares = await this.shares(tx, {
        projectId: input.projectId ?? null,
        to: input.to,
        result,
        own: BigInt(input.ownCapitalKobo),
        businessBears: input.businessBearsLoss,
      });
      if (!shares.length)
        throw fail('NO_PARTNERS', 422, 'No active partnership with capital in it covers this.');
      const id = randomUUID();
      const no = refNo('PSB');
      await tx.query(
        `INSERT INTO profit_bases (id, tenant_id, basis_no, project_id, from_date, to_date, result_kobo, books_kobo, own_capital_kobo, business_bears_loss, note, requested_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7::bigint,$8::bigint,$9::bigint,$10,$11,$12)`,
        [
          id,
          tenantId,
          no,
          input.projectId ?? null,
          input.from,
          input.to,
          input.resultKobo,
          books.toString(),
          input.ownCapitalKobo,
          input.businessBearsLoss,
          input.note || null,
          userId,
        ],
      );
      await this.log(tx, 'profit_basis.requested', 'profit_basis', id, `${no} asked for`);
      return { id, basisNo: no, booksKobo: books.toString(), shares };
    });
  }

  async bases(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const rows = (
        await tx.query(
          `SELECT b.id, b.basis_no, b.project_id, j.name AS project_name, b.from_date::text, b.to_date::text, b.result_kobo::text, b.books_kobo::text,
                  b.own_capital_kobo::text, b.business_bears_loss, b.note, b.status, b.decision_note, b.requested_by, r.name AS requested_by_name, d.name AS decided_by_name
             FROM profit_bases b LEFT JOIN projects j ON j.id = b.project_id LEFT JOIN users r ON r.id = b.requested_by
             LEFT JOIN users d ON d.id = b.decided_by ORDER BY b.to_date DESC, b.created_at DESC`,
        )
      ).rows;
      const given = (
        await tx.query(
          `SELECT e.basis_id, f.contract_no, p.name AS party_name, e.kind, e.amount_kobo::text FROM financing_events e
             JOIN financing_contracts f ON f.id = e.contract_id JOIN financing_parties p ON p.id = f.party_id
            WHERE e.basis_id IS NOT NULL AND e.reverses_id IS NULL`,
        )
      ).rows;
      const bases = [];
      for (const b of rows)
        bases.push({
          ...b,
          given: given.filter((g) => g.basis_id === b.id),
          expected:
            b.status === 'pending'
              ? await this.shares(tx, {
                  projectId: b.project_id,
                  to: b.to_date,
                  result: BigInt(b.result_kobo),
                  own: BigInt(b.own_capital_kobo),
                  businessBears: b.business_bears_loss,
                })
              : [],
        });
      return { bases };
    });
  }

  /** Approving a basis gives each financier their share: profit becomes owed to them, a loss lowers their capital. */
  async decideBasis(
    tenantId: string,
    userId: string,
    id: string,
    input: z.infer<typeof decideProfitBasisSchema>,
  ) {
    return this.db.forTenant(tenantId, async (tx) => {
      const b = await this.lockBasis(tx, id);
      if (b.status !== 'pending') throw fail('INVALID_STATE', 409, 'This was already decided.');
      if (input.decision === 'approved') {
        await this.secondPerson(tx, b.requested_by, userId);
        await this.noOverlap(tx, {
          projectId: b.project_id,
          from: b.from_date,
          to: b.to_date,
          except: id,
        });
        const books = await this.booksResult(tx, b.from_date, b.to_date, b.project_id);
        if (books !== BigInt(b.books_kobo))
          throw fail(
            'BOOKS_CHANGED',
            409,
            'The books for these dates have changed since this was asked for. Reject it and ask again.',
          );
        const result = BigInt(b.result_kobo);
        const shares = await this.shares(tx, {
          projectId: b.project_id,
          to: b.to_date,
          result,
          own: BigInt(b.own_capital_kobo),
          businessBears: b.business_bears_loss,
        });
        for (const s of shares) {
          const amount = BigInt(s.amountKobo);
          if (amount !== 0n)
            await this.give(tx, tenantId, userId, s.contractId, amount, b, input.date ?? b.to_date);
        }
      }
      await tx.query(
        `UPDATE profit_bases SET status=$2, decision_note=$3, decided_by=$4, decided_at=now() WHERE id=$1`,
        [id, input.decision, input.note || null, userId],
      );
      await this.log(
        tx,
        `profit_basis.${input.decision}`,
        'profit_basis',
        id,
        `${b.basis_no} ${input.decision}`,
      );
      return { status: input.decision };
    });
  }

  private async lockBasis(tx: Tx, id: string) {
    const b = (
      await tx.query(
        `SELECT id, basis_no, project_id, from_date::text, to_date::text, result_kobo::text, books_kobo::text, own_capital_kobo::text,
                business_bears_loss, status, requested_by FROM profit_bases WHERE id = $1 FOR UPDATE`,
        [id],
      )
    ).rows[0];
    if (!b) throw fail('NOT_FOUND', 404, 'Profit to share not found.');
    return b;
  }

  private async give(
    tx: Tx,
    tenantId: string,
    userId: string,
    contractId: string,
    amount: bigint,
    b: { id: string; basis_no: string },
    date: string,
  ) {
    const c = await this.lock(tx, contractId);
    const rule = financingRule(c.type, c.side)!;
    const equity = c.capital_treatment === 'equity';
    const cost: AccountMappingKey = equity ? 'PARTNER_DISTRIBUTION' : 'FINANCIER_PROFIT_EXPENSE';
    const profit = amount > 0n;
    const by = profit ? amount : -amount;
    const other = profit ? ('FINANCIER_PROFIT' as const) : carryKey(rule, c.capital_treatment)!;
    const eventId = randomUUID();
    const entryId = await this.post(tx, tenantId, userId, c, {
      eventId,
      date,
      memo: `${b.basis_no}: ${profit ? 'profit' : 'loss'} shared with ${c.party_name} (${c.contract_no})`,
      journal: profit ? 'J29' : 'J30',
      source: 'financing_sharing',
      keys: new Set([cost, other]),
      lines: [
        { accountKey: profit ? cost : other, debit: by },
        { accountKey: profit ? other : cost, credit: by },
      ],
      noMoney: equity,
    });
    await this.insertEvent(tx, tenantId, userId, {
      id: eventId,
      contractId,
      kind: profit ? 'profit_shared' : 'loss_shared',
      amount: by,
      carry: profit ? 0n : -by,
      profit: profit ? by : 0n,
      date,
      basisId: b.id,
      entryId,
    });
  }

  async reverseBasis(
    tenantId: string,
    userId: string,
    id: string,
    input: z.infer<typeof reverseFinancingEventSchema>,
  ) {
    return this.db.forTenant(tenantId, async (tx) => {
      const b = await this.lockBasis(tx, id);
      if (b.status !== 'approved')
        throw fail('INVALID_STATE', 409, 'Only an approved sharing can be reversed.');
      const events = await tx.query(
        `SELECT id FROM financing_events WHERE basis_id = $1 AND reverses_id IS NULL ORDER BY created_at`,
        [id],
      );
      for (const e of events.rows) await this.undo(tx, tenantId, userId, e.id, input);
      await tx.query(
        `UPDATE profit_bases SET status='reversed', decision_note=$2, decided_by=$3, decided_at=now() WHERE id=$1`,
        [id, input.reason, userId],
      );
      await this.log(
        tx,
        'profit_basis.reversed',
        'profit_basis',
        id,
        `${b.basis_no}: ${input.reason}`,
      );
      return { status: 'reversed' };
    });
  }

  // ------------------------------------------------------------- Tier 3B: Instalment Schedules, Hardship/Restructuring & M01/M02 Memo Sync

  private addMonthsIso(iso: string, months: number): string {
    const [y, m, d] = iso.split('-').map(Number);
    const dt = new Date(Date.UTC(y!, m! - 1 + months, d!));
    return dt.toISOString().slice(0, 10);
  }

  private async syncMemoIn(tx: Tx, tenantId: string, userId: string, contractId: string) {
    const row = (
      await tx.query(
        `SELECT c.*, p.name AS party_name
           FROM financing_contracts c
           JOIN financing_parties p ON p.id = c.party_id AND p.tenant_id = c.tenant_id
          WHERE c.id = $1`,
        [contractId],
      )
    ).rows[0];
    if (!row) throw fail('NOT_FOUND', 404, 'Financing contract not found.');
    const registerCode = row.side === 'provided' || row.type === 'kafalah' ? 'M01' : 'M02';
    const totalCommitment = BigInt(row.amount_kobo as string) + BigInt(row.profit_kobo as string);
    const existingMemoId = (row.memo_record_id as string | null) ?? null;
    const recordDate =
      row.start_date instanceof Date
        ? row.start_date.toISOString().slice(0, 10)
        : String(row.start_date).slice(0, 10);
    const maturityDate =
      row.end_date instanceof Date
        ? row.end_date.toISOString().slice(0, 10)
        : row.end_date
          ? String(row.end_date).slice(0, 10)
          : null;

    if (existingMemoId) {
      await tx.query(
        `UPDATE memorandum_records
            SET amount_minor = $2, maturity_date = $3::date, title = $4, updated_at = now()
          WHERE id = $1`,
        [
          existingMemoId,
          totalCommitment.toString(),
          maturityDate,
          `${row.contract_no}: ${row.title}`,
        ],
      );
      return { memoId: existingMemoId, registerCode, amountMinor: totalCommitment.toString() };
    }

    const memoId = randomUUID();
    const ref = `${registerCode}-${row.contract_no}`;
    await tx.query(
      `INSERT INTO memorandum_records
         (id, tenant_id, register_code, reference, title, counterparty, record_date, maturity_date,
          currency, amount_minor, status, notes, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7::date,$8::date,'NGN',$9,'open',$10,$11)
       ON CONFLICT (tenant_id, reference) DO UPDATE SET
         amount_minor = EXCLUDED.amount_minor,
         maturity_date = EXCLUDED.maturity_date,
         updated_at = now()`,
      [
        memoId,
        tenantId,
        registerCode,
        ref,
        `${row.contract_no}: ${row.title}`,
        row.party_name as string,
        recordDate,
        maturityDate,
        totalCommitment.toString(),
        `Auto-synced from ${row.type} (${row.side}) contract ${row.contract_no}`,
        userId,
      ],
    );
    const actual = (
      await tx.query<{ id: string }>(`SELECT id FROM memorandum_records WHERE reference = $1`, [
        ref,
      ])
    ).rows[0]!;
    await tx.query(`UPDATE financing_contracts SET memo_record_id = $2 WHERE id = $1`, [
      contractId,
      actual.id,
    ]);
    return { memoId: actual.id, registerCode, amountMinor: totalCommitment.toString() };
  }

  syncMemo(tenantId: string, userId: string, contractId: string) {
    return this.db.forTenant(tenantId, (tx) => this.syncMemoIn(tx, tenantId, userId, contractId));
  }

  generateSchedule(
    tenantId: string,
    userId: string,
    contractId: string,
    input: z.infer<typeof generateFinancingScheduleSchema>,
  ) {
    const stepMonths =
      input.frequency === 'quarterly'
        ? 3
        : input.frequency === 'semi_annual'
          ? 6
          : input.frequency === 'annual'
            ? 12
            : 1;
    return this.db.forTenant(tenantId, async (tx) => {
      const c = await this.lock(tx, contractId);
      if (c.status === 'closed' || c.status === 'cancelled')
        throw fail(
          'INVALID_STATE',
          409,
          'Cannot generate schedule for a closed or cancelled contract.',
        );

      await tx.query(`DELETE FROM financing_instalments WHERE contract_id = $1 AND paid_kobo = 0`, [
        contractId,
      ]);

      const principal = BigInt(c.amount_kobo);
      const profit = BigInt(c.profit_kobo);
      const n = BigInt(input.instalmentsCount);
      const baseP = principal / n;
      const remP = principal - baseP * n;
      const basePr = profit / n;
      const remPr = profit - basePr * n;

      const created: Array<{
        id: string;
        instalmentNo: number;
        dueDate: string;
        principalKobo: string;
        profitKobo: string;
        totalKobo: string;
      }> = [];

      for (let i = 0; i < input.instalmentsCount; i++) {
        const isLast = i === input.instalmentsCount - 1;
        const pAmt = isLast ? baseP + remP : baseP;
        const prAmt = isLast ? basePr + remPr : basePr;
        const total = pAmt + prAmt;
        const id = randomUUID();
        const dueDate = this.addMonthsIso(input.firstDueDate, i * stepMonths);
        await tx.query(
          `INSERT INTO financing_instalments
             (id, tenant_id, contract_id, instalment_no, due_date, principal_kobo, profit_kobo, total_kobo)
           VALUES ($1,$2,$3,$4,$5::date,$6,$7,$8)`,
          [
            id,
            tenantId,
            contractId,
            i + 1,
            dueDate,
            pAmt.toString(),
            prAmt.toString(),
            total.toString(),
          ],
        );
        created.push({
          id,
          instalmentNo: i + 1,
          dueDate,
          principalKobo: pAmt.toString(),
          profitKobo: prAmt.toString(),
          totalKobo: total.toString(),
        });
      }

      await this.log(
        tx,
        'financing.schedule_generated',
        'financing_contract',
        contractId,
        `${c.contract_no}: ${input.instalmentsCount} ${input.frequency} instalments generated`,
      );
      return { contractId, count: created.length, instalments: created };
    });
  }

  getSchedule(tenantId: string, contractId: string, asOf?: string) {
    const refDate = asOf ?? new Date().toISOString().slice(0, 10);
    return this.db.forTenant(tenantId, async (tx) => {
      const rows = (
        await tx.query(
          `SELECT id, instalment_no, due_date::text AS due_date, principal_kobo::text,
                  profit_kobo::text, total_kobo::text, paid_kobo::text, status, paid_date::text, notes
             FROM financing_instalments
            WHERE contract_id = $1
            ORDER BY instalment_no ASC`,
          [contractId],
        )
      ).rows;

      let overdueTotal = 0n;
      let overdueCount = 0;
      const instalments = rows.map((r) => {
        const total = BigInt(r.total_kobo as string);
        const paid = BigInt(r.paid_kobo as string);
        const remaining = total > paid ? total - paid : 0n;
        const isOverdue =
          remaining > 0n &&
          r.status !== 'deferred' &&
          r.status !== 'restructured' &&
          (r.due_date as string) < refDate;
        if (isOverdue) {
          overdueTotal += remaining;
          overdueCount += 1;
        }
        return {
          id: r.id as string,
          instalmentNo: Number(r.instalment_no),
          dueDate: r.due_date as string,
          principalKobo: r.principal_kobo as string,
          profitKobo: r.profit_kobo as string,
          totalKobo: r.total_kobo as string,
          paidKobo: r.paid_kobo as string,
          remainingKobo: remaining.toString(),
          status: isOverdue ? 'overdue' : (r.status as string),
          paidDate: (r.paid_date as string | null) ?? null,
          notes: (r.notes as string | null) ?? null,
        };
      });

      return {
        contractId,
        asOf: refDate,
        overdueCount,
        overdueTotalKobo: overdueTotal.toString(),
        instalments,
      };
    });
  }

  payInstalment(
    tenantId: string,
    userId: string,
    contractId: string,
    instalmentId: string,
    input: z.infer<typeof payFinancingInstalmentSchema>,
  ) {
    return this.db.forTenant(tenantId, async (tx) => {
      const row = (
        await tx.query(
          `SELECT * FROM financing_instalments WHERE id = $1 AND contract_id = $2 FOR UPDATE`,
          [instalmentId, contractId],
        )
      ).rows[0];
      if (!row) throw fail('NOT_FOUND', 404, 'Instalment not found.');
      const total = BigInt(row.total_kobo as string);
      const alreadyPaid = BigInt(row.paid_kobo as string);
      const pay = BigInt(input.amountKobo);
      if (alreadyPaid + pay > total)
        throw fail('EXCEEDS_INSTALMENT', 422, 'Payment exceeds remaining instalment amount.');
      const newPaid = alreadyPaid + pay;
      const nextStatus = newPaid === total ? 'paid' : 'partially_paid';
      await tx.query(
        `UPDATE financing_instalments
            SET paid_kobo = $2, status = $3, paid_date = $4::date, notes = COALESCE($5, notes), updated_at = now()
          WHERE id = $1`,
        [instalmentId, newPaid.toString(), nextStatus, input.paidDate, input.notes ?? null],
      );
      await this.log(
        tx,
        'financing.instalment_paid',
        'financing_contract',
        contractId,
        `Instalment #${row.instalment_no} paid ${naira(pay)} (${nextStatus})`,
      );
      return { instalmentId, paidKobo: newPaid.toString(), status: nextStatus };
    });
  }

  restructureContract(
    tenantId: string,
    userId: string,
    contractId: string,
    input: z.infer<typeof restructureFinancingSchema>,
  ) {
    return this.db.forTenant(tenantId, async (tx) => {
      const c = await this.lock(tx, contractId);
      if (c.status !== 'active')
        throw fail(
          'INVALID_STATE',
          409,
          'Only active financing contracts can be deferred or restructured.',
        );

      if (input.action === 'hardship_deferral') {
        const months = input.deferMonths ?? 3;
        const openInst = (
          await tx.query(
            `SELECT id, due_date::text AS due_date FROM financing_instalments
              WHERE contract_id = $1 AND status IN ('pending', 'overdue', 'partially_paid', 'deferred')`,
            [contractId],
          )
        ).rows;
        for (const inst of openInst) {
          const shifted = this.addMonthsIso(inst.due_date as string, months);
          await tx.query(
            `UPDATE financing_instalments
                SET due_date = $2::date, status = 'deferred', notes = $3, updated_at = now()
              WHERE id = $1`,
            [inst.id, shifted, `Deferred ${months}mo (zero penalty): ${input.reason}`],
          );
        }
        await tx.query(
          `UPDATE financing_contracts
              SET hardship_status = 'approved_deferral', hardship_reason = $2, updated_at = now()
            WHERE id = $1`,
          [contractId, input.reason],
        );
        await this.log(
          tx,
          'financing.hardship_deferred',
          'financing_contract',
          contractId,
          `${c.contract_no} deferred by ${months} months with zero penalty: ${input.reason}`,
        );
        return {
          contractId,
          action: 'hardship_deferral',
          shiftedCount: openInst.length,
          additionalPenaltyKobo: '0',
        };
      }

      // Full restructuring: re-amortize remaining unpaid principal & remaining agreed profit (never increases profit!)
      const unpaidRows = (
        await tx.query(
          `SELECT id, principal_kobo::text, profit_kobo::text, total_kobo::text, paid_kobo::text
             FROM financing_instalments
            WHERE contract_id = $1 AND status <> 'paid'`,
          [contractId],
        )
      ).rows;
      let remPrincipal = 0n;
      let remProfit = 0n;
      for (const r of unpaidRows) {
        const t = BigInt(r.total_kobo as string);
        const p = BigInt(r.principal_kobo as string);
        const pr = BigInt(r.profit_kobo as string);
        const paid = BigInt(r.paid_kobo as string);
        const rem = t > paid ? t - paid : 0n;
        const pShare = t > 0n ? (rem * p) / t : 0n;
        remPrincipal += pShare;
        remProfit += rem - pShare;
      }
      if (remPrincipal + remProfit <= 0n)
        throw fail('NOTHING_TO_RESTRUCTURE', 409, 'No unpaid balance remains to restructure.');

      await tx.query(
        `DELETE FROM financing_instalments WHERE contract_id = $1 AND status <> 'paid'`,
        [contractId],
      );
      const count = input.newInstalmentsCount ?? Math.max(unpaidRows.length, 6);
      const firstDue = input.newFirstDueDate ?? new Date().toISOString().slice(0, 10);
      const maxNoRow = (
        await tx.query<{ m: number }>(
          `SELECT COALESCE(MAX(instalment_no), 0)::int AS m FROM financing_instalments WHERE contract_id = $1`,
          [contractId],
        )
      ).rows[0]!;
      const startNo = maxNoRow.m;
      const n = BigInt(count);
      const baseP = remPrincipal / n;
      const leftP = remPrincipal - baseP * n;
      const basePr = remProfit / n;
      const leftPr = remProfit - basePr * n;

      for (let i = 0; i < count; i++) {
        const isLast = i === count - 1;
        const pAmt = isLast ? baseP + leftP : baseP;
        const prAmt = isLast ? basePr + leftPr : basePr;
        await tx.query(
          `INSERT INTO financing_instalments
             (id, tenant_id, contract_id, instalment_no, due_date, principal_kobo, profit_kobo, total_kobo, notes)
           VALUES ($1,$2,$3,$4,$5::date,$6,$7,$8,$9)`,
          [
            randomUUID(),
            tenantId,
            contractId,
            startNo + i + 1,
            this.addMonthsIso(firstDue, i),
            pAmt.toString(),
            prAmt.toString(),
            (pAmt + prAmt).toString(),
            `Restructured (zero compounding): ${input.reason}`,
          ],
        );
      }

      await tx.query(
        `UPDATE financing_contracts
            SET hardship_status = 'restructured', hardship_reason = $2, restructured_at = now(), updated_at = now()
          WHERE id = $1`,
        [contractId, input.reason],
      );
      await this.log(
        tx,
        'financing.restructured',
        'financing_contract',
        contractId,
        `${c.contract_no} restructured over ${count} instalments with zero additional profit: ${input.reason}`,
      );
      return {
        contractId,
        action: 'restructure',
        newInstalmentsCount: count,
        remainingTotalKobo: (remPrincipal + remProfit).toString(),
        additionalProfitKobo: '0',
      };
    });
  }
}
