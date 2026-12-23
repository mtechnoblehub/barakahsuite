import { Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DomainError } from '../common/domain-error.js';
import { PlatformAuditService } from '../platform/admin/platform-audit.service.js';
import { PlatformDbService } from '../platform/admin/platform-db.service.js';
import type { StaffProfile } from '../platform/admin/platform-auth.service.js';
import type { PartnerPrincipal } from './partner.guard.js';

type Tx = Parameters<Parameters<PlatformDbService['tx']>[0]>[0];

/** The partners who count in a community: not removed, not suspended, not turned down. */
const MEMBER = `a.archived_at IS NULL AND a.status = 'active' AND a.onboarding_stage <> 'rejected'`;

/**
 * One row per community with what its partners have brought in, ranked: paying businesses first (on an active
 * plan and paid at least once, as a partner's tier counts them), then commission earned, then businesses referred.
 */
const STANDINGS_SQL = `
  WITH members AS (
    SELECT a.id, a.community_id, a.referral_code FROM platform_agents a WHERE ${MEMBER} AND a.community_id IS NOT NULL
  ), referred AS (
    SELECT m.community_id, t.id AS tenant_id,
           EXISTS (SELECT 1 FROM subscriptions s WHERE s.tenant_id = t.id AND s.status = 'active')
             AND EXISTS (SELECT 1 FROM settlements st WHERE st.tenant_id = t.id AND st.amount_paid > 0) AS paying
      FROM members m
      JOIN tenants t ON UPPER(COALESCE(t.referral_code, '')) = UPPER(m.referral_code)
     WHERE t.status NOT IN ('deleted', 'closed')
  ), totals AS (
    SELECT c.id, c.state, c.lga, c.name, c.description, c.lead_partner_id,
           (SELECT count(*)::int FROM members m WHERE m.community_id = c.id) AS partners,
           (SELECT count(DISTINCT r.tenant_id)::int FROM referred r WHERE r.community_id = c.id) AS referred,
           (SELECT count(DISTINCT r.tenant_id)::int FROM referred r WHERE r.community_id = c.id AND r.paying) AS paying,
           COALESCE((SELECT sum(l.amount_kobo) FROM partner_commission_ledger l JOIN members m ON m.id = l.partner_id
                      WHERE m.community_id = c.id AND l.entry_type IN ('accrual', 'reversal')), 0)::bigint AS earned
      FROM partner_communities c
  )
  SELECT totals.*,
         RANK() OVER (ORDER BY paying DESC, earned DESC, referred DESC)::int AS rank,
         (SELECT name FROM platform_agents WHERE id = totals.lead_partner_id) AS lead_name
    FROM totals`;

interface StandingRow {
  id: string;
  state: string;
  lga: string;
  name: string;
  description: string | null;
  lead_partner_id: string | null;
  lead_name: string | null;
  partners: number;
  referred: number;
  paying: number;
  earned: string;
  rank: number;
}

const toStanding = (r: StandingRow) => ({
  id: r.id,
  state: r.state,
  lga: r.lga,
  name: r.name,
  description: r.description,
  lead: r.lead_partner_id ? { id: r.lead_partner_id, name: r.lead_name ?? '' } : null,
  partners: r.partners,
  referredBusinesses: r.referred,
  payingBusinesses: r.paying,
  commissionEarnedKobo: Number(r.earned),
  rank: r.rank,
});
export type CommunityStanding = ReturnType<typeof toStanding>;

@Injectable()
export class PartnerCommunitiesService {
  constructor(
    @Inject(PlatformDbService) private readonly db: PlatformDbService,
    @Inject(PlatformAuditService) private readonly audit: PlatformAuditService,
  ) {}

  private async standings(
    tx: Tx,
    where = 'partners > 0',
    params: unknown[] = [],
  ): Promise<CommunityStanding[]> {
    const r = await tx.query<StandingRow>(
      `SELECT * FROM (${STANDINGS_SQL}) x WHERE ${where} ORDER BY rank, name`,
      params,
    );
    return r.rows.map(toStanding);
  }

  // ------------------------------------------------------------------ partner portal

  /** The partner's own community: who is in it, how it ranks, and the messages staff sent to it. */
  async myCommunity(partner: PartnerPrincipal) {
    return this.db.tx(async (tx) => {
      if (!partner.communityId)
        return { community: null, members: [], leaderboard: [], communityCount: 0 };
      // ranked among the communities that have partners, so the rank shown is the one on the board
      const board = await this.standings(tx);
      const mine =
        board.find((c) => c.id === partner.communityId) ??
        (await this.standings(tx, 'id = $1', [partner.communityId]))[0] ??
        null;
      const members = (
        await tx.query<{
          id: string;
          name: string;
          organization_name: string | null;
          tier: string;
          referred: number;
          paying: number;
        }>(
          `SELECT a.id, a.name, a.organization_name, a.tier,
                  (SELECT count(*)::int FROM tenants t
                    WHERE UPPER(COALESCE(t.referral_code, '')) = UPPER(a.referral_code)
                      AND t.status NOT IN ('deleted', 'closed')) AS referred,
                  (SELECT count(DISTINCT t.id)::int FROM tenants t JOIN subscriptions s ON s.tenant_id = t.id
                    WHERE UPPER(COALESCE(t.referral_code, '')) = UPPER(a.referral_code)
                      AND t.status NOT IN ('deleted', 'closed') AND s.status = 'active'
                      AND EXISTS (SELECT 1 FROM settlements st WHERE st.tenant_id = t.id AND st.amount_paid > 0)) AS paying
             FROM platform_agents a
            WHERE a.community_id = $1 AND ${MEMBER}
            ORDER BY paying DESC, referred DESC, a.name`,
          [partner.communityId],
        )
      ).rows;
      return {
        community: mine,
        // partners see each other's name, organisation and results, never contact details or earnings
        members: members.map((m) => ({
          id: m.id,
          name: m.name,
          organizationName: m.organization_name,
          tier: m.tier,
          referredBusinesses: m.referred,
          payingBusinesses: m.paying,
          isYou: m.id === partner.id,
          isLead: mine?.lead?.id === m.id,
        })),
        leaderboard: board.slice(0, 10),
        /** how many communities are ranked, for "3rd of 40" */
        communityCount: board.length,
      };
    });
  }

  // ------------------------------------------------------------------ admin console

  /** Every community with partners in it, ranked; with a State, only that State's. */
  async list(filter: { state?: string }) {
    return this.db.tx(async (tx) => {
      const where = filter.state ? 'partners > 0 AND state = $1' : 'partners > 0';
      const communities = await this.standings(tx, where, filter.state ? [filter.state] : []);
      const unplaced = (
        await tx.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM platform_agents a WHERE ${MEMBER} AND a.community_id IS NULL`,
        )
      ).rows[0]!.n;
      return { communities, partnersWithoutCommunity: unplaced };
    });
  }

  async detail(id: string) {
    return this.db.tx(async (tx) => {
      const c = (await this.standings(tx, 'id = $1', [id]))[0];
      if (!c) throw new DomainError('NOT_FOUND', 404, 'Community not found');
      // the rank on the board, among communities with partners
      const board = await this.standings(tx);
      const members = (
        await tx.query(
          `SELECT a.id, a.name, a.email, a.phone, a.organization_name, a.tier, a.onboarding_stage, a.referral_code,
                  (SELECT count(*)::int FROM tenants t
                    WHERE UPPER(COALESCE(t.referral_code, '')) = UPPER(a.referral_code)
                      AND t.status NOT IN ('deleted', 'closed')) AS referred
             FROM platform_agents a
            WHERE a.community_id = $1 AND ${MEMBER}
            ORDER BY referred DESC, a.name`,
          [id],
        )
      ).rows;
      const messages = (
        await tx.query(
          `SELECT a.id, a.title, a.body, a.target_state, a.target_lga, a.created_at, u.name AS sent_by
             FROM partner_alerts a LEFT JOIN platform_users u ON u.id = a.created_by
            WHERE a.partner_id IS NULL
              AND ((a.target_state = $1 AND a.target_lga = $2) OR (a.target_state = $1 AND a.target_lga IS NULL))
            ORDER BY a.created_at DESC LIMIT 20`,
          [c.state, c.lga],
        )
      ).rows;
      return {
        community: { ...c, rank: board.find((b) => b.id === id)?.rank ?? null },
        members: members.map((m) => ({
          id: m.id as string,
          name: m.name as string,
          email: m.email as string,
          phone: (m.phone as string | null) ?? null,
          organizationName: (m.organization_name as string | null) ?? null,
          tier: m.tier as string,
          stage: m.onboarding_stage as string,
          referralCode: m.referral_code as string,
          referredBusinesses: m.referred as number,
        })),
        messages: messages.map((m) => ({
          id: m.id as string,
          title: m.title as string,
          body: m.body as string,
          audience: m.target_lga ? 'community' : 'state',
          sentAt: (m.created_at as Date).toISOString(),
          sentBy: (m.sent_by as string | null) ?? null,
        })),
      };
    });
  }

  /** Staff rename a community, describe it, or name one of its partners as its lead. */
  async update(
    staff: StaffProfile,
    id: string,
    input: { name?: string; description?: string | null; leadPartnerId?: string | null },
    ip?: string,
  ) {
    return this.db.tx(async (tx) => {
      const cur = (
        await tx.query(`SELECT name FROM partner_communities WHERE id = $1 FOR UPDATE`, [id])
      ).rows[0];
      if (!cur) throw new DomainError('NOT_FOUND', 404, 'Community not found');
      if (input.leadPartnerId) {
        const member = await tx.query(
          `SELECT 1 FROM platform_agents a WHERE a.id = $1 AND a.community_id = $2 AND ${MEMBER}`,
          [input.leadPartnerId, id],
        );
        if (!member.rowCount)
          throw new DomainError(
            'NOT_A_MEMBER',
            422,
            'The lead must be a partner in this community',
            [
              {
                path: 'leadPartnerId',
                message: 'Choose a partner in this community',
                code: 'NOT_A_MEMBER',
              },
            ],
          );
      }
      await tx.query(
        `UPDATE partner_communities
            SET name = COALESCE($2, name),
                description = CASE WHEN $3::boolean THEN $4 ELSE description END,
                lead_partner_id = CASE WHEN $5::boolean THEN $6::uuid ELSE lead_partner_id END,
                updated_at = now()
          WHERE id = $1`,
        [
          id,
          input.name ?? null,
          input.description !== undefined,
          input.description || null,
          input.leadPartnerId !== undefined,
          input.leadPartnerId || null,
        ],
      );
      await this.audit.record(tx, staff, {
        action: 'partner_community.updated',
        entityType: 'partner_community',
        entityId: id,
        summary: `Updated the partner community "${input.name ?? (cur.name as string)}"`,
        ip,
      });
    });
  }

  /**
   * A message to every partner of a State, or of one LGA's community. It shows in their Partner Hub with their
   * other alerts. Returns how many partners it reaches now.
   */
  async message(
    staff: StaffProfile,
    input: { state: string; lga?: string; title: string; body: string },
    ip?: string,
  ) {
    return this.db.tx(async (tx) => {
      const reach = (
        await tx.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM platform_agents a
            WHERE ${MEMBER} AND a.location_state = $1 AND ($2::text IS NULL OR a.location_lga = $2)`,
          [input.state, input.lga ?? null],
        )
      ).rows[0]!.n;
      if (!reach)
        throw new DomainError('NO_PARTNERS', 422, 'No partners are in that place yet', [
          {
            path: input.lga ? 'lga' : 'state',
            message: 'No partners here yet',
            code: 'NO_PARTNERS',
          },
        ]);
      const id = randomUUID();
      await tx.query(
        `INSERT INTO partner_alerts (id, partner_id, kind, title, body, created_by, target_state, target_lga)
         VALUES ($1, NULL, 'campaign', $2, $3, $4, $5, $6)`,
        [id, input.title, input.body, staff.id, input.state, input.lga ?? null],
      );
      const place = input.lga ? `${input.lga}, ${input.state}` : input.state;
      await this.audit.record(tx, staff, {
        action: 'partner.alert_sent',
        entityType: 'partner_alert',
        entityId: id,
        summary: `Sent "${input.title}" to ${reach} partner${reach === 1 ? '' : 's'} in ${place}`,
        ip,
      });
      return { id, reached: reach };
    });
  }
}

/**
 * Which partner alerts a partner sees: the ones sent to them, and broadcasts to everyone or to their State or LGA.
 * `a` is partner_alerts; `id` is the SQL for the partner's id, such as `$1`.
 */
export const alertForPartner = (id: string) => `(a.partner_id = ${id}
  OR (a.partner_id IS NULL
      AND (a.target_state IS NULL OR a.target_state = (SELECT location_state FROM platform_agents WHERE id = ${id}))
      AND (a.target_lga IS NULL OR a.target_lga = (SELECT location_lga FROM platform_agents WHERE id = ${id}))))`;
