import type { MetadataRoute } from 'next';
import { fetchBlogSitemap } from '@/lib/blog';
import { SITE_URL } from '@/lib/config';

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const staticPages: MetadataRoute.Sitemap = [
    '',
    '/features',
    '/pricing',
    '/blog',
    '/contact',
    '/funding-terms',
    '/terms',
    '/privacy',
  ].map((p) => ({
    url: `${SITE_URL}${p}`,
    changeFrequency: p === '/blog' ? 'daily' : 'weekly',
    priority: p === '' ? 1 : p === '/blog' ? 0.9 : 0.8,
  }));

  const { entries, categories, tags } = await fetchBlogSitemap();

  const postPages: MetadataRoute.Sitemap = entries.map((e) => ({
    url: `${SITE_URL}/blog/${e.slug}`,
    lastModified: new Date(e.updatedAt),
    changeFrequency: 'weekly',
    priority: 0.85,
  }));

  const categoryPages: MetadataRoute.Sitemap = categories.map((c) => ({
    url: `${SITE_URL}/blog/category/${c.slug}`,
    lastModified: new Date(c.updatedAt),
    changeFrequency: 'weekly',
    priority: 0.75,
  }));

  const tagPages: MetadataRoute.Sitemap = tags.map((t) => ({
    url: `${SITE_URL}/blog/tag/${t.slug}`,
    lastModified: new Date(t.updatedAt),
    changeFrequency: 'weekly',
    priority: 0.65,
  }));

  return [...staticPages, ...postPages, ...categoryPages, ...tagPages];
}
