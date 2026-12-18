import { API_URL } from './config';

export interface PublicBlogFaq {
  question: string;
  answer: string;
}

export interface PublicBlogPost {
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
  faqs: PublicBlogFaq[];
  locale: 'en' | 'ha';
  translationSlug: string | null;
  readingTimeMinutes: number;
  featured: boolean;
  seoTitle: string | null;
  seoDescription: string | null;
  seoKeywords: string[];
  canonicalUrl: string | null;
  viewsCount: number;
  likesCount: number;
  ctaClicksCount: number;
  leadsCount: number;
  publishedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PublicBlogComment {
  id: string;
  authorName: string;
  body: string;
  createdAt: string;
}

export function slugifyBlogTerm(text: string): string {
  return (
    text
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 96) || 'topic'
  );
}

export function resolveBlogMediaUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  if (url.startsWith('/public/blog/media/')) {
    return `${API_URL}${url}`;
  }
  return url;
}

export function stripMarkdownForSpeech(markdown: string): string {
  return markdown
    .replace(/\[\[calculator:[a-z]+\]\]/gi, '')
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^>\s*/gm, '')
    .replace(/\|/g, ' ')
    .replace(/[*_`~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function formatBlogDate(iso: string | null, style: 'long' | 'short' = 'long'): string {
  if (!iso) return '';
  return new Date(iso).toLocaleDateString('en-NG', {
    year: 'numeric',
    month: style === 'long' ? 'long' : 'short',
    day: 'numeric',
  });
}

/** Up to two initials, for an author without a photo. */
export function authorInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  return (
    ((parts[0]?.[0] ?? '') + (parts.length > 1 ? (parts.at(-1)?.[0] ?? '') : '')).toUpperCase() ||
    'B'
  );
}

/**
 * Posts without a cover still get artwork: a brand gradient picked from the category, so a topic keeps
 * its colour across the blog and the grid never shows an empty box.
 */
const COVER_TONES = ['forest', 'gold', 'emerald', 'night', 'sage'] as const;
export type BlogCoverTone = (typeof COVER_TONES)[number];
export function blogCoverTone(category: string): BlogCoverTone {
  let h = 0;
  for (const ch of category) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return COVER_TONES[h % COVER_TONES.length]!;
}

export async function fetchBlogPosts(params?: {
  categorySlug?: string;
  tagSlug?: string;
  locale?: 'en' | 'ha';
  limit?: number;
}): Promise<{
  posts: PublicBlogPost[];
  categories: Array<{ category: string; slug: string; count: number }>;
  tags: string[];
  total: number;
  resolvedCategory?: string | null;
  resolvedTag?: string | null;
}> {
  try {
    const qs = new URLSearchParams();
    qs.set('limit', String(params?.limit ?? 60));
    if (params?.categorySlug) qs.set('categorySlug', params.categorySlug);
    if (params?.tagSlug) qs.set('tagSlug', params.tagSlug);
    if (params?.locale) qs.set('locale', params.locale);
    const res = await fetch(`${API_URL}/public/blog/posts?${qs}`, {
      next: { revalidate: 60 },
    });
    if (!res.ok) return { posts: [], categories: [], tags: [], total: 0 };
    return (await res.json()) as {
      posts: PublicBlogPost[];
      categories: Array<{ category: string; slug: string; count: number }>;
      tags: string[];
      total: number;
      resolvedCategory?: string | null;
      resolvedTag?: string | null;
    };
  } catch {
    return { posts: [], categories: [], tags: [], total: 0 };
  }
}

export async function fetchBlogPost(slug: string): Promise<{
  post: PublicBlogPost;
  comments: PublicBlogComment[];
  related: PublicBlogPost[];
} | null> {
  try {
    const res = await fetch(`${API_URL}/public/blog/posts/${encodeURIComponent(slug)}`, {
      cache: 'no-store',
    });
    if (!res.ok) return null;
    return (await res.json()) as {
      post: PublicBlogPost;
      comments: PublicBlogComment[];
      related: PublicBlogPost[];
    };
  } catch {
    return null;
  }
}

export async function fetchBlogSitemap(): Promise<{
  entries: Array<{ slug: string; updatedAt: string }>;
  categories: Array<{ slug: string; updatedAt: string }>;
  tags: Array<{ slug: string; updatedAt: string }>;
}> {
  try {
    const res = await fetch(`${API_URL}/public/blog/sitemap`, { next: { revalidate: 300 } });
    if (!res.ok) return { entries: [], categories: [], tags: [] };
    const data = (await res.json()) as {
      entries?: Array<{ slug: string; updatedAt: string }>;
      categories?: Array<{ slug: string; updatedAt: string }>;
      tags?: Array<{ slug: string; updatedAt: string }>;
    };
    return {
      entries: data.entries ?? [],
      categories: data.categories ?? [],
      tags: data.tags ?? [],
    };
  } catch {
    return { entries: [], categories: [], tags: [] };
  }
}
