import { randomBytes, randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type {
  decisionSchema,
  groupContactSchema,
  groupEliminationSchema,
  groupJoinSchema,
} from '@barakah/contracts';
import type { z } from 'zod';
import { EntitlementsService } from '../access/entitlements.service.js';
import { assertForeign, rateOn } from '../accounting/fx.js';
import { divideRounded, parseRate } from '../accounting/fx.logic.js';
import { lagosDate, nextNumber } from '../accounting/shared.js';
import { AuditService } from '../audit/audit.service.js';
import { sha256Hex } from '../auth/crypto.js';
import { Clock } from '../common/clock.js';
import { DomainError } from '../common/domain-error.js';
import { DbService, type Tx } from '../db/db.service.js';
import { membersWithPermission } from '../notifications/recipients.js';
import {
  type Acc,
  addDays,
  balanceRows,
  layoutOf,
  profitRows,
  type Row,
  type Special,
} from './statement-rows.js';
import { rowDoc, rowJson, StatementsService } from './statements.service.js';
import type { TableDoc } from './table-doc.js';

const fail = (code: string, status: number, msg: string) => new DomainError(code, status, msg);
interface Actor {
  tenantId: string;
  userId: string;
  roleKey?: string;
  branchScope?: 'all' | string[] | null;
}
interface Company {
  id: string;
  name: string;
  ownershipBp: number;
  /** when the share was bought: an associate's results count from then */
  ownedFrom: string | null;
}
export type Bare = Omit<Acc, 'net'>;
/** What one company adds: each account's debits less credits, and what it did with the others in the group. */
interface Part {
  accounts: Bare[];
  net: Map<string, bigint>;
  /** balances with, and income and costs from, another company of the group: company, account, net */
  between: Array<{ company: string; account: string; net: bigint }>;
  special: Special;
}
type Dated = Array<{ date: string; lines: EliminationLine[] }>;
export interface EliminationLine {
  companyId: string;
  company: string;
  accountId: string;
  account: Bare;
  debit: string;
  credit: string;
}

const DAYS = 7;
const CODE = /^([0-9a-f-]{36})\.([A-Za-z0-9_-]{32})$/;
const DIFFERENCE: Bare = {
  id: 'group-difference',
  code: '',
  name: 'Differences between the companies, to look into',
  type: 'asset',
  subtype: 'current_asset',
};
const INTERNAL_COST: Bare = {
  id: 'group-cost',
  code: '',
  name: 'Goods bought from each other',
  type: 'expense',
  subtype: 'cogs',
};
const BOUGHT_EQUITY: Bare = {
  id: 'group-equity-bought',
  code: '',
  name: 'Equity the companies had when they were bought',
  type: 'equity',
  subtype: 'capital',
};
const UPLIFT: Bare = {
  id: 'group-uplift',
  code: '',
  name: 'Fair value above the books of companies bought',
  type: 'asset',
  subtype: 'intangible_asset',
};
const BARGAIN: Bare = {
  id: 'group-bargain',
  code: '',
  name: 'Gain on buying a company for less than it was worth',
  type: 'income',
  subtype: 'other_income',
};
const GOODWILL: Bare = {
  id: 'group-goodwill',
  code: '1604',
  name: 'Recognised goodwill',
  type: 'asset',
  subtype: 'intangible_asset',
};
const OTHER_OWNERS: Bare = {
  id: 'group-nci',
  code: '3116',
  name: 'Non-controlling interests',
  type: 'equity',
  subtype: 'capital',
};
const ASSOCIATE_PROFIT: Bare = {
  id: 'group-associate-profit',
  code: '',
  name: 'Share of the profit of associates',
  type: 'income',
  subtype: 'associates',
};
const ASSOCIATE_VALUE: Bare = {
  id: 'group-associate-value',
  code: '1905',
  name: 'Equity-method investments',
  type: 'asset',
  subtype: 'investment',
};
const TRANSLATION: Bare = {
  id: 'group-translation',
  code: '3113',
  name: 'Foreign operation translation reserve',
  type: 'equity',
  subtype: 'reserve',
};
const EARNED: Bare = {
  id: 'group-earned',
  code: '',
  name: 'Results so far',
  type: 'income',
  subtype: 'revenue',
};
const PROFIT = (a: Bare) => a.type === 'income' || a.type === 'expense';

/**
 * Statements for a company and the ones it controls. Each company keeps its own books and has to agree first; their
 * figures are read one company at a time, and what they owe or sold each other is taken out only here.
 */
@Injectable()
export class GroupsService {
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(StatementsService) private readonly statements: StatementsService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(Clock) private readonly clock: Clock,
    @Inject(EntitlementsService) private readonly entitlements: EntitlementsService,
  ) {}
  private log(tx: Tx, action: string, id: string, summary: string) {
    return this.audit.record(tx, {
      module: 'accounting',
      action,
      category: 'financial',
      entityType: 'company_group',
      entityId: id,
      summary,
    });
  }
  /** Another company's figures are whole, so someone limited to some branches cannot see them. */
  private assertWhole(a: Actor) {
    if (Array.isArray(a.branchScope) && a.branchScope.length)
      throw fail('BRANCH_LIMITED', 403, 'Only someone who sees every branch can open this');
  }

  private async links(tx: Tx) {
    return (
      await tx.query(
        `SELECT *, COALESCE(owned_from, created_at::date)::text AS since FROM group_links WHERE ended_at IS NULL ORDER BY child_name`,
      )
    ).rows;
  }
  private async companies(tenantId: string): Promise<Company[]> {
    return this.db.forTenant(tenantId, async (tx) => {
      const me = (await tx.query(`SELECT name FROM tenants LIMIT 1`)).rows[0].name as string;
      const own = (await this.links(tx)).filter((l) => l.parent_id === tenantId);
      return [
        { id: tenantId, name: me, ownershipBp: 10_000, ownedFrom: null },
        ...own.map((l) => ({
          id: l.child_id as string,
          name: l.child_name as string,
          ownershipBp: l.ownership_bp as number,
          ownedFrom: l.since as string,
        })),
      ];
    });
  }

  // ------------------------------------------------------------------ who is in the group

  async overview(a: Actor) {
    this.assertWhole(a);
    const companies = await this.companies(a.tenantId);
    return this.db.forTenant(a.tenantId, async (tx) => {
      const links = await this.links(tx);
      const parent = links.find((l) => l.child_id === a.tenantId);
      const contacts = await tx.query(
        `SELECT g.contact_id, c.name, g.company_id FROM group_contacts g JOIN contacts c ON c.id = g.contact_id ORDER BY c.name`,
      );
      const known = new Map<string, string>([
        ...companies.map((c) => [c.id, c.name] as const),
        ...(parent ? [[parent.parent_id, parent.parent_name] as const] : []),
      ]);
      return {
        /** the company whose statements include this one */
        parent: parent
          ? {
              linkId: parent.id as string,
              name: parent.parent_name as string,
              since: parent.created_at as Date,
            }
          : null,
        companies: companies.map((c) => ({
          ...c,
          linkId: (links.find((l) => l.child_id === c.id && l.parent_id === a.tenantId)?.id ??
            null) as string | null,
        })),
        /** the companies a contact here can stand for */
        others: [...known].filter(([id]) => id !== a.tenantId).map(([id, name]) => ({ id, name })),
        contacts: contacts.rows.map((c) => ({
          contactId: c.contact_id as string,
          contact: c.name as string,
          companyId: c.company_id as string,
          company: known.get(c.company_id) ?? 'A company that left the group',
        })),
        eliminations: await this.eliminations(tx),
      };
    });
  }

  /** The owner of a company lets another one include its figures. The code is shown once. */
  async makeCode(a: Actor) {
    if (a.roleKey !== 'owner')
      throw fail('OWNER_ONLY', 403, 'Only the owner can share this company’s figures');
    const secret = randomBytes(24).toString('base64url');
    const expiresAt = new Date(this.clock.now().getTime() + DAYS * 86_400_000);
    await this.db.forTenant(a.tenantId, async (tx) => {
      const id = randomUUID();
      await tx.query(
        `INSERT INTO group_codes (id, tenant_id, code_hash, expires_at, created_by) VALUES ($1,$2,$3,$4,$5)`,
        [id, a.tenantId, sha256Hex(secret), expiresAt.toISOString(), a.userId],
      );
      await this.log(tx, 'group_code_made', id, 'A code to share this company’s figures was made');
    });
    return { code: `${a.tenantId}.${secret}`, expiresAt: expiresAt.toISOString() };
  }

  async join(a: Actor, i: z.infer<typeof groupJoinSchema>) {
    this.assertWhole(a);
    const m = CODE.exec(i.code);
    const bad = () => fail('INVALID_CODE', 404, 'That code is wrong, already used or too old');
    if (!m) throw bad();
    if (i.ownedFrom && i.ownedFrom > lagosDate(this.clock.now()))
      throw fail('DATE_IN_FUTURE', 422, 'Choose today or an earlier date');
    const [, childId, secret] = m as unknown as [string, string, string];
    if (childId === a.tenantId)
      throw fail('SAME_COMPANY', 422, 'That code is for this company itself');
    const me = await this.db.forTenant(a.tenantId, async (tx) => {
      if ((await this.links(tx)).some((l) => l.child_id === a.tenantId))
        throw fail(
          'ALREADY_IN_A_GROUP',
          409,
          'This company is part of another group. Add the company there',
        );
      return (await tx.query(`SELECT name FROM tenants LIMIT 1`)).rows[0].name as string;
    });
    await this.db.forTenant(childId, async (tx) => {
      const code = (
        await tx.query(
          `SELECT id, created_by FROM group_codes WHERE code_hash=$1 AND used_at IS NULL AND expires_at > $2 FOR UPDATE`,
          [sha256Hex(secret), this.clock.now().toISOString()],
        )
      ).rows[0];
      if (!code) throw bad();
      const links = await this.links(tx);
      if (links.some((l) => l.child_id === childId))
        throw fail('HAS_A_PARENT', 409, 'That company is already in a group');
      if (links.some((l) => l.parent_id === childId))
        throw fail('IS_A_PARENT', 409, 'That company has a group of its own');
      const name = (await tx.query(`SELECT name FROM tenants LIMIT 1`)).rows[0].name as string;
      const id = randomUUID();
      await tx.query(
        `INSERT INTO group_links (id, parent_id, child_id, parent_name, child_name, ownership_bp, agreed_by, owned_from) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [
          id,
          a.tenantId,
          childId,
          me,
          name,
          i.ownershipBp,
          code.created_by,
          i.ownedFrom ?? lagosDate(this.clock.now()),
        ],
      );
      await tx.query(`UPDATE group_codes SET used_at=$2 WHERE id=$1`, [
        code.id,
        this.clock.now().toISOString(),
      ]);
      await this.log(tx, 'group_joined', id, `${me} can now include this company’s figures`);
    });
    return this.overview(a);
  }

  /** Either side can end it; from then on the figures are no longer read. */
  async leave(a: Actor, linkId: string) {
    await this.db.forTenant(a.tenantId, async (tx) => {
      const l = (
        await tx.query(
          `UPDATE group_links SET ended_at=$2 WHERE id=$1 AND ended_at IS NULL RETURNING parent_id, parent_name, child_name`,
          [linkId, this.clock.now().toISOString()],
        )
      ).rows[0];
      if (!l) throw fail('NOT_FOUND', 404, 'That company was not found in the group');
      await this.log(
        tx,
        'group_left',
        linkId,
        `${l.child_name} left the group of ${l.parent_name}`,
      );
    });
    return this.overview(a);
  }

  async setContact(a: Actor, i: z.infer<typeof groupContactSchema>) {
    const { others } = await this.overview(a);
    if (i.companyId && !others.some((o) => o.id === i.companyId))
      throw fail('COMPANY_NOT_FOUND', 404, 'That company is not in the group');
    await this.db.forTenant(a.tenantId, async (tx) => {
      const c = (await tx.query(`SELECT name FROM contacts WHERE id=$1`, [i.contactId])).rows[0];
      if (!c) throw fail('CONTACT_NOT_FOUND', 404, 'Contact not found');
      if (i.companyId)
        await tx.query(
          `INSERT INTO group_contacts (tenant_id, contact_id, company_id) VALUES ($1,$2,$3) ON CONFLICT (tenant_id, contact_id) DO UPDATE SET company_id=$3`,
          [a.tenantId, i.contactId, i.companyId],
        );
      else await tx.query(`DELETE FROM group_contacts WHERE contact_id=$1`, [i.contactId]);
      await this.log(
        tx,
        'group_contact_set',
        i.contactId,
        i.companyId ? `${c.name} is a company of the group` : `${c.name} is not in the group`,
      );
    });
    return this.overview(a);
  }

  // ------------------------------------------------------------------ taking amounts out by hand

  private async eliminations(tx: Tx, id?: string) {
    const r = await tx.query(
      `SELECT e.*, e.entry_date::text AS d, u.name AS asked FROM group_eliminations e LEFT JOIN users u ON u.id = e.requested_by
        WHERE $1::uuid IS NULL OR e.id = $1 ORDER BY e.entry_date DESC, e.created_at DESC LIMIT 200`,
      [id ?? null],
    );
    return r.rows.map((e) => ({
      id: e.id as string,
      number: e.number as string,
      date: e.d as string,
      reason: e.reason as string,
      status: e.status as 'requested' | 'approved' | 'rejected' | 'reversed',
      requestedBy: e.asked as string | null,
      note: e.note as string | null,
      lines: e.lines as EliminationLine[],
    }));
  }

  /** The accounts of every company, to choose from. */
  async accounts(a: Actor) {
    this.assertWhole(a);
    const out = [];
    for (const c of await this.companies(a.tenantId))
      out.push({
        companyId: c.id,
        company: c.name,
        accounts: await this.db.forTenant(c.id, (tx) => this.statements.accounts(tx)),
      });
    return { companies: out };
  }

  async ask(a: Actor, i: z.infer<typeof groupEliminationSchema>) {
    if (i.date > lagosDate(this.clock.now()))
      throw fail('DATE_IN_FUTURE', 422, 'Choose today or an earlier date');
    const { companies } = await this.accounts(a);
    const lines = i.lines.map((l): EliminationLine => {
      const c = companies.find((x) => x.companyId === l.companyId);
      const account = c?.accounts.find((x) => x.id === l.accountId);
      if (!c || !account) throw fail('ACCOUNT_NOT_FOUND', 404, 'One of the accounts was not found');
      return { ...l, company: c.company, account };
    });
    return this.db.forTenant(a.tenantId, async (tx) => {
      const id = randomUUID();
      const number = await nextNumber(tx, a.tenantId, 'group_elimination', 'ELM-');
      await tx.query(
        `INSERT INTO group_eliminations (id, tenant_id, number, entry_date, reason, lines, status, requested_by) VALUES ($1,$2,$3,$4,$5,$6,'requested',$7)`,
        [id, a.tenantId, number, i.date, i.reason, JSON.stringify(lines), a.userId],
      );
      await this.log(
        tx,
        'group_elimination_asked',
        id,
        `${number} waits for approval: ${i.reason}`,
      );
      return (await this.eliminations(tx, id))[0]!;
    });
  }

  async decide(a: Actor, id: string, i: z.infer<typeof decisionSchema>) {
    const ok = i.decision === 'approved';
    return this.db.forTenant(a.tenantId, async (tx) => {
      const e = (await tx.query(`SELECT * FROM group_eliminations WHERE id=$1 FOR UPDATE`, [id]))
        .rows[0];
      if (!e) throw fail('NOT_FOUND', 404, 'Not found');
      if (e.status !== 'requested') throw fail('NOT_WAITING', 409, `${e.number} is not waiting`);
      if (
        ok &&
        e.requested_by === a.userId &&
        (await membersWithPermission(tx, 'accounting:period:approve')).some(
          (m) => m.userId !== a.userId,
        )
      )
        throw fail('SAME_PERSON', 403, 'Someone else has to approve what you asked for');
      await tx.query(
        `UPDATE group_eliminations SET status=$2, decided_by=$3, decided_at=$4, note=$5 WHERE id=$1`,
        [id, i.decision, a.userId, this.clock.now().toISOString(), i.note ?? null],
      );
      await this.log(tx, `group_elimination_${i.decision}`, id, `${e.number} ${i.decision}`);
      return (await this.eliminations(tx, id))[0]!;
    });
  }
  async reverse(a: Actor, id: string, reason: string) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const e = (
        await tx.query(
          `UPDATE group_eliminations SET status='reversed', note=$2 WHERE id=$1 AND status='approved' RETURNING number`,
          [id, reason],
        )
      ).rows[0];
      if (!e) throw fail('NOT_APPROVED', 409, 'Only one that counts now can be taken away');
      await this.log(tx, 'group_elimination_reversed', id, `${e.number} taken away: ${reason}`);
      return (await this.eliminations(tx, id))[0]!;
    });
  }

  // ------------------------------------------------------------------ companies the group bought

  /**
   * What the main company paid for another is replaced by what it got: the other's own equity on that day goes, the
   * other owners' share and any goodwill come in. This happens only here; neither company's books change.
   */
  private async acquisitions(tx: Tx, companies: Company[], to: string) {
    const rows = (
      await tx.query(
        `SELECT *, acquisition_date::text AS d FROM group_acquisitions WHERE company_id IS NOT NULL AND acquisition_date <= $1::date`,
        [to],
      )
    ).rows.filter((q) => companies.some((c) => c.id === q.company_id));
    if (!rows.length) return { entries: [], outside: 0n };
    const own = new Map((await this.statements.accounts(tx)).map((x) => [x.id, x]));
    let outside = 0n;
    const entries = rows.map((q) => {
      const company = companies.find((c) => c.id === q.company_id)!;
      const [paid, others, worth, uplift, goodwill, bargain] = [
        q.consideration_kobo,
        q.nci_kobo,
        q.net_assets_fv_kobo,
        q.fair_value_uplift_kobo,
        q.goodwill_kobo,
        q.bargain_purchase_kobo,
      ].map((v) => BigInt(v)) as [bigint, bigint, bigint, bigint, bigint, bigint];
      // the other owners' share of the books is worked out from the balances; this is what their stake was above that
      outside += others - ((worth - uplift) * BigInt(10_000 - company.ownershipBp)) / 10_000n;
      const line = (account: Bare, net: bigint): EliminationLine => ({
        companyId: company.id,
        company: company.name,
        accountId: account.id,
        account,
        debit: (net > 0n ? net : 0n).toString(),
        credit: (net < 0n ? -net : 0n).toString(),
      });
      return {
        date: q.d as string,
        lines: [
          line(GOODWILL, goodwill),
          line(UPLIFT, uplift),
          line(BOUGHT_EQUITY, worth - uplift),
          line(OTHER_OWNERS, -others),
          line(own.get(q.investment_account_id as string)!, -paid),
          line(BARGAIN, -bargain),
        ],
      };
    });
    return { entries, outside };
  }

  // ------------------------------------------------------------------ the statements

  private async read(company: Company, from: string | null, to: string): Promise<Part> {
    return this.db.forTenant(company.id, async (tx) => {
      const sums = await this.statements.sums(
        tx,
        {},
        from,
        to,
        from ? `je.source_type <> 'year_end_close'` : 'true',
      );
      // Balances follow the line's own contact. Income and costs carry none, so they follow their entry's.
      const between = await tx.query(
        `SELECT g.company_id, jl.account_id, SUM(jl.debit - jl.credit) AS net
             FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id JOIN accounts a ON a.id = jl.account_id
             JOIN group_contacts g ON g.contact_id = CASE WHEN a.type IN ('income', 'expense')
                  THEN COALESCE(jl.contact_id, (SELECT MIN(x.contact_id::text)::uuid FROM journal_lines x WHERE x.entry_id = je.id AND x.contact_id IS NOT NULL))
                  ELSE jl.contact_id END
            WHERE ($1::date IS NULL OR je.entry_date >= $1::date) AND je.entry_date <= $2::date AND je.source_type <> 'year_end_close'
              -- what the seller's own goods cost came from outside the group
              AND NOT (a.type = 'expense' AND EXISTS (
                    SELECT 1 FROM journal_lines y JOIN accounts b ON b.id = y.account_id WHERE y.entry_id = je.id AND b.type = 'income'))
            GROUP BY 1, 2`,
        [from, to],
      );
      return {
        accounts: await this.statements.accounts(tx),
        net: new Map([...sums].map(([id, v]) => [id, v.d - v.c])),
        between: between.rows.map((r) => ({
          company: r.company_id as string,
          account: r.account_id as string,
          net: BigInt(r.net),
        })),
        special: await this.statements.special(tx),
      };
    });
  }

  /** One column for each company, one for what is taken out, and one for the group. */
  private combine(
    companies: Company[],
    parts: Part[],
    byHand: EliminationLine[],
    keep: (a: Bare) => boolean,
  ) {
    const n = companies.length;
    const rows = new Map<string, Acc>();
    const special = { investing: new Set<string>(), quasiEquity: new Set<string>() };
    const put = (a: Bare, col: number, v: bigint) => {
      if (v === 0n) return;
      const key = `${a.code}|${a.type}|${a.subtype}|${a.term ?? ''}|${a.name.toLowerCase()}`;
      const row = rows.get(key) ?? {
        ...a,
        id: key,
        net: Array.from({ length: n + 2 }, () => 0n),
      };
      row.net[col]! += v;
      row.net[n + 1]! += v;
      rows.set(key, row);
      for (const k of ['investing', 'quasiEquity'] as const)
        if (parts.some((p) => p.special[k].has(a.id))) special[k].add(key);
    };
    const pairs = new Map<string, { a: number; b: number; balance: bigint; result: bigint }>();
    parts.forEach((p, i) => {
      const of = new Map(p.accounts.map((x) => [x.id, x]));
      for (const [id, v] of p.net) if (keep(of.get(id)!)) put(of.get(id)!, i, v);
      for (const x of p.between) {
        const j = companies.findIndex((c) => c.id === x.company);
        const account = of.get(x.account)!;
        // someone who is no longer in the group is an outsider again
        if (j < 0 || !keep(account)) continue;
        put(account, n, -x.net);
        const key = [i, j].sort((s, t) => s - t).join(':');
        const pair = pairs.get(key) ?? {
          a: Math.min(i, j),
          b: Math.max(i, j),
          balance: 0n,
          result: 0n,
        };
        if (PROFIT(account)) pair.result += x.net;
        else pair.balance += x.net;
        pairs.set(key, pair);
      }
    });
    for (const p of pairs.values()) {
      put(DIFFERENCE, n, p.balance);
      put(INTERNAL_COST, n, p.result);
    }
    for (const l of byHand)
      if (keep(l.account)) put(l.account, n, BigInt(l.debit) - BigInt(l.credit));
    return {
      accounts: [...rows.values()],
      special,
      differences: [...pairs.values()]
        .filter((p) => p.balance !== 0n)
        .map((p) => ({
          companies: [companies[p.a]!.name, companies[p.b]!.name],
          amount: p.balance.toString(),
        })),
      internalGoods: [...pairs.values()].reduce((s, p) => s - p.result, 0n),
    };
  }

  /**
   * A company owned in part is not added line by line. Its owner's share of what it made since the share was bought is
   * added to profit and to the investment; what it paid out comes off the investment, being that profit received.
   */
  private async associateLines(
    owner: Company,
    associates: Company[],
    from: string | null,
    to: string,
  ) {
    const shares: Array<{ company: Company; profit: bigint; share: bigint; dividends: bigint }> =
      [];
    for (const c of associates) {
      const start = from && from > c.ownedFrom! ? from : c.ownedFrom!;
      let profit = 0n;
      if (start <= to) {
        const part = await this.read(c, start, to);
        const of = new Map(part.accounts.map((x) => [x.id, x]));
        for (const [id, v] of part.net) if (PROFIT(of.get(id)!)) profit -= v;
      }
      shares.push({
        company: c,
        profit,
        share: (profit * BigInt(c.ownershipBp)) / 10_000n,
        dividends: 0n,
      });
    }
    const lines: EliminationLine[] = [];
    const line = (c: Company, account: Bare, net: bigint) => {
      if (net !== 0n)
        lines.push({
          companyId: c.id,
          company: c.name,
          accountId: account.id,
          account,
          debit: (net > 0n ? net : 0n).toString(),
          credit: (net < 0n ? -net : 0n).toString(),
        });
    };
    if (shares.length) {
      const mine = await this.read(owner, from, to);
      const of = new Map(mine.accounts.map((x) => [x.id, x]));
      for (const x of shares) {
        line(x.company, ASSOCIATE_PROFIT, -x.share);
        for (const b of mine.between) {
          const account = of.get(b.account)!;
          if (b.company !== x.company.id || account.subtype !== 'other_income') continue;
          line(x.company, account, -b.net);
          x.dividends -= b.net;
        }
        line(x.company, ASSOCIATE_VALUE, x.share - x.dividends);
      }
    }
    return { shares, lines };
  }

  /** The rates to show the statements in another currency: given, or from the ones saved. */
  private async rates(
    tx: Tx,
    q: { currency?: string; closing?: string; average?: string; opening?: string },
    yearStart: string,
    span: { from: string; to: string },
  ) {
    const currency = q.currency && q.currency !== 'NGN' ? q.currency : null;
    if (!currency) return null;
    await assertForeign(tx, this.entitlements, currency);
    const closing = await rateOn(tx, currency, span.to, q.closing);
    const opening = await rateOn(tx, currency, addDays(yearStart, -1), q.opening);
    let average = q.average;
    if (!average) {
      const saved = (
        await tx.query(
          `SELECT round(avg(rate_to_ngn), 8)::text AS r FROM currency_rates WHERE currency_code=$1 AND effective_date BETWEEN $2::date AND $3::date`,
          [currency, span.from, span.to],
        )
      ).rows[0].r as string | null;
      average =
        saved ??
        (
          await tx.query(`SELECT round(($1::numeric + $2::numeric) / 2, 8)::text AS r`, [
            opening,
            closing,
          ])
        ).rows[0].r;
    }
    return {
      currency,
      closing,
      opening,
      average: await rateOn(tx, currency, span.to, average as string),
    };
  }

  async combined(
    a: Actor,
    q: {
      from?: string;
      to?: string;
      currency?: string;
      closing?: string;
      average?: string;
      opening?: string;
    },
  ) {
    this.assertWhole(a);
    const allLinked = await this.companies(a.tenantId);
    const companies = allLinked.filter((c) => c.ownershipBp > 5000);
    const associateLinks = allLinked.filter((c) => c.ownershipBp >= 2000 && c.ownershipBp <= 5000);
    if (companies.length < 2 && associateLinks.length === 0 && (q.currency ?? 'NGN') === 'NGN')
      throw fail('NO_COMPANIES', 409, 'Add another company to the group first');
    const { span, yearStart, byHand, bought, layout, rates, framework } = await this.db.forTenant(
      a.tenantId,
      async (tx) => {
        const co = await this.statements.company(tx);
        const range = this.statements.range(q, co.fyStart);
        const start = this.statements.range({ to: range.to }, co.fyStart).from;
        return {
          span: range,
          yearStart: start,
          layout: layoutOf(co.framework),
          framework: co.framework,
          rates: await this.rates(tx, q, start, range),
          byHand: (await this.eliminations(tx)).filter(
            (e) => e.status === 'approved' && e.date <= range.to,
          ),
          bought: await this.acquisitions(tx, companies, range.to),
        };
      },
    );
    const each = (from: string | null) =>
      companies.reduce<Promise<Part[]>>(
        async (all, c) => [...(await all), await this.read(c, from, span.to)],
        Promise.resolve([]),
      );
    const dated: Dated = [...byHand, ...bought.entries];
    const share = (from: string | null) =>
      this.associateLines(companies[0]!, associateLinks, from, span.to);
    const associated = await share(span.from);
    const associatedYear = span.from === yearStart ? associated : await share(yearStart);
    const associatedAll = await share(null);
    const lines = (from: string | null, more: EliminationLine[]) => [
      ...dated.filter((e) => !from || e.date >= from).flatMap((e) => e.lines),
      ...more,
    ];
    const n = companies.length;
    const labels = [...companies.map((c) => c.name), 'Taken out', 'Group'];

    /** An amount at a rate. The group is the sum of its companies, so rounding never leaves the columns apart. */
    const at = (xs: bigint[], rate: string) => {
      const scale = parseRate(rate);
      const out = xs.slice(0, n + 1).map((x) => divideRounded(x * 100_000_000n, scale));
      return [...out, out.reduce((s, x) => s + x, 0n)];
    };
    const pl = this.combine(
      companies,
      await each(span.from),
      lines(span.from, associated.lines),
      PROFIT,
    );
    const profit = profitRows(
      rates ? pl.accounts.map((x) => ({ ...x, net: at(x.net, rates.average) })) : pl.accounts,
      n + 2,
      { layout, special: pl.special },
    );
    // This year's profit is worked out with the balances, so what was sold inside the group nets to nothing in both.
    const year = this.combine(
      companies,
      await each(yearStart),
      lines(yearStart, associatedYear.lines),
      PROFIT,
    );
    const madeThisYear = Array.from({ length: n + 2 }, (_, i) =>
      year.accounts.reduce((s, x) => s - x.net[i]!, 0n),
    );
    const bs = this.combine(
      companies,
      await each(null),
      lines(null, associatedAll.lines),
      () => true,
    );
    let position = bs.accounts;
    let thisYear = madeThisYear;
    let translation: bigint[] | null = null;
    if (rates) {
      // what is owned and owed at the last day's rate, this year's profit at the average, and what was there before at
      // the rate the year opened with. The gap those rates leave is the translation reserve
      const cols = Array.from({ length: n + 2 }, (_, i) => i);
      const net = (keep: (x: Acc) => boolean, xs = bs.accounts) =>
        cols.map((i) => xs.filter(keep).reduce((s, x) => s + x.net[i]!, 0n));
      const earlier = net(PROFIT).map((x, i) => x + madeThisYear[i]!);
      thisYear = at(madeThisYear, rates.average);
      const before = at(earlier, rates.opening);
      const moved: Acc[] = [
        ...bs.accounts
          .filter((x) => !PROFIT(x))
          .map((x) => ({
            ...x,
            net: at(x.net, x.type === 'equity' ? rates.opening : rates.closing),
          })),
        { ...EARNED, net: before.map((x, i) => x - thisYear[i]!) },
      ];
      translation = net(() => true, moved);
      position = [...moved, { ...TRANSLATION, net: translation.map((x) => -x) }];
    }
    const sheet = balanceRows(position, thisYear, n + 2, false, { layout, special: bs.special });

    /** What people outside the group own of a figure, by how much of each company the group does not. */
    const outside = (xs: bigint[]) =>
      companies.reduce((s, c, i) => s + (xs[i]! * BigInt(10_000 - c.ownershipBp)) / 10_000n, 0n);
    const split = (key: string, xs: bigint[], label: string, extra = 0n): Row[] => {
      const out = outside(xs) + extra;
      if (companies.every((c) => c.ownershipBp === 10_000)) return [];
      const col = (v: bigint) => [...Array.from({ length: n + 1 }, () => 0n), v];
      return [
        { kind: 'heading', label },
        {
          kind: 'line',
          key: `${key}Owners`,
          label: 'Owners of the main company',
          amounts: col(xs[n + 1]! - out),
        },
        { kind: 'line', key: `${key}Outside`, label: 'Other owners', amounts: col(out) },
      ];
    };
    const equity = sheet.rows.find((r) => r.key === 'equity')!.amounts!;
    const plRows = [...profit.rows, ...split('profit', profit.netProfit, 'Whose profit it is')];
    const bsRows = [
      ...sheet.rows,
      ...split(
        'equity',
        equity,
        'Whose equity it is',
        rates
          ? divideRounded(bought.outside * 100_000_000n, parseRate(rates.opening))
          : bought.outside,
      ),
    ];

    // Group Cash Flow statement across all controlled companies
    const cfCols = await Promise.all(
      companies.map((c) =>
        this.statements.cashFlow(c.id, { from: span.from, to: span.to, method: 'indirect' }),
      ),
    );
    const cfVal = (idx: number, key: string): bigint => {
      const row = cfCols[idx]!.json.rows.find((r) => r.key === key);
      return BigInt(row?.amounts?.[0] ?? '0');
    };
    // What one company paid another is no cash flow of the group. When both sides call it the same thing it cancels by
    // itself; money lent is investing for one and financing for the other, and has to be taken out of both.
    const inside = await Promise.all(
      companies.map((c) =>
        this.statements.groupCash(
          c.id,
          span,
          companies.map((x) => x.id),
        ),
      ),
    );
    const takenOut = {
      operating: inside.reduce((s, x) => s - x.operating, 0n),
      investing: inside.reduce((s, x) => s - x.investing, 0n),
      financing: inside.reduce((s, x) => s - x.financing, 0n),
    };
    // recorded by the one who paid and not yet by the one who received, or the other way round
    const onItsWay = -(takenOut.operating + takenOut.investing + takenOut.financing);
    const cfRow = (
      key: string,
      label: string,
      kind: 'subtotal' | 'total' | 'line',
      out = 0n,
    ): Row => {
      const vals = companies.map((_, i) => cfVal(i, key));
      const total = vals.reduce((s, v) => s + v, 0n);
      return { kind, key, label, amounts: [...vals, out, total + out] };
    };
    const cfOptional = (r: Row): Row[] => (r.amounts!.some((x) => x !== 0n) ? [r] : []);
    const booksRows: Row[] = [
      { kind: 'heading', label: 'Group cash flow summary' },
      cfRow('operating', 'Cash from operating activities', 'subtotal', takenOut.operating),
      cfRow('investing', 'Cash from investing activities', 'subtotal', takenOut.investing),
      cfRow('financing', 'Cash from financing activities', 'subtotal', takenOut.financing),
      ...cfOptional(cfRow('exchange', 'Effect of exchange rates on cash held', 'line')),
      ...cfOptional({
        kind: 'line',
        key: 'onItsWay',
        label: 'Paid between the companies and recorded by only one of them',
        amounts: [...companies.map(() => 0n), onItsWay, onItsWay],
      }),
      cfRow('netChange', 'Net change in cash', 'subtotal'),
      cfRow('openingCash', 'Cash at the start of the period', 'line'),
      cfRow('closingCash', 'Cash at the end of the period', 'total'),
    ];

    let cfRows = booksRows;
    if (rates) {
      const amounts = (key: string) =>
        booksRows.find((r) => r.key === key)?.amounts ?? Array.from({ length: n + 2 }, () => 0n);
      const flow = (key: string) => at(amounts(key), rates.average);
      const opening = at(amounts('openingCash'), rates.opening);
      const closing = at(amounts('closingCash'), rates.closing);
      const moved = new Map([
        ...['operating', 'investing', 'financing', 'onItsWay'].map((k) => [k, flow(k)] as const),
        ['openingCash', opening] as const,
        ['closingCash', closing] as const,
      ]);
      const change = closing.map((x, i) => x - opening[i]!);
      moved.set('netChange', change);
      const exchange = change.map(
        (x, i) =>
          x -
          ['operating', 'investing', 'financing', 'onItsWay'].reduce(
            (s, k) => s + moved.get(k)![i]!,
            0n,
          ),
      );
      cfRows = booksRows
        .filter((r) => r.key !== 'exchange')
        .flatMap((r) => [
          { ...r, ...(r.key ? { amounts: moved.get(r.key)! } : {}) },
          ...(r.key === 'financing'
            ? [
                {
                  kind: 'line' as const,
                  key: 'exchange',
                  label: 'Effect of exchange rates on cash held',
                  amounts: exchange,
                },
              ]
            : []),
        ]);
    }
    // always told in naira, whatever the statements are shown in: these are the figures of the books
    const associates = associated.shares.map((x) => {
      const all = associatedAll.shares.find((y) => y.company.id === x.company.id)!;
      return {
        companyId: x.company.id,
        name: x.company.name,
        ownershipBp: x.company.ownershipBp,
        ownedFrom: x.company.ownedFrom,
        netProfitKobo: x.profit.toString(),
        shareOfProfitKobo: x.share.toString(),
        dividendsKobo: x.dividends.toString(),
        /** added to what was paid for the share since it was bought */
        addedToInvestmentKobo: (all.share - all.dividends).toString(),
      };
    });

    const json = {
      company: companies[0]!.name,
      from: span.from,
      to: span.to,
      columns: labels,
      profitAndLoss: plRows.map(rowJson),
      balanceSheet: bsRows.map(rowJson),
      cashFlow: cfRows.map(rowJson),
      associates,
      framework,
      translation: rates ? { ...rates, reserve: translation!.map(String) } : null,
      balanced: sheet.difference.every((d) => d === 0n),
      differences: bs.differences,
      /** sold inside the group and not a cost of the buyer yet: it may still be in their stock */
      internalGoods: pl.internalGoods.toString(),
    };
    const doc = (which: 'profit-and-loss' | 'balance-sheet' | 'cash-flow'): TableDoc => ({
      company: companies[0]!.name,
      title:
        which === 'balance-sheet'
          ? 'Group balance sheet'
          : which === 'cash-flow'
            ? 'Group cash flow'
            : 'Group profit and loss',
      subtitle: `${
        which === 'balance-sheet' ? `As at ${span.to}` : `${span.from} to ${span.to}`
      }. ${companies.map((c) => `${c.name} ${c.ownershipBp / 100}%`).join(', ')}. Amounts in ${
        rates
          ? `${rates.currency}, at ${rates.closing} naira on the last day, ${rates.average} on average and ${rates.opening} when the year opened`
          : 'naira'
      }`,
      slug: `group-${which}-${span.to}`,
      ...rowDoc(
        which === 'balance-sheet' ? bsRows : which === 'cash-flow' ? cfRows : plRows,
        labels,
      ),
      notes: [
        ...(json.balanced ? [] : ['WARNING: assets do not equal liabilities plus equity.']),
        ...associates.map(
          (x) =>
            `${x.name} is an associate, ${x.ownershipBp / 100}% owned since ${x.ownedFrom}. Its share of profit is included.`,
        ),
      ],
    });
    return { json, doc };
  }
}
