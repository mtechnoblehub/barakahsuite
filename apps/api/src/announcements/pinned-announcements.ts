import { z } from 'zod';

export type Audience = 'businesses' | 'partners' | 'everyone';

/** What a business or partner sees: the live banners for them, newest first. */
export interface PinnedAnnouncement {
  id: string;
  style: 'news' | 'warning' | 'update';
  title: string;
  body: string;
  linkUrl: string | null;
  linkLabel: string | null;
  createdAt: string;
}

export const LIVE_SQL = `SELECT id, style, title, body, link_url, link_label, created_at::text
  FROM pinned_announcements
 WHERE ended_at IS NULL AND audience IN ($1, 'everyone')
 ORDER BY created_at DESC
 LIMIT 5`;

export const toView = (r: Record<string, unknown>): PinnedAnnouncement => ({
  id: r.id as string,
  style: r.style as PinnedAnnouncement['style'],
  title: r.title as string,
  body: r.body as string,
  linkUrl: (r.link_url as string | null) ?? null,
  linkLabel: (r.link_label as string | null) ?? null,
  createdAt: r.created_at as string,
});

export const createPinnedSchema = z
  .object({
    audience: z.enum(['businesses', 'partners', 'everyone']),
    style: z.enum(['news', 'warning', 'update']).default('news'),
    title: z.string().trim().min(2).max(120),
    body: z.string().trim().min(2).max(600),
    link: z
      .object({
        url: z
          .string()
          .trim()
          .max(500)
          .regex(/^(https:\/\/|\/)/, 'Use a full https:// address or a path such as /referrals'),
        label: z.string().trim().min(2).max(40),
      })
      .strict()
      .optional(),
  })
  .strict();
