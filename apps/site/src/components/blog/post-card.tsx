import { useLocale, useTranslations } from 'next-intl';
import Link from 'next/link';
import {
  authorInitials,
  blogCoverTone,
  formatBlogDate,
  resolveBlogMediaUrl,
  type PublicBlogPost,
} from '@/lib/blog';

export function BlogAvatar({
  name,
  url,
  size = 'sm',
}: {
  name: string;
  url?: string | null;
  size?: 'sm' | 'md' | 'lg';
}) {
  const src = resolveBlogMediaUrl(url);
  return (
    <span className={`blog-avatar blog-avatar--${size}`} aria-hidden="true">
      {src ? <img src={src} alt="" loading="lazy" /> : authorInitials(name)}
    </span>
  );
}

/** Artwork for a post without a cover image: the topic, large, on its own brand gradient. */
export function BlogCoverArt({ category }: { category: string }) {
  const t = useTranslations('blog');
  return (
    <div className={`blog-cover-art blog-cover-art--${blogCoverTone(category)}`} aria-hidden="true">
      <span className="blog-cover-art-kicker">{t('kicker')}</span>
      <span className="blog-cover-art-title">{category}</span>
    </div>
  );
}

/**
 * One post, as a card. The whole card is the link (its title stretches over it), so there is one tab
 * stop per post and no nested links.
 */
export function BlogPostCard({
  post,
  variant = 'grid',
  headingLevel = 3,
  eager = false,
}: {
  post: PublicBlogPost;
  variant?: 'grid' | 'featured' | 'compact';
  headingLevel?: 2 | 3;
  /** load the cover straight away: for the first card on a page */
  eager?: boolean;
}) {
  const t = useTranslations('blog');
  const locale = useLocale();
  const cover = resolveBlogMediaUrl(post.coverImageUrl);
  const H = headingLevel === 2 ? 'h2' : 'h3';
  const date = post.publishedAt ?? post.createdAt;
  return (
    <article className={`blog-post-card blog-post-card--${variant}`}>
      <div className="blog-post-card-media">
        {cover ? (
          <img
            src={cover}
            alt={post.coverImageAlt || ''}
            loading={eager ? 'eager' : 'lazy'}
            decoding="async"
          />
        ) : (
          <BlogCoverArt category={post.category} />
        )}
      </div>
      <div className="blog-post-card-body">
        <div className="blog-post-card-meta">
          <span className="blog-chip">{post.category}</span>
          {post.locale === 'ha' && (
            <span className="blog-chip blog-chip--muted" title={t('hausa')}>
              HA
            </span>
          )}
          <span>{t('minRead', { count: post.readingTimeMinutes })}</span>
        </div>
        <H className="blog-post-card-title">
          <Link href={`/blog/${post.slug}`} className="blog-post-card-link">
            {post.title}
          </Link>
        </H>
        {variant !== 'compact' && <p className="blog-post-card-excerpt">{post.excerpt}</p>}
        <div className="blog-post-card-foot">
          <BlogAvatar name={post.authorName} url={post.authorAvatarUrl} />
          <span className="blog-post-card-author">{post.authorName}</span>
          <span aria-hidden="true">·</span>
          <time dateTime={date}>{formatBlogDate(date, 'short', locale)}</time>
        </div>
      </div>
    </article>
  );
}
