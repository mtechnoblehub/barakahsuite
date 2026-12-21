'use client';

import { Icon, type BlogHeadingRef } from '@barakah/ui';
import { useLocale, useTranslations } from 'next-intl';
import { type FormEvent, useEffect, useRef, useState } from 'react';
import { BlogAvatar } from '@/components/blog/post-card';
import { formatBlogDate, type PublicBlogComment } from '@/lib/blog';
import { API_URL } from '@/lib/config';

export function ReadingProgressBar() {
  const bar = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    let frame = 0;
    const update = () => {
      frame = 0;
      const el = document.documentElement;
      const total = el.scrollHeight - el.clientHeight;
      const pct = total > 0 ? Math.min(1, Math.max(0, el.scrollTop / total)) : 0;
      if (bar.current) bar.current.style.transform = `scaleX(${pct})`;
    };
    const onScroll = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    update();
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onScroll);
    };
  }, []);

  return (
    <div className="blog-read-progress" aria-hidden="true">
      <span ref={bar} />
    </div>
  );
}

function useActiveHeading(headings: BlogHeadingRef[]) {
  const [active, setActive] = useState(headings[0]?.id ?? '');
  useEffect(() => {
    if (headings.length === 0) return;
    const nodes = headings
      .map((h) => document.getElementById(h.id))
      .filter((n): n is HTMLElement => Boolean(n));
    const observer = new IntersectionObserver(
      () => {
        let current = headings[0]!.id;
        for (const n of nodes) if (n.getBoundingClientRect().top <= 140) current = n.id;
        setActive(current);
      },
      { rootMargin: '-120px 0px -60% 0px', threshold: [0, 1] },
    );
    nodes.forEach((n) => observer.observe(n));
    return () => observer.disconnect();
  }, [headings]);
  return active;
}

function TocList({
  headings,
  active,
  onPick,
}: {
  headings: BlogHeadingRef[];
  active?: string;
  onPick?: () => void;
}) {
  return (
    <ol className="blog-toc-list">
      {headings.map((h) => (
        <li key={h.id} className={h.level === 3 ? 'is-sub' : undefined}>
          <a
            href={`#${h.id}`}
            aria-current={active === h.id ? 'location' : undefined}
            onClick={onPick}
          >
            {h.text}
          </a>
        </li>
      ))}
    </ol>
  );
}

/** Sticky outline in the right-hand margin, on wide screens. */
export function TableOfContents({ headings }: { headings: BlogHeadingRef[] }) {
  const t = useTranslations('blog.article');
  const active = useActiveHeading(headings);
  if (headings.length < 2) return null;
  return (
    <nav className="blog-toc" aria-label={t('onThisPage')}>
      <p className="blog-toc-title">{t('onThisPage')}</p>
      <TocList headings={headings} active={active} />
      <a href="#top" className="blog-toc-top">
        <Icon name="arrow-up" size="sm" />
        {t('backToTop')}
      </a>
    </nav>
  );
}

/** The same outline, folded, at the top of the article on narrow screens. */
export function MobileTableOfContents({ headings }: { headings: BlogHeadingRef[] }) {
  const t = useTranslations('blog.article');
  const ref = useRef<HTMLDetailsElement>(null);
  if (headings.length < 2) return null;
  return (
    <details className="blog-toc-mobile" ref={ref}>
      <summary>
        <Icon name="list" size="sm" />
        {t('onThisPage')}
        <span className="blog-toc-count">{t('sections', { count: headings.length })}</span>
        <Icon name="chevron-down" size="sm" className="blog-toc-chevron" />
      </summary>
      <TocList headings={headings} onPick={() => ref.current?.removeAttribute('open')} />
    </details>
  );
}

function shareTargets(url: string, title: string, emailLabel: string) {
  const u = encodeURIComponent(url);
  const t = encodeURIComponent(title);
  return [
    { label: 'WhatsApp', href: `https://wa.me/?text=${t}%20${u}` },
    { label: 'LinkedIn', href: `https://www.linkedin.com/sharing/share-offsite/?url=${u}` },
    { label: 'X (Twitter)', href: `https://twitter.com/intent/tweet?text=${t}&url=${u}` },
    { label: emailLabel, href: `mailto:?subject=${t}&body=${u}` },
  ];
}

function useCopy(url: string) {
  const [copied, setCopied] = useState(false);
  return {
    copied,
    copy: () => {
      void navigator.clipboard?.writeText(url).then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
      });
    },
  };
}

/** Share and listen, beside the byline. On a phone, Share opens the system share sheet. */
export function ArticleActions({
  url,
  title,
  speechText,
}: {
  url: string;
  title: string;
  speechText: string;
}) {
  const t = useTranslations('blog.article');
  const [open, setOpen] = useState(false);
  const { copied, copy } = useCopy(url);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent | KeyboardEvent) => {
      if (
        e instanceof KeyboardEvent ? e.key === 'Escape' : !box.current?.contains(e.target as Node)
      )
        setOpen(false);
    };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', close);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', close);
    };
  }, [open]);

  async function share() {
    if (typeof navigator.share === 'function' && window.matchMedia('(pointer: coarse)').matches) {
      try {
        await navigator.share({ title, url });
        return;
      } catch {
        // cancelled, or not allowed: fall back to the menu
      }
    }
    setOpen((o) => !o);
  }

  return (
    <div className="blog-actions">
      <ListenButton text={speechText} />
      <div className="blog-share" ref={box}>
        <button
          type="button"
          className="blog-icon-btn"
          aria-expanded={open}
          aria-haspopup="menu"
          onClick={() => void share()}
        >
          <Icon name="share-2" size="sm" />
          <span>{t('share')}</span>
        </button>
        {open && (
          <div className="blog-share-menu" role="menu">
            {shareTargets(url, title, t('email')).map((s) => (
              <a
                key={s.label}
                role="menuitem"
                href={s.href}
                target="_blank"
                rel="noopener noreferrer"
                onClick={() => setOpen(false)}
              >
                {s.label}
              </a>
            ))}
            <button type="button" role="menuitem" onClick={copy}>
              {copied ? t('linkCopied') : t('copyLink')}
            </button>
          </div>
        )}
      </div>
      <button
        type="button"
        className="blog-icon-btn blog-icon-btn--square"
        onClick={copy}
        aria-label={copied ? t('linkCopied') : t('copyLink')}
        title={copied ? t('linkCopied') : t('copyLink')}
      >
        <Icon name={copied ? 'check' : 'link'} size="sm" />
      </button>
    </div>
  );
}

/** Reads the article aloud with the browser's own speech engine, where there is one. */
function ListenButton({ text }: { text: string }) {
  const t = useTranslations('blog.article');
  const [supported, setSupported] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [rate, setRate] = useState(1);

  useEffect(() => {
    setSupported('speechSynthesis' in window);
    return () => {
      if ('speechSynthesis' in window) window.speechSynthesis.cancel();
    };
  }, []);

  if (!supported) return null;

  function speak(r: number) {
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text.slice(0, 12_000));
    u.rate = r;
    u.onend = () => setPlaying(false);
    u.onerror = () => setPlaying(false);
    setPlaying(true);
    window.speechSynthesis.speak(u);
  }

  return (
    <div className="blog-listen">
      <button
        type="button"
        className="blog-icon-btn"
        aria-pressed={playing}
        onClick={() => {
          if (playing) {
            window.speechSynthesis.cancel();
            setPlaying(false);
          } else speak(rate);
        }}
      >
        <Icon name={playing ? 'square' : 'volume-2'} size="sm" />
        <span>{playing ? t('stop') : t('listen')}</span>
      </button>
      {playing && (
        <button
          type="button"
          className="blog-icon-btn blog-icon-btn--square"
          aria-label={t('speed', { rate })}
          onClick={() => {
            const next = rate === 1 ? 1.25 : rate === 1.25 ? 1.5 : 1;
            setRate(next);
            speak(next);
          }}
        >
          <span className="blog-rate">{rate}x</span>
        </button>
      )}
    </div>
  );
}

/** End-of-article bar: was it helpful, and pass it on. */
export function ArticleFeedback({
  slug,
  title,
  url,
  initialLikes,
}: {
  slug: string;
  title: string;
  url: string;
  initialLikes: number;
}) {
  const t = useTranslations('blog.article');
  const likeKey = `barakah.blog.liked.${slug}`;
  const [likes, setLikes] = useState(initialLikes);
  const [liked, setLiked] = useState(false);
  const { copied, copy } = useCopy(url);

  useEffect(() => {
    try {
      setLiked(window.localStorage.getItem(likeKey) === '1');
    } catch {
      // storage can be blocked: the button still works for this visit
    }
  }, [likeKey]);

  async function onLike() {
    if (liked) return;
    setLiked(true);
    setLikes((n) => n + 1);
    try {
      window.localStorage.setItem(likeKey, '1');
    } catch {
      // see above
    }
    try {
      const res = await fetch(`${API_URL}/public/blog/posts/${encodeURIComponent(slug)}/like`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      if (res.ok) {
        const d = (await res.json()) as { likesCount?: number };
        if (typeof d.likesCount === 'number') setLikes(d.likesCount);
      }
    } catch {
      // keep the optimistic count
    }
  }

  return (
    <div className="blog-feedback">
      <div className="blog-feedback-like">
        <p>{t('helpful')}</p>
        <button
          type="button"
          className={`blog-like${liked ? ' is-liked' : ''}`}
          onClick={() => void onLike()}
          aria-pressed={liked}
        >
          <Icon name="heart" size="sm" />
          {liked ? t('thanks') : t('helped')}
          {likes > 0 && <span className="blog-like-count">{likes}</span>}
        </button>
      </div>
      <div className="blog-feedback-share">
        <p>{t('passOn')}</p>
        <div className="blog-share-pills">
          {shareTargets(url, title, t('email'))
            .slice(0, 3)
            .map((s) => (
              <a key={s.label} href={s.href} target="_blank" rel="noopener noreferrer">
                {s.label}
              </a>
            ))}
          <button type="button" onClick={copy}>
            <Icon name={copied ? 'check' : 'link'} size="sm" />
            {copied ? t('copied') : t('copyLink')}
          </button>
        </div>
      </div>
    </div>
  );
}

export function ArticleComments({
  slug,
  initialComments,
}: {
  slug: string;
  initialComments: PublicBlogComment[];
}) {
  const t = useTranslations('blog.comments');
  const locale = useLocale();
  const [formOpen, setFormOpen] = useState(false);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [body, setBody] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  async function onComment(e: FormEvent) {
    e.preventDefault();
    if (!name.trim() || !body.trim()) return;
    setBusy(true);
    setErr(null);
    setNotice(null);
    try {
      const res = await fetch(`${API_URL}/public/blog/posts/${encodeURIComponent(slug)}/comments`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          authorName: name.trim(),
          authorEmail: email.trim() || undefined,
          body: body.trim(),
        }),
      });
      // the server's own wording is English, so the reader is answered in their language instead
      if (!res.ok) throw new Error(t('failed'));
      setNotice(t('thanks'));
      setName('');
      setEmail('');
      setBody('');
      setFormOpen(false);
    } catch (e2) {
      setErr((e2 as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const count = initialComments.length;

  return (
    <section className="blog-comments" aria-labelledby="comments-heading">
      <div className="blog-comments-head">
        <h2 id="comments-heading">
          <Icon name="message-circle" />
          {count === 0 ? t('discussion') : t('count', { count })}
        </h2>
        {!formOpen && (
          <button type="button" className="btn btn-secondary" onClick={() => setFormOpen(true)}>
            {t('add')}
          </button>
        )}
      </div>

      {notice && (
        <div className="blog-notice blog-notice--ok" role="status">
          <Icon name="circle-check" size="sm" />
          {notice}
        </div>
      )}

      {formOpen && (
        <form className="blog-comment-form" onSubmit={onComment}>
          {err && (
            <div className="blog-notice blog-notice--err" role="alert">
              {err}
            </div>
          )}
          <label className="blog-field">
            <span>{t('comment')}</span>
            <textarea
              rows={4}
              value={body}
              onChange={(e) => setBody(e.target.value)}
              required
              minLength={3}
              maxLength={1500}
              placeholder={t('placeholder')}
              autoFocus
            />
          </label>
          <div className="blog-field-row">
            <label className="blog-field">
              <span>{t('name')}</span>
              <input
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                required
                minLength={2}
                maxLength={100}
                autoComplete="name"
              />
            </label>
            <label className="blog-field">
              <span>{t.rich('email', { em: (c) => <em>{c}</em> })}</span>
              <input
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                maxLength={160}
                autoComplete="email"
              />
            </label>
          </div>
          <div className="blog-form-actions">
            <p>{t('reviewed')}</p>
            <button type="button" className="btn btn-ghost" onClick={() => setFormOpen(false)}>
              {t('cancel')}
            </button>
            <button type="submit" className="btn btn-accent" disabled={busy}>
              {busy ? t('posting') : t('post')}
            </button>
          </div>
        </form>
      )}

      {count > 0 ? (
        <ul className="blog-comment-list">
          {initialComments.map((c) => (
            <li key={c.id} className="blog-comment">
              <BlogAvatar name={c.authorName} size="md" />
              <div>
                <div className="blog-comment-meta">
                  <strong>{c.authorName}</strong>
                  <time dateTime={c.createdAt}>{formatBlogDate(c.createdAt, 'short', locale)}</time>
                </div>
                <p>{c.body}</p>
              </div>
            </li>
          ))}
        </ul>
      ) : (
        !formOpen && !notice && <p className="blog-comments-empty">{t('empty')}</p>
      )}
    </section>
  );
}
