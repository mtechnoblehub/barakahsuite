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

export const dynamic = 'force-dynamic';

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>;
}): Promise<Metadata> {
  const { slug } = await params;
  const data = await fetchBlogPosts({ tagSlug: slug });
  const tag = data.resolvedTag;
  const t = await getTranslations('blog.tag');
  if (!tag) {
    return { title: t('notFound'), robots: { index: false, follow: false } };
  }
  const canonical = `${SITE_URL}/blog/tag/${slug}`;
  return {
    title: t('metaTitle', { tag }),
    description: t('metaDescription', { tag }),
    alternates: { canonical },
  };
}

export default async function BlogTagPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const data = await fetchBlogPosts({ tagSlug: slug });
  if (!data.resolvedTag) notFound();
  const t = await getTranslations('blog');

  const tagName = data.resolvedTag;

  return (
    <div className="blog-page">
      <PageHero
        kicker={t('tag.kicker')}
        title={
          <>
            <em>#</em>
            {tagName}
          </>
        }
        lead={t('tag.lead', { tag: tagName })}
      >
        <div className="blog-hero-meta">
          <Link href="/blog" className="blog-hero-link">
            <Icon name="arrow-left" size="sm" />
            {t('allArticles')}
          </Link>
          <span>{t('articleCount', { count: data.posts.length })}</span>
        </div>
      </PageHero>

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
