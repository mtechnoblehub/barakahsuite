import { Icon } from '@barakah/ui';
import type { Metadata } from 'next';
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
  if (!tag) {
    return { title: 'Topic not found', robots: { index: false, follow: false } };
  }
  const canonical = `${SITE_URL}/blog/tag/${slug}`;
  return {
    title: `#${tag} — Barakah Suite Journal`,
    description: `All Barakah Suite articles tagged #${tag} — practical playbooks for Nigerian businesses and ethical organisations.`,
    alternates: { canonical },
  };
}

export default async function BlogTagPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const data = await fetchBlogPosts({ tagSlug: slug });
  if (!data.resolvedTag) notFound();

  const tagName = data.resolvedTag;

  return (
    <div className="blog-page">
      <PageHero
        kicker="Tag"
        title={
          <>
            <em>#</em>
            {tagName}
          </>
        }
        lead={`Articles, guides and tools tagged ${tagName}.`}
      >
        <div className="blog-hero-meta">
          <Link href="/blog" className="blog-hero-link">
            <Icon name="arrow-left" size="sm" />
            All articles
          </Link>
          <span>
            {data.posts.length} {data.posts.length === 1 ? 'article' : 'articles'}
          </span>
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
