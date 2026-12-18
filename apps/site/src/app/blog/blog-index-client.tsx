'use client';

import { Icon } from '@barakah/ui';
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
        <h2>Our first articles are on the way</h2>
        <p>Subscribe below and we will send you the first guide as soon as it is published.</p>
      </div>
    );
  }

  return (
    <>
      {featured && (
        <section className="wrap blog-featured-wrap" aria-label="Featured article">
          <BlogPostCard post={featured} variant="featured" headingLevel={2} eager />
        </section>
      )}

      <div className="blog-filterbar">
        <div className="wrap blog-filterbar-inner">
          <nav className="blog-topics" aria-label="Topics">
            <button
              type="button"
              className="blog-topic"
              aria-pressed={!topic}
              onClick={() => setTopic('')}
            >
              All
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
              <div className="blog-segmented" role="group" aria-label="Language">
                {(
                  [
                    ['all', 'All'],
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
                placeholder="Search articles"
                aria-label="Search articles"
              />
            </label>
          </div>
        </div>
      </div>

      <section className="wrap blog-list" aria-live="polite">
        {filtering && (
          <div className="blog-list-head">
            <p>
              <strong>{filtered.length}</strong> {filtered.length === 1 ? 'article' : 'articles'}
              {activeCategory && (
                <>
                  {' '}
                  in <strong>{activeCategory}</strong>
                </>
              )}
              {q && (
                <>
                  {' '}
                  matching <strong>“{query.trim()}”</strong>
                </>
              )}
            </p>
            <button type="button" className="blog-text-btn" onClick={reset}>
              Clear filters
            </button>
          </div>
        )}

        {filtered.length === 0 ? (
          <div className="blog-empty">
            <span className="blog-empty-icon">
              <Icon name="search" />
            </span>
            <h2>No articles match</h2>
            <p>Try a different word, or look through every topic.</p>
            <button type="button" className="btn btn-secondary" onClick={reset}>
              Show all articles
            </button>
          </div>
        ) : (
          <>
            {!filtering && rest.length > 0 && <h2 className="blog-list-title">Latest articles</h2>}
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
                  Load more articles
                </button>
                <span>
                  Showing {visible.length} of {rest.length}
                </span>
              </div>
            )}
          </>
        )}
      </section>
    </>
  );
}
