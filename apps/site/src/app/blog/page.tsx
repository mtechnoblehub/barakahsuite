import type { Metadata } from 'next';
import { Icon } from '@barakah/ui';
import { getTranslations } from 'next-intl/server';
import { PageHero } from '@/components/page-hero';
import { BlogCtaBanner } from '@/components/blog/blog-cta-banner';
import { BlogNewsletterCard } from '@/components/blog/blog-calculators';
import { fetchBlogPosts } from '@/lib/blog';
import { SITE_URL } from '@/lib/config';
import { BlogIndexClient } from './blog-index-client';
import { toJsonLd } from '@/lib/json-ld';

export const dynamic = 'force-dynamic';

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations('blog');
  return {
    title: t('metaTitle'),
    description: t('metaDescription'),
    alternates: {
      canonical: `${SITE_URL}/blog`,
      types: { 'application/rss+xml': `${SITE_URL}/blog/rss.xml` },
    },
    openGraph: {
      title: t('ogTitle'),
      description: t('metaDescription'),
      url: `${SITE_URL}/blog`,
      type: 'website',
    },
  };
}

export default async function BlogIndexPage({
  searchParams,
}: {
  searchParams: Promise<{ topic?: string; q?: string }>;
}) {
  const [{ posts, categories }, sp, t] = await Promise.all([
    fetchBlogPosts(),
    searchParams,
    getTranslations('blog'),
  ]);

  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'Blog',
    name: t('ogTitle'),
    description: t('metaDescription'),
    url: `${SITE_URL}/blog`,
    publisher: {
      '@type': 'Organization',
      name: 'Barakah Suite',
      url: SITE_URL,
    },
    blogPost: posts.slice(0, 10).map((p) => ({
      '@type': 'BlogPosting',
      headline: p.title,
      url: `${SITE_URL}/blog/${p.slug}`,
      datePublished: p.publishedAt ?? p.createdAt,
      author: { '@type': 'Person', name: p.authorName },
    })),
  };

  return (
    <div className="blog-page">
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: toJsonLd(jsonLd) }} />
      <PageHero
        kicker={t('kicker')}
        title={t.rich('heroTitle', { em: (c) => <em>{c}</em> })}
        lead={t('lead')}
      >
        <div className="blog-hero-meta">
          <span>{t('articleCount', { count: posts.length })}</span>
          <a href="/blog/rss.xml" className="blog-hero-link">
            <Icon name="rss" size="sm" />
            {t('rss')}
          </a>
        </div>
      </PageHero>

      <BlogIndexClient
        posts={posts}
        categories={categories}
        initialTopic={sp.topic ?? ''}
        initialQuery={sp.q ?? ''}
      />

      <div className="wrap blog-index-foot">
        <BlogNewsletterCard />
        <BlogCtaBanner />
      </div>
    </div>
  );
}
