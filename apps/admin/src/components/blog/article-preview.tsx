'use client';

import { BlogProse, type BlogProseRender, Icon, parseBlogMarkdown, plainLabel } from '@barakah/ui';
import { useEffect, useMemo, useState } from 'react';
import { API_URL } from '@/lib/api';
import { resolveMediaUrl, type BlogFaqItem } from './types';

const CALC_NAME = { zakah: 'Zakah', murabaha: 'Murabahah', payroll: 'Payroll' } as const;

/** The admin draws calculators as placeholders: they only run on the public site. */
export const ADMIN_PROSE_RENDER: BlogProseRender = {
  imageSrc: (src) => resolveMediaUrl(API_URL, src) ?? src,
  calculator: (kind, key) => (
    <div key={key} className="be-calc-placeholder">
      <Icon name="calculator" />
      <div>
        <strong>{CALC_NAME[kind]} calculator</strong>
        <span>Interactive on the live article</span>
      </div>
    </div>
  ),
};

/** Just the body, for the editor's split view. */
export function ProsePreview({ md }: { md: string }) {
  const blocks = useMemo(() => parseBlogMarkdown(md), [md]);
  if (!md.trim()) {
    return <p className="be-preview-empty">Start writing and the preview appears here.</p>;
  }
  return <BlogProse blocks={blocks} render={ADMIN_PROSE_RENDER} />;
}

export interface PreviewArticle {
  title: string;
  subtitle: string;
  category: string;
  authorName: string;
  authorRole: string;
  coverImageUrl: string;
  coverImageAlt: string;
  keyTakeaways: string[];
  faqs: BlogFaqItem[];
  contentMd: string;
  readingMinutes: number;
}

/** The whole article as a reader will see it, at desktop or phone width. */
export function ArticlePreview({
  open,
  onClose,
  article,
}: {
  open: boolean;
  onClose: () => void;
  article: PreviewArticle;
}) {
  const [device, setDevice] = useState<'desktop' | 'mobile'>('desktop');

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    document.addEventListener('keydown', onKey);
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = overflow;
    };
  }, [open, onClose]);

  const blocks = useMemo(() => parseBlogMarkdown(article.contentMd), [article.contentMd]);
  if (!open) return null;

  const cover = resolveMediaUrl(API_URL, article.coverImageUrl);
  const takeaways = article.keyTakeaways.filter((t) => t.trim());
  const faqs = article.faqs.filter((f) => f.question.trim() && f.answer.trim());
  const initials = article.authorName
    .split(/\s+/)
    .filter(Boolean)
    .map((p) => p[0])
    .slice(0, 2)
    .join('')
    .toUpperCase();

  return (
    <div className="be-preview" role="dialog" aria-modal="true" aria-label="Article preview">
      <div className="be-preview-bar">
        <button type="button" className="btn btn-ghost btn-sm" onClick={onClose}>
          <Icon name="x" size="sm" />
          Close preview
        </button>
        <div className="be-seg" role="group" aria-label="Preview width">
          <button
            type="button"
            aria-pressed={device === 'desktop'}
            onClick={() => setDevice('desktop')}
          >
            <Icon name="monitor" size="sm" />
            Desktop
          </button>
          <button
            type="button"
            aria-pressed={device === 'mobile'}
            onClick={() => setDevice('mobile')}
          >
            <Icon name="smartphone" size="sm" />
            Phone
          </button>
        </div>
        <span className="be-preview-note">Preview only. Calculators run on the live article.</span>
      </div>
      <div className="be-preview-stage">
        <article className={`be-preview-page be-preview-page--${device}`}>
          <header className="be-preview-head">
            <span className="be-preview-chip">{plainLabel(article.category)}</span>
            <h1>{article.title || 'Untitled article'}</h1>
            {article.subtitle && <p className="be-preview-dek">{article.subtitle}</p>}
            <div className="be-preview-byline">
              <span className="be-avatar">{initials || 'B'}</span>
              <div>
                <strong>{article.authorName || 'Barakah Suite Editorial'}</strong>
                <span>
                  {new Date().toLocaleDateString('en-NG', {
                    day: 'numeric',
                    month: 'long',
                    year: 'numeric',
                  })}{' '}
                  · {article.readingMinutes} min read
                </span>
              </div>
            </div>
          </header>
          {cover && <img className="be-preview-cover" src={cover} alt={article.coverImageAlt} />}
          <div className="be-preview-body">
            {takeaways.length > 0 && (
              <aside className="be-preview-takeaways">
                <h2>Key takeaways</h2>
                <ul>
                  {takeaways.map((t, i) => (
                    <li key={i}>
                      <Icon name="circle-check" size="sm" />
                      <span>{t}</span>
                    </li>
                  ))}
                </ul>
              </aside>
            )}
            <BlogProse blocks={blocks} render={ADMIN_PROSE_RENDER} />
            {faqs.length > 0 && (
              <section className="be-preview-faq">
                <h2>Frequently asked questions</h2>
                {faqs.map((f, i) => (
                  <details key={i}>
                    <summary>{f.question}</summary>
                    <p>{f.answer}</p>
                  </details>
                ))}
              </section>
            )}
          </div>
        </article>
      </div>
    </div>
  );
}
