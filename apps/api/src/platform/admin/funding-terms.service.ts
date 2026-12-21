import { Inject, Injectable } from '@nestjs/common';
import { DomainError } from '../../common/domain-error.js';
import { PlatformAuditService } from './platform-audit.service.js';
import type { StaffProfile } from './platform-auth.service.js';
import { PlatformDbService, type PTx } from './platform-db.service.js';

export const TERMS_SCOPES = ['funding', 'takaful', 'investment', 'terms', 'privacy'] as const;
export type TermsScope = (typeof TERMS_SCOPES)[number];

const NAME: Record<TermsScope, string> = {
  funding: 'Funding Terms and Conditions',
  takaful: 'Takaful Terms and Privacy Notice',
  investment: 'Investment Terms and Privacy Notice',
  terms: 'Terms of Use',
  privacy: 'Privacy Policy',
};

export interface TermsDraftInput {
  title: string;
  lead?: string | null;
  body: string;
}

interface Row {
  id: string;
  version: string | null;
  status: 'draft' | 'published' | 'superseded';
  title: string;
  lead: string | null;
  body: string;
  change_note: string | null;
  updated_at: string;
  published_at: string | null;
  editor_name: string | null;
  publisher_name: string | null;
  consent_count: number | null;
}

const SELECT = `
  SELECT v.id, v.version, v.status, v.title, v.lead, v.body, v.change_note,
         v.updated_at::text, v.published_at::text,
         eu.name AS editor_name, pu.name AS publisher_name,
         CASE v.scope
           WHEN 'funding' THEN (SELECT COUNT(*)::int FROM tenants t
             WHERE t.funding_financial_consent AND t.funding_consent_version = v.version)
           WHEN 'takaful' THEN (SELECT COUNT(DISTINCT p.tenant_id)::int FROM takaful_policies p
             WHERE p.terms_version = v.version)
           WHEN 'investment' THEN (SELECT COUNT(DISTINCT a.tenant_id)::int FROM investment_applications a
             WHERE a.terms_version = v.version)
           -- the website's Terms of Use and Privacy Policy are not accepted per version (yet)
           ELSE NULL
         END AS consent_count
    FROM funding_terms_versions v
    LEFT JOIN platform_users eu ON eu.id = COALESCE(v.updated_by, v.created_by)
    LEFT JOIN platform_users pu ON pu.id = v.published_by`;

const view = (r: Row) => ({
  id: r.id,
  version: r.version,
  status: r.status,
  title: r.title,
  lead: r.lead,
  body: r.body,
  changeNote: r.change_note,
  updatedAt: r.updated_at,
  updatedBy: r.editor_name,
  publishedAt: r.published_at,
  publishedBy: r.publisher_name,
  /** businesses whose consent currently stands on this version */
  consentCount: r.consent_count,
});

/** The Funding Terms and Conditions, as staff edit and publish them. */
@Injectable()
export class FundingTermsService {
  constructor(
    @Inject(PlatformDbService) private readonly db: PlatformDbService,
    @Inject(PlatformAuditService) private readonly audit: PlatformAuditService,
  ) {}

  /** The version in force, the draft being edited (if any), and every earlier version. */
  async overview(scope: TermsScope = 'funding') {
    return this.db.tx(async (tx) => {
      const { rows } = await tx.query<Row>(
        `${SELECT} WHERE v.scope = $1 ORDER BY v.status = 'draft' DESC, v.published_at DESC NULLS LAST`,
        [scope],
      );
      return {
        published: rows.find((r) => r.status === 'published')
          ? view(rows.find((r) => r.status === 'published')!)
          : null,
        draft: rows.find((r) => r.status === 'draft')
          ? view(rows.find((r) => r.status === 'draft')!)
          : null,
        history: rows
          .filter((r) => r.status !== 'draft')
          .map((r) => {
            const { body: _b, lead: _l, ...rest } = view(r);
            return rest;
          }),
      };
    });
  }

  async version(version: string) {
    return this.db.tx(async (tx) => {
      const r = (await tx.query<Row>(`${SELECT} WHERE v.version = $1`, [version])).rows[0];
      if (!r) throw new DomainError('NOT_FOUND', 404, 'That version of the terms was not found.');
      return view(r);
    });
  }

  /** Saves the draft, starting one if there is none. */
  async saveDraft(
    staff: StaffProfile,
    input: TermsDraftInput,
    ip?: string,
    scope: TermsScope = 'funding',
  ) {
    return this.db.tx(async (tx) => {
      const cur = await this.lockedDraft(tx, scope);
      const lead = input.lead?.trim() || null;
      if (cur) {
        await tx.query(
          `UPDATE funding_terms_versions
              SET title = $2, lead = $3, body = $4, updated_by = $5, updated_at = now()
            WHERE id = $1`,
          [cur.id, input.title.trim(), lead, input.body.trim(), staff.id],
        );
      } else {
        await tx.query(
          `INSERT INTO funding_terms_versions (status, title, lead, body, created_by, updated_by, scope)
           VALUES ('draft', $1, $2, $3, $4, $4, $5)`,
          [input.title.trim(), lead, input.body.trim(), staff.id, scope],
        );
        await this.audit.record(tx, staff, {
          action: 'funding_terms.draft_started',
          entityType: 'funding_terms',
          entityId: scope,
          summary: `Started a new draft of the ${NAME[scope]}`,
          ip,
        });
      }
      const r = (
        await tx.query<Row>(`${SELECT} WHERE v.status = 'draft' AND v.scope = $1`, [scope])
      ).rows[0]!;
      return view(r);
    });
  }

  async discardDraft(staff: StaffProfile, ip?: string, scope: TermsScope = 'funding') {
    return this.db.tx(async (tx) => {
      const cur = await this.lockedDraft(tx, scope);
      if (!cur) throw new DomainError('NOT_FOUND', 404, 'There is no draft to discard.');
      await tx.query(`DELETE FROM funding_terms_versions WHERE id = $1`, [cur.id]);
      await this.audit.record(tx, staff, {
        action: 'funding_terms.draft_discarded',
        entityType: 'funding_terms',
        entityId: scope,
        summary: `Discarded the draft of the ${NAME[scope]}`,
        ip,
      });
      return { ok: true };
    });
  }

  /**
   * Puts the draft in force. The version it replaces is kept, unchanged, as superseded: businesses
   * that agreed to it keep that agreement, and anyone agreeing from now on agrees to this one.
   */
  async publish(
    staff: StaffProfile,
    changeNote: string,
    ip?: string,
    scope: TermsScope = 'funding',
  ) {
    return this.db.tx(async (tx) => {
      const cur = await this.lockedDraft(tx, scope);
      if (!cur) throw new DomainError('NOT_FOUND', 404, 'There is no draft to publish.');
      const prev = (
        await tx.query<{
          id: string;
          version: string;
          body: string;
          title: string;
          lead: string | null;
        }>(
          `SELECT id, version, body, title, lead FROM funding_terms_versions
            WHERE status = 'published' AND scope = $1 FOR UPDATE`,
          [scope],
        )
      ).rows[0];
      if (prev && prev.body === cur.body && prev.title === cur.title && prev.lead === cur.lead) {
        throw new DomainError(
          'NOTHING_CHANGED',
          409,
          'The draft is the same as the published terms. Change something, or discard the draft.',
        );
      }

      const version = await this.nextVersion(tx, scope);
      if (prev) {
        await tx.query(`UPDATE funding_terms_versions SET status = 'superseded' WHERE id = $1`, [
          prev.id,
        ]);
      }
      await tx.query(
        `UPDATE funding_terms_versions
            SET status = 'published', version = $2, change_note = $3,
                published_at = now(), published_by = $4, updated_at = now()
          WHERE id = $1`,
        [cur.id, version, changeNote.trim(), staff.id],
      );
      await this.audit.record(tx, staff, {
        action: 'funding_terms.published',
        entityType: 'funding_terms',
        entityId: version,
        summary: `Published ${NAME[scope]} ${version}${
          prev ? ` (replacing ${prev.version})` : ''
        }: ${changeNote.trim()}`,
        ip,
      });
      return { version };
    });
  }

  private async lockedDraft(tx: PTx, scope: TermsScope) {
    return (
      await tx.query<{ id: string; body: string; title: string; lead: string | null }>(
        `SELECT id, body, title, lead FROM funding_terms_versions
          WHERE status = 'draft' AND scope = $1 FOR UPDATE`,
        [scope],
      )
    ).rows[0];
  }

  /**
   * "2026.12-v3" for funding, "takaful-2026.12-v2" for the others: the year and month published,
   * and how many versions of those terms there have been.
   */
  private async nextVersion(tx: PTx, scope: TermsScope): Promise<string> {
    const n = (
      await tx.query<{ n: number }>(
        `SELECT COUNT(*)::int + 1 AS n FROM funding_terms_versions
          WHERE status <> 'draft' AND scope = $1`,
        [scope],
      )
    ).rows[0]!.n;
    const d = new Date();
    const stem = `${scope === 'funding' ? '' : `${scope}-`}${d.getUTCFullYear()}.${String(d.getUTCMonth() + 1).padStart(2, '0')}-v`;
    let k = n;
    // never reuse a name, even if versions were ever numbered by hand
    while (
      (await tx.query(`SELECT 1 FROM funding_terms_versions WHERE version = $1`, [`${stem}${k}`]))
        .rowCount
    )
      k++;
    return `${stem}${k}`;
  }
}
