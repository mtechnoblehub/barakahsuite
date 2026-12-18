import type { Metadata } from 'next';
import { Icon } from '@barakah/ui';
import { PageHero } from '@/components/page-hero';
import { BlogCtaBanner } from '@/components/blog/blog-cta-banner';
import { BlogNewsletterCard } from '@/components/blog/blog-calculators';
import { fetchBlogPosts } from '@/lib/blog';
import { SITE_URL } from '@/lib/config';
import { BlogIndexClient } from './blog-index-client';
import { toJsonLd } from '@/lib/json-ld';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Blog & Insights',
  description:
    'Practical guides on ethical business finance, MSME bookkeeping, Zakah & Waqf fund accounting, payroll compliance, and growth in Nigeria.',
  alternates: {
    canonical: `${SITE_URL}/blog`,
    types: { 'application/rss+xml': `${SITE_URL}/blog/rss.xml` },
  },
  openGraph: {
    title: 'Barakah Suite Blog & Insights',
    description:
      'Practical guides on ethical business finance, MSME bookkeeping, Zakah & Waqf fund accounting, and growth in Nigeria.',
    url: `${SITE_URL}/blog`,
    type: 'website',
  },
};

export default async function BlogIndexPage({
  searchParams,
}: {
  searchParams: Promise<{ topic?: string; q?: string }>;
}) {
  const [{ posts, categories }, sp] = await Promise.all([fetchBlogPosts(), searchParams]);

  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'Blog',
    name: 'Barakah Suite Blog & Insights',
    description:
      'Practical guides on ethical business finance, MSME bookkeeping, Zakah & Waqf fund accounting, and growth in Nigeria.',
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
        kicker="Barakah Suite Journal"
        title={
          <>
            Insights for ethical businesses <em>&amp; foundations</em>
          </>
        }
        lead="Practical guides, calculators and compliance playbooks for Nigerian MSMEs, accountants and Islamic foundations."
      >
        <div className="blog-hero-meta">
          <span>
            {posts.length} {posts.length === 1 ? 'article' : 'articles'}
          </span>
          <a href="/blog/rss.xml" className="blog-hero-link">
            <Icon name="rss" size="sm" />
            RSS feed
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
