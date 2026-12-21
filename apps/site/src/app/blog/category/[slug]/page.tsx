import { Icon } from '@barakah/ui';
import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { BlogNewsletterCard } from '@/components/blog/blog-calculators';
import { PageHero } from '@/components/page-hero';
import { BlogPostCard } from '@/components/blog/post-card';
import { fetchBlogPosts } from '@/lib/blog';
import { SITE_URL } from '@/lib/config';
import { toJsonLd } from '@/lib/json-ld';

export const dynamic = 'force-dynamic';

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>;
}): Promise<Metadata> {
  const { slug } = await params;
  const data = await fetchBlogPosts({ categorySlug: slug });
  const name = data.resolvedCategory;
  const t = await getTranslations('blog.category');
  if (!name) {
    return { title: t('notFound'), robots: { index: false, follow: false } };
  }
  const canonical = `${SITE_URL}/blog/category/${slug}`;
  return {
    title: t('metaTitle', { category: name }),
    description: t('metaDescription', { category: name }),
    alternates: { canonical },
    openGraph: {
      type: 'website',
      title: t('ogTitle', { category: name }),
      description: t('ogDescription', { category: name }),
      url: canonical,
    },
  };
}

export default async function BlogCategoryPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const data = await fetchBlogPosts({ categorySlug: slug });
  if (!data.resolvedCategory) notFound();
  const t = await getTranslations('blog');

  const categoryName = data.resolvedCategory;
  const breadcrumbLd = {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: 'Home', item: SITE_URL },
      { '@type': 'ListItem', position: 2, name: t('article.blog'), item: `${SITE_URL}/blog` },
      {
        '@type': 'ListItem',
        position: 3,
        name: categoryName,
        item: `${SITE_URL}/blog/category/${slug}`,
      },
    ],
  };

  return (
    <div className="blog-page">
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: toJsonLd(breadcrumbLd) }}
      />
      <PageHero
        kicker={t('category.kicker')}
        title={categoryName}
        lead={t('category.lead', { category: categoryName })}
      >
        <div className="blog-hero-meta">
          <Link href="/blog" className="blog-hero-link">
            <Icon name="arrow-left" size="sm" />
            {t('allArticles')}
          </Link>
          <span>{t('articleCount', { count: data.posts.length })}</span>
        </div>
      </PageHero>

      <div className="blog-filterbar">
        <div className="wrap blog-filterbar-inner">
          <nav className="blog-topics" aria-label={t('topics')}>
            <Link href="/blog" className="blog-topic">
              {t('all')}
            </Link>
            {data.categories.map((c) => (
              <Link
                key={c.slug}
                href={`/blog/category/${c.slug}`}
                className="blog-topic"
                aria-current={c.slug === slug ? 'page' : undefined}
              >
                {c.category}
              </Link>
            ))}
          </nav>
        </div>
      </div>

      <section className="wrap blog-list">
        <div className="blog-card-grid">
          {data.posts.map((post, i) => (
            <BlogPostCard key={post.id} post={post} headingLevel={2} eager={i < 3} />
          ))}
        </div>
      </section>

      <div className="wrap blog-index-foot">
        <BlogNewsletterCard />
      </div>
    </div>
  );
}
