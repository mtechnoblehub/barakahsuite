import { blogOutline, BlogProse, Icon, type BlogProseRender, parseBlogMarkdown } from '@barakah/ui';
import type { Metadata } from 'next';
import { getLocale, getTranslations } from 'next-intl/server';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import {
  BlogCtaCard,
  BlogNewsletterCard,
  MurabahaCalculatorWidget,
  PayrollCalculatorWidget,
  ZakahCalculatorWidget,
} from '@/components/blog/blog-calculators';
import { BlogAvatar, BlogPostCard } from '@/components/blog/post-card';
import {
  fetchBlogPost,
  formatBlogDate,
  resolveBlogMediaUrl,
  slugifyBlogTerm,
  stripMarkdownForSpeech,
} from '@/lib/blog';
import { APP_URL, SITE_URL } from '@/lib/config';
import { toJsonLd } from '@/lib/json-ld';
import {
  ArticleActions,
  ArticleComments,
  ArticleFeedback,
  MobileTableOfContents,
  ReadingProgressBar,
  TableOfContents,
} from './blog-article-interactive';

export const dynamic = 'force-dynamic';

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>;
}): Promise<Metadata> {
  const { slug } = await params;
  const data = await fetchBlogPost(slug);
  if (!data) {
    const t = await getTranslations('blog.article');
    return { title: t('notFound'), robots: { index: false, follow: false } };
  }
  const { post } = data;
  const title = post.seoTitle || post.title;
  const description = post.seoDescription || post.excerpt;
  const canonical = post.canonicalUrl || `${SITE_URL}/blog/${post.slug}`;
  const coverUrl = resolveBlogMediaUrl(post.coverImageUrl);
  const ogImage = coverUrl || `${SITE_URL}/blog/${post.slug}/opengraph-image`;

  const languages: Record<string, string> = {
    [post.locale]: canonical,
  };
  if (post.translationSlug) {
    const otherLocale = post.locale === 'en' ? 'ha' : 'en';
    languages[otherLocale] = `${SITE_URL}/blog/${post.translationSlug}`;
  }

  return {
    title,
    description,
    keywords: post.seoKeywords.length ? post.seoKeywords : post.tags,
    alternates: {
      canonical,
      languages,
      types: { 'application/rss+xml': `${SITE_URL}/blog/rss.xml` },
    },
    openGraph: {
      type: 'article',
      title,
      description,
      url: canonical,
      locale: post.locale === 'ha' ? 'ha_NG' : 'en_NG',
      publishedTime: post.publishedAt ?? post.createdAt,
      modifiedTime: post.updatedAt,
      authors: [post.authorName],
      tags: post.tags,
      images: [{ url: ogImage, width: 1200, height: 630, alt: post.coverImageAlt || post.title }],
    },
    twitter: {
      card: 'summary_large_image',
      title,
      description,
      images: [ogImage],
    },
  };
}

/** How the shared article renderer draws links, images and calculators on the public site. */
const PROSE_RENDER: BlogProseRender = {
  link: (href, children, key) =>
    href.startsWith('/') ? (
      <Link key={key} href={href}>
        {children}
      </Link>
    ) : (
      <a key={key} href={href} target="_blank" rel="noopener noreferrer">
        {children}
      </a>
    ),
  imageSrc: (src) => resolveBlogMediaUrl(src) ?? src,
  calculator: (kind, key) =>
    kind === 'zakah' ? (
      <ZakahCalculatorWidget key={key} />
    ) : kind === 'murabaha' ? (
      <MurabahaCalculatorWidget key={key} />
    ) : (
      <PayrollCalculatorWidget key={key} />
    ),
};

export default async function BlogArticlePage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const data = await fetchBlogPost(slug);
  if (!data) notFound();

  const { post, comments, related } = data;
  const [t, locale] = await Promise.all([getTranslations('blog'), getLocale()]);
  const blocks = parseBlogMarkdown(post.contentMd);
  const headings = blogOutline(blocks);
  const articleUrl = post.canonicalUrl || `${SITE_URL}/blog/${post.slug}`;
  const categorySlug = slugifyBlogTerm(post.category);
  const coverUrl = resolveBlogMediaUrl(post.coverImageUrl);
  const ogImage = coverUrl || `${SITE_URL}/blog/${post.slug}/opengraph-image`;
  const speechText = `${post.title}. ${post.excerpt}. ${stripMarkdownForSpeech(post.contentMd)}`;

  const articleLd = {
    '@context': 'https://schema.org',
    '@type': 'BlogPosting',
    headline: post.seoTitle || post.title,
    description: post.seoDescription || post.excerpt,
    url: articleUrl,
    inLanguage: post.locale === 'ha' ? 'ha-NG' : 'en-NG',
    datePublished: post.publishedAt ?? post.createdAt,
    dateModified: post.updatedAt,
    articleSection: post.category,
    keywords: (post.seoKeywords.length ? post.seoKeywords : post.tags).join(', '),
    author: {
      '@type': 'Person',
      name: post.authorName,
      ...(post.authorRole ? { jobTitle: post.authorRole } : {}),
      ...(post.authorLinkedinUrl ? { sameAs: [post.authorLinkedinUrl] } : {}),
    },
    publisher: {
      '@type': 'Organization',
      name: 'Barakah Suite',
      url: SITE_URL,
      logo: { '@type': 'ImageObject', url: `${SITE_URL}/icon-512.png` },
    },
    image: ogImage,
    mainEntityOfPage: { '@type': 'WebPage', '@id': articleUrl },
  };

  const breadcrumbLd = {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: 'Home', item: SITE_URL },
      { '@type': 'ListItem', position: 2, name: t('article.blog'), item: `${SITE_URL}/blog` },
      {
        '@type': 'ListItem',
        position: 3,
        name: post.category,
        item: `${SITE_URL}/blog/category/${categorySlug}`,
      },
      { '@type': 'ListItem', position: 4, name: post.title, item: articleUrl },
    ],
  };

  const faqLd =
    post.faqs.length > 0
      ? {
          '@context': 'https://schema.org',
          '@type': 'FAQPage',
          mainEntity: post.faqs.map((f) => ({
            '@type': 'Question',
            name: f.question,
            acceptedAnswer: { '@type': 'Answer', text: f.answer },
          })),
        }
      : null;

  const published = post.publishedAt ?? post.createdAt;
  const edited =
    post.publishedAt &&
    new Date(post.updatedAt).getTime() - new Date(post.publishedAt).getTime() > 86_400_000
      ? post.updatedAt
      : null;

  return (
    <div className="blog-article-page" id="top">
      <ReadingProgressBar />
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: toJsonLd(articleLd) }}
      />
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: toJsonLd(breadcrumbLd) }}
      />
      {faqLd && (
        <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: toJsonLd(faqLd) }} />
      )}

      <article className="blog-article" lang={post.locale === 'ha' ? 'ha' : undefined}>
        <header className="blog-article-header">
          <nav className="blog-crumbs" aria-label={t('article.blog')}>
            <Link href="/blog">{t('article.blog')}</Link>
            <Icon name="chevron-right" size="sm" />
            <Link href={`/blog/category/${categorySlug}`}>{post.category}</Link>
          </nav>

          <h1>{post.title}</h1>
          {post.subtitle && <p className="blog-article-dek">{post.subtitle}</p>}

          <div className="blog-byline">
            <div className="blog-byline-author">
              <BlogAvatar name={post.authorName} url={post.authorAvatarUrl} size="md" />
              <div>
                <strong>{post.authorName}</strong>
                <div className="blog-byline-meta">
                  <time dateTime={published}>{formatBlogDate(published, 'long', locale)}</time>
                  <span aria-hidden="true">·</span>
                  <span>{t('minRead', { count: post.readingTimeMinutes })}</span>
                  {edited && (
                    <>
                      <span aria-hidden="true">·</span>
                      <time dateTime={edited}>
                        {t('article.updated', { date: formatBlogDate(edited, 'short', locale) })}
                      </time>
                    </>
                  )}
                </div>
              </div>
            </div>
            <ArticleActions url={articleUrl} title={post.title} speechText={speechText} />
          </div>

          {post.translationSlug && (
            <Link href={`/blog/${post.translationSlug}`} className="blog-translation">
              <Icon name="globe" size="sm" />
              {post.locale === 'en' ? 'Karanta wannan da Hausa' : 'Read this in English'}
            </Link>
          )}
        </header>

        {coverUrl && (
          <figure className="blog-article-cover">
            <img
              src={coverUrl}
              alt={post.coverImageAlt || ''}
              fetchPriority="high"
              decoding="async"
            />
          </figure>
        )}

        <div className="blog-article-body">
          <aside className="blog-article-rail">
            <TableOfContents headings={headings} />
          </aside>

          <div className="blog-article-main">
            <MobileTableOfContents headings={headings} />

            {post.keyTakeaways.length > 0 && (
              <aside className="blog-takeaways" aria-labelledby="takeaways-heading">
                <h2 id="takeaways-heading">
                  <Icon name="sparkles" size="sm" />
                  {t('article.takeaways')}
                </h2>
                <ul>
                  {post.keyTakeaways.map((point, idx) => (
                    <li key={idx}>
                      <Icon name="circle-check" size="sm" />
                      <span>{point}</span>
                    </li>
                  ))}
                </ul>
              </aside>
            )}

            <BlogProse blocks={blocks} render={PROSE_RENDER} />

            {post.faqs.length > 0 && (
              <section className="blog-faq" aria-labelledby="faq-heading">
                <h2 id="faq-heading">{t('article.faq')}</h2>
                {post.faqs.map((faq, idx) => (
                  <details key={idx} className="blog-faq-item">
                    <summary>
                      {faq.question}
                      <Icon name="plus" size="sm" />
                    </summary>
                    <p>{faq.answer}</p>
                  </details>
                ))}
              </section>
            )}

            {post.tags.length > 0 && (
              <ul className="blog-tag-list" aria-label={t('article.tags')}>
                {post.tags.map((t) => (
                  <li key={t}>
                    <Link href={`/blog/tag/${slugifyBlogTerm(t)}`}>{t}</Link>
                  </li>
                ))}
              </ul>
            )}

            <ArticleFeedback
              slug={post.slug}
              title={post.title}
              url={articleUrl}
              initialLikes={post.likesCount}
            />

            <aside className="blog-author" aria-label={t('article.aboutAuthor')}>
              <BlogAvatar name={post.authorName} url={post.authorAvatarUrl} size="lg" />
              <div>
                <span className="blog-kicker">{t('article.writtenBy')}</span>
                <h2>{post.authorName}</h2>
                {post.authorRole && <p className="blog-author-role">{post.authorRole}</p>}
                {post.authorBio && <p>{post.authorBio}</p>}
                {post.authorLinkedinUrl && (
                  <a href={post.authorLinkedinUrl} target="_blank" rel="noopener noreferrer">
                    {t('article.linkedin')}
                    <Icon name="arrow-up-right" size="sm" />
                  </a>
                )}
              </div>
            </aside>

            <BlogCtaCard
              slug={post.slug}
              category={post.category}
              trialHref={`${APP_URL}/signup`}
            />

            <ArticleComments slug={post.slug} initialComments={comments} />
          </div>
        </div>
      </article>

      {related.length > 0 && (
        <section className="blog-related" aria-labelledby="related-heading">
          <div className="wrap">
            <div className="blog-section-head">
              <h2 id="related-heading">{t('article.keepReading')}</h2>
              <Link href={`/blog/category/${categorySlug}`} className="blog-text-link">
                {t('article.moreIn', { category: post.category })}
                <Icon name="arrow-right" size="sm" />
              </Link>
            </div>
            <div className="blog-card-grid">
              {related.slice(0, 3).map((item) => (
                <BlogPostCard key={item.id} post={item} />
              ))}
            </div>
          </div>
        </section>
      )}

      <div className="wrap blog-article-foot">
        <BlogNewsletterCard sourceSlug={post.slug} locale={post.locale} />
      </div>
    </div>
  );
}
