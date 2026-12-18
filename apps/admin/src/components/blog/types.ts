import type { Tone } from '@barakah/ui';

export type BlogStatus = 'draft' | 'scheduled' | 'published' | 'archived';
export type BlogLocale = 'en' | 'ha';

export interface BlogFaqItem {
  question: string;
  answer: string;
}

export interface BlogPost {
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

export interface BlogComment {
  id: string;
  postId: string;
  postTitle: string;
  postSlug: string;
  authorName: string;
  authorEmail: string | null;
  body: string;
  status: 'pending' | 'approved' | 'hidden';
  createdAt: string;
}

export interface BlogSubscriber {
  id: string;
  email: string;
  name: string | null;
  locale: BlogLocale;
  sourceSlug: string | null;
  status: 'active' | 'unsubscribed';
  createdAt: string;
}

export interface BlogMedia {
  id: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  altText: string | null;
  path: string;
  createdAt: string;
}

export interface BlogListResponse {
  summary: {
    published: number;
    scheduled: number;
    drafts: number;
    totalViews: number;
    totalLikes: number;
    totalCtaClicks: number;
    totalLeads: number;
    pendingComments: number;
    activeSubscribers: number;
  };
  posts: BlogPost[];
}

export const BLOG_CATEGORIES = [
  'Ethical Finance',
  'Zakah & Waqf',
  'MSME Growth',
  'Accounting & Tax',
  'HR & Payroll',
  'Product Updates',
];

export const BLOG_SITE_URL = (
  process.env.NEXT_PUBLIC_SITE_URL ?? 'https://barakahsuite.com'
).replace(/\/$/, '');

export const STATUS_LABEL: Record<BlogStatus, string> = {
  draft: 'Draft',
  scheduled: 'Scheduled',
  published: 'Published',
  archived: 'Archived',
};

export const STATUS_TONE: Record<BlogStatus, Tone> = {
  published: 'success',
  scheduled: 'info',
  draft: 'warning',
  archived: 'neutral',
};

export function toBlogSlug(v: string): string {
  return v
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 96);
}

/** "3 min ago", "yesterday", "12 Dec": short, for lists. */
export function relativeTime(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return '';
  const t = new Date(iso).getTime();
  const s = Math.round((now - t) / 1000);
  if (s < 0) {
    const ahead = -s;
    if (ahead < 3600) return `in ${Math.max(1, Math.round(ahead / 60))} min`;
    if (ahead < 86_400) return `in ${Math.round(ahead / 3600)} h`;
    return new Date(iso).toLocaleDateString('en-NG', { day: 'numeric', month: 'short' });
  }
  if (s < 45) return 'just now';
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))} min ago`;
  if (s < 86_400) return `${Math.round(s / 3600)} h ago`;
  if (s < 172_800) return 'yesterday';
  if (s < 604_800) return `${Math.round(s / 86_400)} days ago`;
  return new Date(iso).toLocaleDateString('en-NG', {
    day: 'numeric',
    month: 'short',
    ...(new Date(iso).getFullYear() !== new Date(now).getFullYear() ? { year: 'numeric' } : {}),
  });
}

export function resolveMediaUrl(apiUrl: string, url: string | null | undefined): string | null {
  if (!url) return null;
  return url.startsWith('/public/blog/media/') ? `${apiUrl}${url}` : url;
}
