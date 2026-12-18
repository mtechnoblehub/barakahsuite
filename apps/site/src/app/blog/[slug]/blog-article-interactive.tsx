'use client';

import { Icon, type BlogHeadingRef } from '@barakah/ui';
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
  const active = useActiveHeading(headings);
  if (headings.length < 2) return null;
  return (
    <nav className="blog-toc" aria-label="On this page">
      <p className="blog-toc-title">On this page</p>
      <TocList headings={headings} active={active} />
      <a href="#top" className="blog-toc-top">
        <Icon name="arrow-up" size="sm" />
        Back to top
      </a>
    </nav>
  );
}

/** The same outline, folded, at the top of the article on narrow screens. */
export function MobileTableOfContents({ headings }: { headings: BlogHeadingRef[] }) {
  const ref = useRef<HTMLDetailsElement>(null);
  if (headings.length < 2) return null;
  return (
    <details className="blog-toc-mobile" ref={ref}>
      <summary>
        <Icon name="list" size="sm" />
        On this page
        <span className="blog-toc-count">{headings.length} sections</span>
        <Icon name="chevron-down" size="sm" className="blog-toc-chevron" />
      </summary>
      <TocList headings={headings} onPick={() => ref.current?.removeAttribute('open')} />
    </details>
  );
}

function shareTargets(url: string, title: string) {
  const u = encodeURIComponent(url);
  const t = encodeURIComponent(title);
  return [
    { label: 'WhatsApp', href: `https://wa.me/?text=${t}%20${u}` },
    { label: 'LinkedIn', href: `https://www.linkedin.com/sharing/share-offsite/?url=${u}` },
    { label: 'X (Twitter)', href: `https://twitter.com/intent/tweet?text=${t}&url=${u}` },
    { label: 'Email', href: `mailto:?subject=${t}&body=${u}` },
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
          <span>Share</span>
        </button>
        {open && (
          <div className="blog-share-menu" role="menu">
            {shareTargets(url, title).map((s) => (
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
              {copied ? 'Link copied' : 'Copy link'}
            </button>
          </div>
        )}
      </div>
      <button
        type="button"
        className="blog-icon-btn blog-icon-btn--square"
        onClick={copy}
        aria-label={copied ? 'Link copied' : 'Copy link'}
        title={copied ? 'Link copied' : 'Copy link'}
      >
        <Icon name={copied ? 'check' : 'link'} size="sm" />
      </button>
    </div>
  );
}

/** Reads the article aloud with the browser's own speech engine, where there is one. */
function ListenButton({ text }: { text: string }) {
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
        <span>{playing ? 'Stop' : 'Listen'}</span>
      </button>
      {playing && (
        <button
          type="button"
          className="blog-icon-btn blog-icon-btn--square"
          aria-label={`Reading speed ${rate} times. Change speed`}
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
        <p>Was this article helpful?</p>
        <button
          type="button"
          className={`blog-like${liked ? ' is-liked' : ''}`}
          onClick={() => void onLike()}
          aria-pressed={liked}
        >
          <Icon name="heart" size="sm" />
          {liked ? 'Thanks for the feedback' : 'Yes, it helped'}
          {likes > 0 && <span className="blog-like-count">{likes}</span>}
        </button>
      </div>
      <div className="blog-feedback-share">
        <p>Share it with someone who needs it</p>
        <div className="blog-share-pills">
          {shareTargets(url, title)
            .slice(0, 3)
            .map((s) => (
              <a key={s.label} href={s.href} target="_blank" rel="noopener noreferrer">
                {s.label}
              </a>
            ))}
          <button type="button" onClick={copy}>
            <Icon name={copied ? 'check' : 'link'} size="sm" />
            {copied ? 'Copied' : 'Copy link'}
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
      const json = (await res.json().catch(() => ({}))) as { message?: string; detail?: string };
      if (!res.ok) throw new Error(json.detail || 'Could not post your comment right now.');
      setNotice(json.message || 'Thank you. Your comment will appear once it has been reviewed.');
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
          {count === 0 ? 'Discussion' : `${count} ${count === 1 ? 'comment' : 'comments'}`}
        </h2>
        {!formOpen && (
          <button type="button" className="btn btn-secondary" onClick={() => setFormOpen(true)}>
            Add a comment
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
            <span>Comment</span>
            <textarea
              rows={4}
              value={body}
              onChange={(e) => setBody(e.target.value)}
              required
              minLength={3}
              maxLength={1500}
              placeholder="Share a question or what worked for your business"
              autoFocus
            />
          </label>
          <div className="blog-field-row">
            <label className="blog-field">
              <span>Name</span>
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
              <span>
                Email <em>optional, never shown</em>
              </span>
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
            <p>Comments are reviewed before they appear.</p>
            <button type="button" className="btn btn-ghost" onClick={() => setFormOpen(false)}>
              Cancel
            </button>
            <button type="submit" className="btn btn-accent" disabled={busy}>
              {busy ? 'Posting…' : 'Post comment'}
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
                  <time dateTime={c.createdAt}>{formatBlogDate(c.createdAt, 'short')}</time>
                </div>
                <p>{c.body}</p>
              </div>
            </li>
          ))}
        </ul>
      ) : (
        !formOpen &&
        !notice && <p className="blog-comments-empty">No comments yet. Start the conversation.</p>
      )}
    </section>
  );
}
