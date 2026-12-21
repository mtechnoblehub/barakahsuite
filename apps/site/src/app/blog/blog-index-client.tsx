'use client';

import { Icon } from '@barakah/ui';
import { useTranslations } from 'next-intl';
import { useEffect, useMemo, useState } from 'react';
import { BlogPostCard } from '@/components/blog/post-card';
import type { PublicBlogPost } from '@/lib/blog';

const PAGE = 9;

type Category = { category: string; slug: string; count: number };

export function BlogIndexClient({
  posts,
  categories,
  initialTopic = '',
  initialQuery = '',
}: {
  posts: PublicBlogPost[];
  categories: Category[];
  initialTopic?: string;
  initialQuery?: string;
}) {
  const t = useTranslations('blog');
  const [topic, setTopic] = useState(
    categories.some((c) => c.slug === initialTopic) ? initialTopic : '',
  );
  const [locale, setLocale] = useState<'all' | 'en' | 'ha'>('all');
  const [query, setQuery] = useState(initialQuery);
  const [shown, setShown] = useState(PAGE);

  const hasHausa = useMemo(() => posts.some((p) => p.locale === 'ha'), [posts]);
  const activeCategory = categories.find((c) => c.slug === topic)?.category ?? null;
  const q = query.trim().toLowerCase();
  const filtering = Boolean(activeCategory || q || locale !== 'all');

  // keep the view in the address bar, so a filtered list can be shared or bookmarked
  useEffect(() => {
    const url = new URL(window.location.href);
    if (topic) url.searchParams.set('topic', topic);
    else url.searchParams.delete('topic');
    if (q) url.searchParams.set('q', query.trim());
    else url.searchParams.delete('q');
    window.history.replaceState(null, '', url);
  }, [topic, q, query]);

  useEffect(() => setShown(PAGE), [topic, q, locale]);

  const filtered = useMemo(
    () =>
      posts.filter((p) => {
        if (activeCategory && p.category !== activeCategory) return false;
        if (locale !== 'all' && p.locale !== locale) return false;
        if (!q) return true;
        return (
          p.title.toLowerCase().includes(q) ||
          p.excerpt.toLowerCase().includes(q) ||
          p.category.toLowerCase().includes(q) ||
          p.tags.some((t) => t.toLowerCase().includes(q))
        );
      }),
    [posts, activeCategory, locale, q],
  );

  const featured = filtering ? null : (filtered.find((p) => p.featured) ?? filtered[0] ?? null);
  const rest = featured ? filtered.filter((p) => p.id !== featured.id) : filtered;
  const visible = rest.slice(0, shown);

  function reset() {
    setTopic('');
    setQuery('');
    setLocale('all');
  }

  if (posts.length === 0) {
    return (
      <div className="wrap blog-empty">
        <span className="blog-empty-icon">
          <Icon name="book-open-text" />
        </span>
        <h2>{t('emptyTitle')}</h2>
        <p>{t('emptyText')}</p>
      </div>
    );
  }

  return (
    <>
      {featured && (
        <section className="wrap blog-featured-wrap" aria-label={t('featured')}>
          <BlogPostCard post={featured} variant="featured" headingLevel={2} eager />
        </section>
      )}

      <div className="blog-filterbar">
        <div className="wrap blog-filterbar-inner">
          <nav className="blog-topics" aria-label={t('topics')}>
            <button
              type="button"
              className="blog-topic"
              aria-pressed={!topic}
              onClick={() => setTopic('')}
            >
              {t('all')}
            </button>
            {categories.map((c) => (
              <button
                key={c.slug}
                type="button"
                className="blog-topic"
                aria-pressed={topic === c.slug}
                onClick={() => setTopic(topic === c.slug ? '' : c.slug)}
              >
                {c.category}
              </button>
            ))}
          </nav>
          <div className="blog-filterbar-tools">
            {hasHausa && (
              <div className="blog-segmented" role="group" aria-label={t('language')}>
                {(
                  [
                    ['all', t('all')],
                    ['en', 'EN'],
                    ['ha', 'HA'],
                  ] as const
                ).map(([k, label]) => (
                  <button
                    key={k}
                    type="button"
                    aria-pressed={locale === k}
                    onClick={() => setLocale(k)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            )}
            <label className="blog-search">
              <Icon name="search" size="sm" />
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={t('search')}
                aria-label={t('search')}
              />
            </label>
          </div>
        </div>
      </div>

      <section className="wrap blog-list" aria-live="polite">
        {filtering && (
          <div className="blog-list-head">
            <p>
              {t.rich('resultCount', {
                count: filtered.length,
                b: (c) => <strong>{c}</strong>,
              })}
              {activeCategory && (
                <>
                  {' '}
                  {t.rich('inCategory', {
                    category: activeCategory,
                    b: (c) => <strong>{c}</strong>,
                  })}
                </>
              )}
              {q && (
                <> {t.rich('matching', { query: query.trim(), b: (c) => <strong>{c}</strong> })}</>
              )}
            </p>
            <button type="button" className="blog-text-btn" onClick={reset}>
              {t('clearFilters')}
            </button>
          </div>
        )}

        {filtered.length === 0 ? (
          <div className="blog-empty">
            <span className="blog-empty-icon">
              <Icon name="search" />
            </span>
            <h2>{t('noMatchTitle')}</h2>
            <p>{t('noMatchText')}</p>
            <button type="button" className="btn btn-secondary" onClick={reset}>
              {t('showAll')}
            </button>
          </div>
        ) : (
          <>
            {!filtering && rest.length > 0 && <h2 className="blog-list-title">{t('latest')}</h2>}
            <div className="blog-card-grid">
              {visible.map((p) => (
                <BlogPostCard key={p.id} post={p} />
              ))}
            </div>
            {rest.length > shown && (
              <div className="blog-more">
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => setShown((n) => n + PAGE)}
                >
                  {t('loadMore')}
                </button>
                <span>{t('showing', { shown: visible.length, total: rest.length })}</span>
              </div>
            )}
          </>
        )}
      </section>
    </>
  );
}
