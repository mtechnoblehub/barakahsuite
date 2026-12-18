import { Icon } from '@barakah/ui';
import { getTranslations } from 'next-intl/server';
import Link from 'next/link';
import { BlogPostCard } from '@/components/blog/post-card';
import { fetchBlogPosts } from '@/lib/blog';

/**
 * The newest articles on the home page: the featured one first, as the API orders them. Shows nothing
 * until there is something published, so the page never carries an empty block.
 */
export async function HomeBlogSection() {
  const [{ posts }, t] = await Promise.all([
    fetchBlogPosts({ limit: 3 }),
    getTranslations('home.blog'),
  ]);
  if (posts.length === 0) return null;

  return (
    <section className="section home-blog" aria-labelledby="home-blog-heading">
      <div className="wrap">
        <div className="blog-section-head">
          <div>
            <span className="section-kicker">{t('kicker')}</span>
            <h2 id="home-blog-heading">{t('title')}</h2>
            <p>{t('text')}</p>
          </div>
          <Link href="/blog" className="blog-text-link">
            {t('viewAll')}
            <Icon name="arrow-right" size="sm" />
          </Link>
        </div>
        <div className="blog-card-grid">
          {posts.slice(0, 3).map((p) => (
            <BlogPostCard key={p.id} post={p} />
          ))}
        </div>
      </div>
    </section>
  );
}
