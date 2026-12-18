import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { DomainError } from '../../common/domain-error.js';
import { PlatformAuditService } from './platform-audit.service.js';
import type { StaffProfile } from './platform-auth.service.js';
import { PlatformDbService } from './platform-db.service.js';

export type BlogStatus = 'draft' | 'scheduled' | 'published' | 'archived';
export type BlogLocale = 'en' | 'ha';
export type CommentStatus = 'pending' | 'approved' | 'hidden';

export interface BlogFaqItem {
  question: string;
  answer: string;
}

export interface BlogPostRow {
  id: string;
  slug: string;
  title: string;
  subtitle: string | null;
  excerpt: string;
  contentMd: string;
  category: string;
  tags: string[];
  coverImageUrl: string | null;
  coverImageAlt: string | null;
  authorName: string;
  authorRole: string | null;
  authorBio: string | null;
  authorAvatarUrl: string | null;
  authorLinkedinUrl: string | null;
  keyTakeaways: string[];
  faqs: BlogFaqItem[];
  locale: BlogLocale;
  translationSlug: string | null;
  readingTimeMinutes: number;
  status: BlogStatus;
  featured: boolean;
  seoTitle: string | null;
  seoDescription: string | null;
  seoKeywords: string[];
  canonicalUrl: string | null;
  viewsCount: number;
  likesCount: number;
  ctaClicksCount: number;
  leadsCount: number;
  scheduledAt: string | null;
  publishedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

const POST_COLUMNS = `
  id, slug, title, subtitle, excerpt, content_md, category, tags,
  cover_image_url, cover_image_alt, author_name, author_role, author_bio,
  author_avatar_url, author_linkedin_url, key_takeaways, faqs, locale,
  translation_slug, reading_time_minutes, status, featured, seo_title,
  seo_description, seo_keywords, canonical_url, views_count, likes_count,
  cta_clicks_count, leads_count, scheduled_at, published_at, created_at, updated_at
`;

export function slugify(text: string): string {
  return (
    text
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 96) || 'post'
  );
}

function estimateReadMinutes(markdown: string): number {
  const words = markdown.trim().split(/\s+/).filter(Boolean).length;
  return Math.max(1, Math.round(words / 200));
}

function parseFaqs(raw: unknown): BlogFaqItem[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(
      (item): item is { question: string; answer: string } =>
        Boolean(item) &&
        typeof item === 'object' &&
        typeof (item as Record<string, unknown>).question === 'string' &&
        typeof (item as Record<string, unknown>).answer === 'string',
    )
    .map((item) => ({ question: item.question.trim(), answer: item.answer.trim() }))
    .filter((item) => item.question.length > 0 && item.answer.length > 0);
}

function mapPost(r: Record<string, unknown>): BlogPostRow {
  return {
    id: r.id as string,
    slug: r.slug as string,
    title: r.title as string,
    subtitle: (r.subtitle as string | null) ?? null,
    excerpt: r.excerpt as string,
    contentMd: r.content_md as string,
    category: r.category as string,
    tags: Array.isArray(r.tags) ? (r.tags as string[]) : [],
    coverImageUrl: (r.cover_image_url as string | null) ?? null,
    coverImageAlt: (r.cover_image_alt as string | null) ?? null,
    authorName: r.author_name as string,
    authorRole: (r.author_role as string | null) ?? null,
    authorBio: (r.author_bio as string | null) ?? null,
    authorAvatarUrl: (r.author_avatar_url as string | null) ?? null,
    authorLinkedinUrl: (r.author_linkedin_url as string | null) ?? null,
    keyTakeaways: Array.isArray(r.key_takeaways) ? (r.key_takeaways as string[]) : [],
    faqs: parseFaqs(r.faqs),
    locale: r.locale === 'ha' ? 'ha' : 'en',
    translationSlug: (r.translation_slug as string | null) ?? null,
    readingTimeMinutes: Number(r.reading_time_minutes ?? 3),
    status: r.status as BlogStatus,
    featured: Boolean(r.featured),
    seoTitle: (r.seo_title as string | null) ?? null,
    seoDescription: (r.seo_description as string | null) ?? null,
    seoKeywords: Array.isArray(r.seo_keywords) ? (r.seo_keywords as string[]) : [],
    canonicalUrl: (r.canonical_url as string | null) ?? null,
    viewsCount: Number(r.views_count ?? 0),
    likesCount: Number(r.likes_count ?? 0),
    ctaClicksCount: Number(r.cta_clicks_count ?? 0),
    leadsCount: Number(r.leads_count ?? 0),
    scheduledAt: r.scheduled_at ? new Date(r.scheduled_at as string | Date).toISOString() : null,
    publishedAt: r.published_at ? new Date(r.published_at as string | Date).toISOString() : null,
    createdAt: new Date(r.created_at as string | Date).toISOString(),
    updatedAt: new Date(r.updated_at as string | Date).toISOString(),
  };
}

/** Verify image magic bytes to prevent spoofing non-image uploads. */
function detectImageMime(
  buf: Buffer,
): 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif' | null {
  if (buf.length < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return 'image/png';
  }
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  // GIF: GIF87a / GIF89a
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) {
    return 'image/gif';
  }
  // WebP: RIFF....WEBP
  if (
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return 'image/webp';
  }
  return null;
}

@Injectable()
export class PlatformBlogService {
  constructor(
    @Inject(PlatformDbService) private readonly db: PlatformDbService,
    @Inject(PlatformAuditService) private readonly audit: PlatformAuditService,
  ) {}

  /** Auto-promote scheduled posts whose publish timestamp has arrived. */
  private async promoteDueScheduledPosts(tx: PoolClient) {
    await tx.query(
      `UPDATE blog_posts
          SET status = 'published',
              published_at = COALESCE(published_at, scheduled_at, now()),
              updated_at = now()
        WHERE status = 'scheduled'
          AND scheduled_at IS NOT NULL
          AND scheduled_at <= now()`,
    );
  }

  // ---- Public SEO & Reader Engagement ----

  async listPublicPosts(q: {
    category?: string;
    categorySlug?: string;
    tag?: string;
    tagSlug?: string;
    locale?: string;
    search?: string;
    limit?: number;
    offset?: number;
  }) {
    if (!this.db.enabled) {
      return { posts: [], categories: [], tags: [], total: 0 };
    }
    const limit = Math.min(Math.max(q.limit ?? 30, 1), 60);
    const offset = Math.max(q.offset ?? 0, 0);
    const locale = q.locale === 'ha' || q.locale === 'en' ? q.locale : null;
    const like = q.search?.trim()
      ? `%${q.search.trim().replace(/[\\%_]/g, (c) => '\\' + c)}%`
      : null;

    return this.db.tx(async (tx) => {
      await this.promoteDueScheduledPosts(tx);

      // Resolve categorySlug / tagSlug if provided
      let resolvedCategory = q.category?.trim() || null;
      const catRows = (
        await tx.query<{ category: string; count: number }>(
          `SELECT category, COUNT(*)::int AS count
             FROM blog_posts
            WHERE status = 'published'
              AND ($1::text IS NULL OR locale = $1)
            GROUP BY category
            ORDER BY count DESC, category ASC`,
          [locale],
        )
      ).rows;

      if (!resolvedCategory && q.categorySlug?.trim()) {
        const target = slugify(q.categorySlug);
        const match = catRows.find((c) => slugify(c.category) === target);
        if (!match) {
          return {
            posts: [],
            categories: catRows.map((c) => ({ ...c, slug: slugify(c.category) })),
            tags: [],
            total: 0,
            resolvedCategory: null,
            resolvedTag: null,
          };
        }
        resolvedCategory = match.category;
      }

      let resolvedTag = q.tag?.trim() || null;
      const allTagRows = (
        await tx.query<{ tag: string; count: number }>(
          `SELECT unnest(tags) AS tag, COUNT(*)::int AS count
             FROM blog_posts
            WHERE status = 'published'
              AND ($1::text IS NULL OR locale = $1)
            GROUP BY tag
            ORDER BY count DESC, tag ASC
            LIMIT 40`,
          [locale],
        )
      ).rows;

      if (!resolvedTag && q.tagSlug?.trim()) {
        const target = slugify(q.tagSlug);
        const match = allTagRows.find((t) => slugify(t.tag) === target);
        if (!match) {
          return {
            posts: [],
            categories: catRows.map((c) => ({ ...c, slug: slugify(c.category) })),
            tags: allTagRows.map((t) => t.tag),
            total: 0,
            resolvedCategory,
            resolvedTag: null,
          };
        }
        resolvedTag = match.tag;
      }

      const { rows } = await tx.query<Record<string, unknown>>(
        `SELECT count(*) OVER()::int AS total_count, ${POST_COLUMNS}
           FROM blog_posts
          WHERE status = 'published'
            AND ($1::text IS NULL OR category = $1)
            AND ($2::text IS NULL OR $2 = ANY(tags))
            AND ($3::text IS NULL OR locale = $3)
            AND ($4::text IS NULL OR title ILIKE $4 OR excerpt ILIKE $4 OR COALESCE(subtitle,'') ILIKE $4)
          ORDER BY featured DESC, published_at DESC NULLS LAST, created_at DESC
          LIMIT $5 OFFSET $6`,
        [resolvedCategory, resolvedTag, locale, like, limit, offset],
      );

      const total = rows[0] ? Number(rows[0].total_count ?? rows.length) : 0;
      const posts = rows.map(mapPost);

      return {
        posts,
        categories: catRows.map((c) => ({ ...c, slug: slugify(c.category) })),
        tags: allTagRows.map((t) => t.tag),
        total,
        resolvedCategory,
        resolvedTag,
      };
    });
  }

  async getPublicPostBySlug(slug: string) {
    if (!this.db.enabled) throw new DomainError('NOT_FOUND', 404, 'Article not found.');
    return this.db.tx(async (tx) => {
      await this.promoteDueScheduledPosts(tx);

      const { rows } = await tx.query<Record<string, unknown>>(
        `UPDATE blog_posts
            SET views_count = views_count + 1
          WHERE slug = $1 AND status = 'published'
          RETURNING ${POST_COLUMNS}`,
        [slug.trim().toLowerCase()],
      );
      const row = rows[0];
      if (!row) throw new DomainError('NOT_FOUND', 404, 'Article not found.');
      const post = mapPost(row);

      const comments = (
        await tx.query<{
          id: string;
          author_name: string;
          body: string;
          created_at: Date;
        }>(
          `SELECT id, author_name, body, created_at
             FROM blog_comments
            WHERE post_id = $1 AND status = 'approved'
            ORDER BY created_at DESC
            LIMIT 50`,
          [post.id],
        )
      ).rows.map((c) => ({
        id: c.id,
        authorName: c.author_name,
        body: c.body,
        createdAt: c.created_at.toISOString(),
      }));

      const related = (
        await tx.query<Record<string, unknown>>(
          `SELECT id, slug, title, subtitle, excerpt, '' AS content_md, category, tags,
                  cover_image_url, cover_image_alt, author_name, author_role, author_bio,
                  author_avatar_url, author_linkedin_url, key_takeaways, faqs, locale,
                  translation_slug, reading_time_minutes, status, featured, seo_title,
                  seo_description, seo_keywords, canonical_url, views_count, likes_count,
                  cta_clicks_count, leads_count, scheduled_at, published_at, created_at, updated_at
             FROM blog_posts
            WHERE status = 'published' AND id <> $1
            ORDER BY (locale = $3) DESC, (category = $2) DESC, published_at DESC NULLS LAST
            LIMIT 3`,
          [post.id, post.category, post.locale],
        )
      ).rows.map(mapPost);

      return { post, comments, related };
    });
  }

  async likePublicPost(slug: string) {
    if (!this.db.enabled) throw new DomainError('NOT_FOUND', 404, 'Article not found.');
    return this.db.tx(async (tx) => {
      const { rows } = await tx.query<{ likes_count: number }>(
        `UPDATE blog_posts
            SET likes_count = likes_count + 1
          WHERE slug = $1 AND status = 'published'
          RETURNING likes_count`,
        [slug.trim().toLowerCase()],
      );
      if (!rows[0]) throw new DomainError('NOT_FOUND', 404, 'Article not found.');
      return { likesCount: Number(rows[0].likes_count) };
    });
  }

  async trackCtaClick(slug: string) {
    if (!this.db.enabled) return { ok: false };
    return this.db.tx(async (tx) => {
      await tx.query(
        `UPDATE blog_posts
            SET cta_clicks_count = cta_clicks_count + 1
          WHERE slug = $1 AND status = 'published'`,
        [slug.trim().toLowerCase()],
      );
      return { ok: true };
    });
  }

  async addPublicComment(
    slug: string,
    input: { authorName: string; authorEmail?: string; body: string },
  ) {
    if (!this.db.enabled) throw new DomainError('NOT_FOUND', 404, 'Article not found.');
    return this.db.tx(async (tx) => {
      const post = (
        await tx.query<{ id: string }>(
          `SELECT id FROM blog_posts WHERE slug = $1 AND status = 'published'`,
          [slug.trim().toLowerCase()],
        )
      ).rows[0];
      if (!post) throw new DomainError('NOT_FOUND', 404, 'Article not found.');

      const id = randomUUID();
      await tx.query(
        `INSERT INTO blog_comments (id, post_id, author_name, author_email, body, status)
         VALUES ($1, $2, $3, $4, $5, 'pending')`,
        [
          id,
          post.id,
          input.authorName.trim(),
          input.authorEmail?.trim() || null,
          input.body.trim(),
        ],
      );
      return {
        id,
        status: 'pending',
        message: 'Thank you! Your comment has been submitted and will appear once approved.',
      };
    });
  }

  /** Capture a high-intent reader directly into Admin Sales CRM with blog article attribution. */
  async submitBlogLead(
    slug: string,
    input: {
      businessName: string;
      contactName: string;
      contactEmail?: string;
      contactPhone?: string;
      businessCategory?: string;
      painPoint?: string;
    },
  ) {
    if (!this.db.enabled) throw new DomainError('NOT_FOUND', 404, 'Article not found.');
    return this.db.tx(async (tx) => {
      const post = (
        await tx.query<{ id: string; title: string; slug: string; author_id: string | null }>(
          `SELECT id, title, slug, author_id
             FROM blog_posts
            WHERE slug = $1 AND status = 'published'`,
          [slug.trim().toLowerCase()],
        )
      ).rows[0];
      if (!post) throw new DomainError('NOT_FOUND', 404, 'Article not found.');

      // Assign to post author if active staff, otherwise first active sales/super_admin staff
      let ownerStaffId: string | null = null;
      if (post.author_id) {
        const authorRow = (
          await tx.query<{ id: string }>(
            `SELECT id FROM platform_users WHERE id = $1 AND status = 'active'`,
            [post.author_id],
          )
        ).rows[0];
        if (authorRow) ownerStaffId = authorRow.id;
      }
      if (!ownerStaffId) {
        const fallback = (
          await tx.query<{ id: string }>(
            `SELECT id
               FROM platform_users
              WHERE status = 'active'
              ORDER BY CASE WHEN role IN ('sales', 'super_admin') THEN 0 ELSE 1 END, created_at ASC
              LIMIT 1`,
          )
        ).rows[0];
        ownerStaffId = fallback?.id ?? null;
      }

      if (ownerStaffId) {
        const leadId = randomUUID();
        const noteText = `Captured from blog article "${post.title}" (/blog/${post.slug}).`;
        await tx.query(
          `INSERT INTO admin_sales_leads (
             id, business_name, contact_name, contact_email, contact_phone,
             contact_consent, business_category, pain_point, relevant_workflow,
             source, stage, assigned_staff_id, created_by, next_action, notes
           ) VALUES (
             $1, $2, $3, $4, $5,
             true, $6, $7, $8,
             'blog', 'new_lead', $9, $9, 'Follow up on blog demo request', $10
           )`,
          [
            leadId,
            input.businessName.trim(),
            input.contactName.trim(),
            input.contactEmail?.trim().toLowerCase() || null,
            input.contactPhone?.trim() || null,
            input.businessCategory?.trim() || 'other',
            input.painPoint?.trim() || null,
            `Blog: ${post.slug}`,
            ownerStaffId,
            noteText,
          ],
        );

        await tx.query(
          `INSERT INTO admin_sales_lead_activities (lead_id, staff_id, activity_type, summary)
           VALUES ($1, $2, 'note', $3)`,
          [leadId, ownerStaffId, noteText],
        );
      }

      await tx.query(`UPDATE blog_posts SET leads_count = leads_count + 1 WHERE id = $1`, [
        post.id,
      ]);

      return {
        ok: true,
        message: 'Thank you! Our team has received your request and will reach out shortly.',
      };
    });
  }

  async subscribeNewsletter(input: {
    email: string;
    name?: string;
    locale?: BlogLocale;
    sourceSlug?: string;
  }) {
    if (!this.db.enabled) {
      return { ok: true, message: 'You are subscribed to the Barakah Suite digest.' };
    }
    const email = input.email.trim().toLowerCase();
    return this.db.tx(async (tx) => {
      await tx.query(
        `INSERT INTO blog_subscribers (email, name, locale, source_slug, status)
         VALUES ($1, $2, $3, $4, 'active')
         ON CONFLICT (email) DO UPDATE
           SET status = 'active',
               name = COALESCE(EXCLUDED.name, blog_subscribers.name),
               locale = EXCLUDED.locale,
               updated_at = now()`,
        [email, input.name?.trim() || null, input.locale ?? 'en', input.sourceSlug?.trim() || null],
      );
      return {
        ok: true,
        message: 'Subscribed! You will receive our practical Halal MSME & Zakah playbooks.',
      };
    });
  }

  async getPublicMedia(id: string) {
    if (!this.db.enabled) throw new DomainError('NOT_FOUND', 404, 'Image not found.');
    return this.db.tx(async (tx) => {
      const row = (
        await tx.query<{ mime_type: string; data_bytea: Buffer; filename: string }>(
          `SELECT mime_type, data_bytea, filename FROM blog_media WHERE id = $1`,
          [id],
        )
      ).rows[0];
      if (!row) throw new DomainError('NOT_FOUND', 404, 'Image not found.');
      return {
        mimeType: row.mime_type,
        data: row.data_bytea,
        filename: row.filename,
      };
    });
  }

  async publicSitemap() {
    if (!this.db.enabled) return { entries: [], categories: [], tags: [] };
    return this.db.tx(async (tx) => {
      await this.promoteDueScheduledPosts(tx);
      const { rows } = await tx.query<{
        slug: string;
        category: string;
        tags: string[];
        updated_at: Date;
      }>(
        `SELECT slug, category, tags, updated_at
           FROM blog_posts
          WHERE status = 'published'
          ORDER BY published_at DESC NULLS LAST`,
      );
      const catMap = new Map<string, string>();
      const tagMap = new Map<string, string>();
      for (const r of rows) {
        const ts = r.updated_at.toISOString();
        const cs = slugify(r.category);
        if (!catMap.has(cs)) catMap.set(cs, ts);
        for (const t of r.tags ?? []) {
          const tslug = slugify(t);
          if (!tagMap.has(tslug)) tagMap.set(tslug, ts);
        }
      }
      return {
        entries: rows.map((r) => ({ slug: r.slug, updatedAt: r.updated_at.toISOString() })),
        categories: [...catMap.entries()].map(([slug, updatedAt]) => ({ slug, updatedAt })),
        tags: [...tagMap.entries()].map(([slug, updatedAt]) => ({ slug, updatedAt })),
      };
    });
  }

  // ---- Admin Console CMS ----

  async adminListPosts(filters: {
    status?: string;
    category?: string;
    locale?: string;
    search?: string;
  }) {
    const like = filters.search?.trim()
      ? `%${filters.search.trim().replace(/[\\%_]/g, (c) => '\\' + c)}%`
      : null;

    return this.db.tx(async (tx) => {
      await this.promoteDueScheduledPosts(tx);

      const { rows } = await tx.query<Record<string, unknown>>(
        `SELECT ${POST_COLUMNS}
           FROM blog_posts
          WHERE ($1::text IS NULL OR status = $1)
            AND ($2::text IS NULL OR category = $2)
            AND ($3::text IS NULL OR locale = $3)
            AND ($4::text IS NULL OR title ILIKE $4 OR slug ILIKE $4 OR excerpt ILIKE $4)
          ORDER BY updated_at DESC
          LIMIT 200`,
        [filters.status || null, filters.category || null, filters.locale || null, like],
      );

      const stats = (
        await tx.query<{
          published: number;
          scheduled: number;
          drafts: number;
          total_views: number;
          total_likes: number;
          total_cta_clicks: number;
          total_leads: number;
          pending_comments: number;
          active_subscribers: number;
        }>(
          `SELECT COUNT(*) FILTER (WHERE status = 'published')::int AS published,
                  COUNT(*) FILTER (WHERE status = 'scheduled')::int AS scheduled,
                  COUNT(*) FILTER (WHERE status = 'draft')::int AS drafts,
                  COALESCE(SUM(views_count), 0)::int AS total_views,
                  COALESCE(SUM(likes_count), 0)::int AS total_likes,
                  COALESCE(SUM(cta_clicks_count), 0)::int AS total_cta_clicks,
                  COALESCE(SUM(leads_count), 0)::int AS total_leads,
                  (SELECT COUNT(*)::int FROM blog_comments WHERE status = 'pending') AS pending_comments,
                  (SELECT COUNT(*)::int FROM blog_subscribers WHERE status = 'active') AS active_subscribers
             FROM blog_posts`,
        )
      ).rows[0];

      return {
        summary: {
          published: stats?.published ?? 0,
          scheduled: stats?.scheduled ?? 0,
          drafts: stats?.drafts ?? 0,
          totalViews: stats?.total_views ?? 0,
          totalLikes: stats?.total_likes ?? 0,
          totalCtaClicks: stats?.total_cta_clicks ?? 0,
          totalLeads: stats?.total_leads ?? 0,
          pendingComments: stats?.pending_comments ?? 0,
          activeSubscribers: stats?.active_subscribers ?? 0,
        },
        posts: rows.map(mapPost),
      };
    });
  }

  /** One article, whatever its status, for the full-page editor. */
  async adminGetPost(id: string) {
    if (!this.db.enabled) throw new DomainError('NOT_FOUND', 404, 'Article not found.');
    return this.db.tx(async (tx) => {
      await this.promoteDueScheduledPosts(tx);
      const { rows } = await tx.query<Record<string, unknown>>(
        `SELECT ${POST_COLUMNS} FROM blog_posts WHERE id = $1`,
        [id],
      );
      const row = rows[0];
      if (!row) throw new DomainError('NOT_FOUND', 404, 'Article not found.');
      return { post: mapPost(row) };
    });
  }

  async adminCreatePost(
    staff: StaffProfile,
    input: {
      title: string;
      slug?: string;
      subtitle?: string;
      excerpt: string;
      contentMd: string;
      category: string;
      tags?: string[];
      coverImageUrl?: string;
      coverImageAlt?: string;
      authorName?: string;
      authorRole?: string;
      authorBio?: string;
      authorAvatarUrl?: string;
      authorLinkedinUrl?: string;
      keyTakeaways?: string[];
      faqs?: BlogFaqItem[];
      locale?: BlogLocale;
      translationSlug?: string;
      status?: BlogStatus;
      scheduledAt?: string;
      featured?: boolean;
      seoTitle?: string;
      seoDescription?: string;
      seoKeywords?: string[];
      canonicalUrl?: string;
    },
    ip?: string,
  ) {
    const slug = slugify(input.slug?.trim() || input.title);
    const status: BlogStatus = input.status ?? 'draft';
    const scheduledAt =
      status === 'scheduled' && input.scheduledAt ? new Date(input.scheduledAt) : null;
    if (status === 'scheduled' && (!scheduledAt || Number.isNaN(scheduledAt.getTime()))) {
      throw new DomainError(
        'INVALID_SCHEDULE',
        422,
        'Provide a valid publish date/time to schedule a post.',
      );
    }
    const readMins = estimateReadMinutes(input.contentMd);
    const faqs = parseFaqs(input.faqs ?? []);

    return this.db.tx(async (tx) => {
      const id = randomUUID();
      try {
        await tx.query(
          `INSERT INTO blog_posts (
             id, slug, title, subtitle, excerpt, content_md, category, tags,
             cover_image_url, cover_image_alt, author_name, author_role, author_bio,
             author_avatar_url, author_linkedin_url, author_id, key_takeaways, faqs,
             locale, translation_slug, reading_time_minutes, status, scheduled_at,
             featured, seo_title, seo_description, seo_keywords, canonical_url, published_at
           ) VALUES (
             $1,$2,$3,$4,$5,$6,$7,$8,
             $9,$10,$11,$12,$13,
             $14,$15,$16,$17,$18::jsonb,
             $19,$20,$21,$22,$23,
             $24,$25,$26,$27,$28,
             CASE WHEN $22 = 'published' THEN now() ELSE NULL END
           )`,
          [
            id,
            slug,
            input.title.trim(),
            input.subtitle?.trim() || null,
            input.excerpt.trim(),
            input.contentMd,
            input.category.trim(),
            (input.tags ?? []).map((t) => t.trim()).filter(Boolean),
            input.coverImageUrl?.trim() || null,
            input.coverImageAlt?.trim() || null,
            input.authorName?.trim() || staff.name,
            input.authorRole?.trim() || 'Barakah Suite Editorial',
            input.authorBio?.trim() || null,
            input.authorAvatarUrl?.trim() || null,
            input.authorLinkedinUrl?.trim() || null,
            staff.id,
            (input.keyTakeaways ?? []).map((k) => k.trim()).filter(Boolean),
            JSON.stringify(faqs),
            input.locale ?? 'en',
            input.translationSlug?.trim() ? slugify(input.translationSlug) : null,
            readMins,
            status,
            scheduledAt,
            Boolean(input.featured),
            input.seoTitle?.trim() || null,
            input.seoDescription?.trim() || null,
            (input.seoKeywords ?? []).map((k) => k.trim()).filter(Boolean),
            input.canonicalUrl?.trim() || null,
          ],
        );
      } catch (e) {
        if ((e as { code?: string }).code === '23505') {
          throw new DomainError('CONFLICT', 409, 'An article with this URL slug already exists.');
        }
        throw e;
      }

      await this.audit.record(tx, staff, {
        action: 'blog.post_created',
        entityType: 'blog_post',
        entityId: id,
        summary: `Created blog post "${input.title.trim()}" (${status})`,
        ip,
      });

      return { id, slug };
    });
  }

  async adminUpdatePost(
    staff: StaffProfile,
    postId: string,
    input: {
      title?: string;
      slug?: string;
      subtitle?: string | null;
      excerpt?: string;
      contentMd?: string;
      category?: string;
      tags?: string[];
      coverImageUrl?: string | null;
      coverImageAlt?: string | null;
      authorName?: string;
      authorRole?: string | null;
      authorBio?: string | null;
      authorAvatarUrl?: string | null;
      authorLinkedinUrl?: string | null;
      keyTakeaways?: string[];
      faqs?: BlogFaqItem[];
      locale?: BlogLocale;
      translationSlug?: string | null;
      status?: BlogStatus;
      scheduledAt?: string | null;
      featured?: boolean;
      seoTitle?: string | null;
      seoDescription?: string | null;
      seoKeywords?: string[];
      canonicalUrl?: string | null;
    },
    ip?: string,
  ) {
    return this.db.tx(async (tx) => {
      const cur = (
        await tx.query<{ id: string; title: string; status: BlogStatus; content_md: string }>(
          `SELECT id, title, status, content_md FROM blog_posts WHERE id = $1 FOR UPDATE`,
          [postId],
        )
      ).rows[0];
      if (!cur) throw new DomainError('NOT_FOUND', 404, 'Blog post not found.');

      const nextMd = input.contentMd ?? cur.content_md;
      const readMins = estimateReadMinutes(nextMd);
      const nextStatus = input.status ?? cur.status;
      const nextSlug = input.slug ? slugify(input.slug) : null;
      const nextScheduledAt =
        input.scheduledAt !== undefined
          ? input.scheduledAt
            ? new Date(input.scheduledAt)
            : null
          : undefined;
      if (
        nextStatus === 'scheduled' &&
        nextScheduledAt !== undefined &&
        (!nextScheduledAt || Number.isNaN(nextScheduledAt.getTime()))
      ) {
        throw new DomainError(
          'INVALID_SCHEDULE',
          422,
          'Provide a valid publish date/time to schedule a post.',
        );
      }

      try {
        await tx.query(
          `UPDATE blog_posts
              SET title = COALESCE($2, title),
                  slug = COALESCE($3, slug),
                  subtitle = CASE WHEN $4::boolean THEN $5 ELSE subtitle END,
                  excerpt = COALESCE($6, excerpt),
                  content_md = COALESCE($7, content_md),
                  category = COALESCE($8, category),
                  tags = COALESCE($9, tags),
                  cover_image_url = CASE WHEN $10::boolean THEN $11 ELSE cover_image_url END,
                  cover_image_alt = CASE WHEN $12::boolean THEN $13 ELSE cover_image_alt END,
                  author_name = COALESCE($14, author_name),
                  author_role = CASE WHEN $15::boolean THEN $16 ELSE author_role END,
                  author_bio = CASE WHEN $17::boolean THEN $18 ELSE author_bio END,
                  author_avatar_url = CASE WHEN $19::boolean THEN $20 ELSE author_avatar_url END,
                  author_linkedin_url = CASE WHEN $21::boolean THEN $22 ELSE author_linkedin_url END,
                  key_takeaways = COALESCE($23, key_takeaways),
                  faqs = COALESCE($24::jsonb, faqs),
                  locale = COALESCE($25, locale),
                  translation_slug = CASE WHEN $26::boolean THEN $27 ELSE translation_slug END,
                  reading_time_minutes = $28,
                  status = $29,
                  scheduled_at = CASE WHEN $30::boolean THEN $31 ELSE scheduled_at END,
                  featured = COALESCE($32, featured),
                  seo_title = CASE WHEN $33::boolean THEN $34 ELSE seo_title END,
                  seo_description = CASE WHEN $35::boolean THEN $36 ELSE seo_description END,
                  seo_keywords = COALESCE($37, seo_keywords),
                  canonical_url = CASE WHEN $38::boolean THEN $39 ELSE canonical_url END,
                  published_at = CASE WHEN $29 = 'published' THEN COALESCE(published_at, now()) ELSE published_at END,
                  updated_at = now()
            WHERE id = $1`,
          [
            postId,
            input.title?.trim() || null,
            nextSlug,
            input.subtitle !== undefined,
            input.subtitle?.trim() || null,
            input.excerpt?.trim() || null,
            input.contentMd ?? null,
            input.category?.trim() || null,
            input.tags ? input.tags.map((t) => t.trim()).filter(Boolean) : null,
            input.coverImageUrl !== undefined,
            input.coverImageUrl?.trim() || null,
            input.coverImageAlt !== undefined,
            input.coverImageAlt?.trim() || null,
            input.authorName?.trim() || null,
            input.authorRole !== undefined,
            input.authorRole?.trim() || null,
            input.authorBio !== undefined,
            input.authorBio?.trim() || null,
            input.authorAvatarUrl !== undefined,
            input.authorAvatarUrl?.trim() || null,
            input.authorLinkedinUrl !== undefined,
            input.authorLinkedinUrl?.trim() || null,
            input.keyTakeaways ? input.keyTakeaways.map((k) => k.trim()).filter(Boolean) : null,
            input.faqs !== undefined ? JSON.stringify(parseFaqs(input.faqs)) : null,
            input.locale ?? null,
            input.translationSlug !== undefined,
            input.translationSlug?.trim() ? slugify(input.translationSlug) : null,
            readMins,
            nextStatus,
            nextScheduledAt !== undefined,
            nextScheduledAt ?? null,
            input.featured ?? null,
            input.seoTitle !== undefined,
            input.seoTitle?.trim() || null,
            input.seoDescription !== undefined,
            input.seoDescription?.trim() || null,
            input.seoKeywords ? input.seoKeywords.map((k) => k.trim()).filter(Boolean) : null,
            input.canonicalUrl !== undefined,
            input.canonicalUrl?.trim() || null,
          ],
        );
      } catch (e) {
        if ((e as { code?: string }).code === '23505') {
          throw new DomainError('CONFLICT', 409, 'Another article already uses that URL slug.');
        }
        throw e;
      }

      await this.audit.record(tx, staff, {
        action: 'blog.post_updated',
        entityType: 'blog_post',
        entityId: postId,
        summary: `Updated blog post "${input.title?.trim() || cur.title}" (${nextStatus})`,
        ip,
      });

      return { ok: true };
    });
  }

  async adminDeletePost(staff: StaffProfile, postId: string, ip?: string) {
    return this.db.tx(async (tx) => {
      const res = await tx.query<{ title: string }>(
        `DELETE FROM blog_posts WHERE id = $1 RETURNING title`,
        [postId],
      );
      if (res.rows.length === 0) throw new DomainError('NOT_FOUND', 404, 'Blog post not found.');
      await this.audit.record(tx, staff, {
        action: 'blog.post_deleted',
        entityType: 'blog_post',
        entityId: postId,
        summary: `Deleted blog post "${res.rows[0]!.title}"`,
        ip,
      });
      return { ok: true };
    });
  }

  async adminUploadMedia(
    staff: StaffProfile,
    input: { filename: string; contentBase64: string; altText?: string },
    ip?: string,
  ) {
    const cleanB64 = input.contentBase64.replace(/^data:image\/[a-z0-9+.-]+;base64,/i, '');
    const buf = Buffer.from(cleanB64, 'base64');
    if (buf.length === 0 || buf.length > 3 * 1024 * 1024) {
      throw new DomainError('FILE_TOO_LARGE', 422, 'Image must be between 1 byte and 3 MB.');
    }
    const mimeType = detectImageMime(buf);
    if (!mimeType) {
      throw new DomainError(
        'INVALID_IMAGE',
        422,
        'Only PNG, JPEG, WebP, and GIF images are supported.',
      );
    }
    const safeFilename = input.filename.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120) || 'image';

    return this.db.tx(async (tx) => {
      const id = randomUUID();
      await tx.query(
        `INSERT INTO blog_media (id, filename, mime_type, size_bytes, alt_text, data_bytea, uploaded_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [id, safeFilename, mimeType, buf.length, input.altText?.trim() || null, buf, staff.id],
      );

      await this.audit.record(tx, staff, {
        action: 'blog.media_uploaded',
        entityType: 'blog_media',
        entityId: id,
        summary: `Uploaded blog image "${safeFilename}" (${Math.round(buf.length / 1024)} KB)`,
        ip,
      });

      return {
        id,
        filename: safeFilename,
        mimeType,
        sizeBytes: buf.length,
        altText: input.altText?.trim() || null,
        path: `/public/blog/media/${id}`,
      };
    });
  }

  async adminListMedia() {
    return this.db.tx(async (tx) => {
      const { rows } = await tx.query<{
        id: string;
        filename: string;
        mime_type: string;
        size_bytes: number;
        alt_text: string | null;
        created_at: Date;
      }>(
        `SELECT id, filename, mime_type, size_bytes, alt_text, created_at
           FROM blog_media
          ORDER BY created_at DESC
          LIMIT 50`,
      );
      return {
        media: rows.map((r) => ({
          id: r.id,
          filename: r.filename,
          mimeType: r.mime_type,
          sizeBytes: r.size_bytes,
          altText: r.alt_text,
          path: `/public/blog/media/${r.id}`,
          createdAt: r.created_at.toISOString(),
        })),
      };
    });
  }

  async adminListSubscribers() {
    return this.db.tx(async (tx) => {
      const { rows } = await tx.query<{
        id: string;
        email: string;
        name: string | null;
        locale: BlogLocale;
        source_slug: string | null;
        status: 'active' | 'unsubscribed';
        created_at: Date;
      }>(
        `SELECT id, email, name, locale, source_slug, status, created_at
           FROM blog_subscribers
          ORDER BY created_at DESC
          LIMIT 500`,
      );
      return {
        subscribers: rows.map((r) => ({
          id: r.id,
          email: r.email,
          name: r.name,
          locale: r.locale,
          sourceSlug: r.source_slug,
          status: r.status,
          createdAt: r.created_at.toISOString(),
        })),
      };
    });
  }

  async adminDeleteSubscriber(staff: StaffProfile, subscriberId: string, ip?: string) {
    return this.db.tx(async (tx) => {
      const res = await tx.query<{ email: string }>(
        `DELETE FROM blog_subscribers WHERE id = $1 RETURNING email`,
        [subscriberId],
      );
      if (res.rows.length === 0) throw new DomainError('NOT_FOUND', 404, 'Subscriber not found.');
      await this.audit.record(tx, staff, {
        action: 'blog.subscriber_deleted',
        entityType: 'blog_subscriber',
        entityId: subscriberId,
        summary: `Removed blog subscriber ${res.rows[0]!.email}`,
        ip,
      });
      return { ok: true };
    });
  }

  async adminListComments(status?: string) {
    return this.db.tx(async (tx) => {
      const { rows } = await tx.query<{
        id: string;
        post_id: string;
        post_title: string;
        post_slug: string;
        author_name: string;
        author_email: string | null;
        body: string;
        status: CommentStatus;
        created_at: Date;
      }>(
        `SELECT c.id, c.post_id, p.title AS post_title, p.slug AS post_slug,
                c.author_name, c.author_email, c.body, c.status, c.created_at
           FROM blog_comments c
           JOIN blog_posts p ON p.id = c.post_id
          WHERE ($1::text IS NULL OR c.status = $1)
          ORDER BY CASE WHEN c.status = 'pending' THEN 0 ELSE 1 END, c.created_at DESC
          LIMIT 100`,
        [status || null],
      );
      return {
        comments: rows.map((r) => ({
          id: r.id,
          postId: r.post_id,
          postTitle: r.post_title,
          postSlug: r.post_slug,
          authorName: r.author_name,
          authorEmail: r.author_email,
          body: r.body,
          status: r.status,
          createdAt: r.created_at.toISOString(),
        })),
      };
    });
  }

  async adminModerateComment(
    staff: StaffProfile,
    commentId: string,
    status: 'approved' | 'hidden',
    ip?: string,
  ) {
    return this.db.tx(async (tx) => {
      const res = await tx.query<{ id: string }>(
        `UPDATE blog_comments SET status = $2, moderated_by = $3 WHERE id = $1 RETURNING id`,
        [commentId, status, staff.id],
      );
      if (res.rows.length === 0) throw new DomainError('NOT_FOUND', 404, 'Comment not found.');
      await this.audit.record(tx, staff, {
        action: `blog.comment_${status}`,
        entityType: 'blog_comment',
        entityId: commentId,
        summary: `Marked blog comment ${commentId} as ${status}`,
        ip,
      });
      return { ok: true };
    });
  }
}
