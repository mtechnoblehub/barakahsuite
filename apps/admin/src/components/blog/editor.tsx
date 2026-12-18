'use client';

import {
  Alert,
  Badge,
  blogReadingMinutes,
  blogWordCount,
  Button,
  EmptyState,
  Icon,
  Modal,
  Skeleton,
  useToast,
} from '@barakah/ui';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
  type ReactNode,
  type TextareaHTMLAttributes,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { act, API_URL, ApiError, get, patch } from '@/lib/api';
import { ArticlePreview, ProsePreview } from './article-preview';
import { altFromFilename, IMAGE_TYPES, MediaPicker, uploadBlogImage } from './media-picker';
import {
  applyEdit,
  continueList,
  insertBlock,
  insertLink,
  type TextEdit,
  toggleLinePrefix,
  wrapSelection,
} from './markdown-edit';
import { computeSeoAudit, SeoChecklist, SeoScoreRing, SerpPreview } from './seo-checklist';
import { TagInput } from './tag-input';
import {
  BLOG_CATEGORIES,
  BLOG_SITE_URL,
  type BlogFaqItem,
  type BlogLocale,
  type BlogPost,
  type BlogStatus,
  relativeTime,
  resolveMediaUrl,
  STATUS_LABEL,
  STATUS_TONE,
  toBlogSlug,
} from './types';

/* ------------------------------------------------------------------ */
/* The draft: everything an editor changes, kept apart from what the   */
/* server owns (status, dates, counts).                                */
/* ------------------------------------------------------------------ */

interface Draft {
  title: string;
  slug: string;
  subtitle: string;
  excerpt: string;
  contentMd: string;
  category: string;
  tags: string[];
  coverImageUrl: string;
  coverImageAlt: string;
  authorName: string;
  authorRole: string;
  authorBio: string;
  authorLinkedinUrl: string;
  keyTakeaways: string[];
  faqs: BlogFaqItem[];
  locale: BlogLocale;
  translationSlug: string;
  featured: boolean;
  seoTitle: string;
  seoDescription: string;
  seoKeywords: string[];
  canonicalUrl: string;
}

const STARTER_BODY = `## Introduction

Explain the problem your reader has, in two or three sentences.

## What to do

### 1. First step

Describe the action and why it matters.

> Tip: a short callout like this one helps readers who skim.

Explore [Barakah Suite features](/features) or [request a demo](/contact).
`;

function emptyDraft(): Draft {
  return {
    title: '',
    slug: '',
    subtitle: '',
    excerpt: '',
    contentMd: STARTER_BODY,
    category: 'MSME Growth',
    tags: [],
    coverImageUrl: '',
    coverImageAlt: '',
    authorName: 'Barakah Suite Editorial',
    authorRole: 'MSME & Ethical Finance Team',
    authorBio: '',
    authorLinkedinUrl: '',
    keyTakeaways: [],
    faqs: [],
    locale: 'en',
    translationSlug: '',
    featured: false,
    seoTitle: '',
    seoDescription: '',
    seoKeywords: [],
    canonicalUrl: '',
  };
}

function draftFromPost(p: BlogPost): Draft {
  return {
    title: p.title,
    slug: p.slug,
    subtitle: p.subtitle ?? '',
    excerpt: p.excerpt,
    contentMd: p.contentMd,
    category: p.category,
    tags: p.tags,
    coverImageUrl: p.coverImageUrl ?? '',
    coverImageAlt: p.coverImageAlt ?? '',
    authorName: p.authorName,
    authorRole: p.authorRole ?? '',
    authorBio: p.authorBio ?? '',
    authorLinkedinUrl: p.authorLinkedinUrl ?? '',
    keyTakeaways: p.keyTakeaways,
    faqs: p.faqs ?? [],
    locale: p.locale ?? 'en',
    translationSlug: p.translationSlug ?? '',
    featured: p.featured,
    seoTitle: p.seoTitle ?? '',
    seoDescription: p.seoDescription ?? '',
    seoKeywords: p.seoKeywords,
    canonicalUrl: p.canonicalUrl ?? '',
  };
}

type FieldKey =
  | 'title'
  | 'excerpt'
  | 'contentMd'
  | 'authorLinkedinUrl'
  | 'canonicalUrl'
  | 'category';

/** Problems the API would refuse, caught before sending, each tied to the field that has it. */
function validate(d: Draft): { field: FieldKey; message: string }[] {
  const out: { field: FieldKey; message: string }[] = [];
  if (d.title.trim().length < 4)
    out.push({ field: 'title', message: 'Give the article a title (at least 4 characters).' });
  if (d.excerpt.trim().length < 10)
    out.push({
      field: 'excerpt',
      message:
        'Write a short excerpt (at least 10 characters). It shows on cards and in search results.',
    });
  if (d.excerpt.trim().length > 500)
    out.push({ field: 'excerpt', message: 'Keep the excerpt under 500 characters.' });
  if (d.contentMd.trim().length < 20)
    out.push({ field: 'contentMd', message: 'The article needs some content.' });
  if (d.category.trim().length < 2) out.push({ field: 'category', message: 'Choose a category.' });
  const url = /^https?:\/\/\S+\.\S+/i;
  if (d.authorLinkedinUrl.trim() && !url.test(d.authorLinkedinUrl.trim()))
    out.push({
      field: 'authorLinkedinUrl',
      message: 'The LinkedIn link must be a full web address (https://…).',
    });
  if (d.canonicalUrl.trim() && !url.test(d.canonicalUrl.trim()))
    out.push({
      field: 'canonicalUrl',
      message: 'The canonical URL must be a full web address (https://…).',
    });
  return out;
}

function buildPayload(d: Draft, existing: boolean) {
  const clear = (v: string) => v.trim() || (existing ? null : undefined);
  return {
    title: d.title.trim(),
    slug: d.slug.trim() || undefined,
    subtitle: clear(d.subtitle),
    excerpt: d.excerpt.trim(),
    contentMd: d.contentMd,
    category: d.category.trim(),
    tags: d.tags
      .map((t) => t.trim().slice(0, 40))
      .filter(Boolean)
      .slice(0, 12),
    coverImageUrl: clear(d.coverImageUrl),
    coverImageAlt: clear(d.coverImageAlt),
    authorName: d.authorName.trim() || undefined,
    authorRole: clear(d.authorRole),
    authorBio: clear(d.authorBio),
    authorLinkedinUrl: clear(d.authorLinkedinUrl),
    keyTakeaways: d.keyTakeaways
      .map((t) => t.trim())
      .filter((t) => t.length >= 3)
      .slice(0, 6),
    faqs: d.faqs
      .map((f) => ({ question: f.question.trim(), answer: f.answer.trim() }))
      .filter((f) => f.question.length >= 4 && f.answer.length >= 4)
      .slice(0, 10),
    locale: d.locale,
    translationSlug: clear(d.translationSlug),
    featured: d.featured,
    seoTitle: clear(d.seoTitle),
    seoDescription: clear(d.seoDescription),
    seoKeywords: d.seoKeywords.slice(0, 15),
    canonicalUrl: clear(d.canonicalUrl),
  };
}

const backupKey = (id: string | undefined) => `barakah.blog.backup.${id ?? 'new'}`;

function toLocalInput(iso: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/* ------------------------------------------------------------------ */
/* Small building blocks                                               */
/* ------------------------------------------------------------------ */

/** A textarea that grows with its text, so the page scrolls instead of the box. */
function AutoGrow({
  value,
  minRows = 1,
  inputRef,
  ...rest
}: TextareaHTMLAttributes<HTMLTextAreaElement> & {
  value: string;
  minRows?: number;
  inputRef?: React.Ref<HTMLTextAreaElement>;
}) {
  const local = useRef<HTMLTextAreaElement | null>(null);
  useLayoutEffect(() => {
    const el = local.current;
    if (!el) return;
    el.style.blockSize = 'auto';
    el.style.blockSize = `${el.scrollHeight}px`;
  }, [value]);
  return (
    <textarea
      {...rest}
      rows={minRows}
      value={value}
      ref={(el) => {
        local.current = el;
        if (typeof inputRef === 'function') inputRef(el);
        else if (inputRef)
          (inputRef as React.MutableRefObject<HTMLTextAreaElement | null>).current = el;
      }}
    />
  );
}

function Counter({ n, min, max }: { n: number; min?: number; max: number }) {
  const state =
    n > max ? 'over' : min !== undefined && n > 0 && n < min ? 'under' : n === 0 ? 'empty' : 'ok';
  return (
    <span className={`be-counter be-counter--${state}`}>
      {n}
      {min !== undefined ? ` / ${min}–${max}` : ` / ${max}`}
    </span>
  );
}

function Field({
  label,
  hint,
  error,
  counter,
  children,
  htmlFor,
}: {
  label: string;
  hint?: ReactNode;
  error?: string;
  counter?: ReactNode;
  children: ReactNode;
  htmlFor?: string;
}) {
  return (
    <div className={`be-field${error ? ' has-error' : ''}`}>
      <div className="be-label-row">
        <label className="be-label" htmlFor={htmlFor}>
          {label}
        </label>
        {counter}
      </div>
      {children}
      {error ? (
        <p className="be-error" role="alert">
          {error}
        </p>
      ) : (
        hint && <p className="be-hint">{hint}</p>
      )}
    </div>
  );
}

function PanelSection({
  id,
  title,
  icon,
  aside,
  open,
  onToggle,
  children,
}: {
  id: string;
  title: string;
  icon: string;
  aside?: ReactNode;
  open: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  return (
    <section className={`be-section${open ? ' is-open' : ''}`}>
      <h3>
        <button
          type="button"
          aria-expanded={open}
          aria-controls={`be-sec-${id}`}
          onClick={onToggle}
        >
          <Icon name={icon} size="sm" />
          <span>{title}</span>
          {aside}
          <Icon name="chevron-down" size="sm" className="be-section-chevron" />
        </button>
      </h3>
      <div id={`be-sec-${id}`} className="be-section-body" hidden={!open}>
        {children}
      </div>
    </section>
  );
}

function Switch({
  checked,
  onChange,
  label,
  hint,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label: string;
  hint?: string;
}) {
  return (
    <label className="be-switch">
      <input
        type="checkbox"
        role="switch"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
      />
      <span className="be-switch-track" aria-hidden="true" />
      <span>
        <span className="be-switch-label">{label}</span>
        {hint && <span className="be-hint">{hint}</span>}
      </span>
    </label>
  );
}

/* ------------------------------------------------------------------ */
/* The editor                                                          */
/* ------------------------------------------------------------------ */

type Mode = 'write' | 'split' | 'preview';
type SectionId = 'post' | 'seo' | 'author' | 'stats';

export function BlogEditor({ id }: { id?: string }) {
  const router = useRouter();
  const toast = useToast();
  const isNew = !id;

  const [post, setPost] = useState<BlogPost | null>(null);
  const [draft, setDraft] = useState<Draft>(emptyDraft);
  const [baseline, setBaseline] = useState(() => JSON.stringify(emptyDraft()));
  const [loadError, setLoadError] = useState<{ status: number; message: string } | null>(null);
  const [loading, setLoading] = useState(!isNew);
  const [saving, setSaving] = useState<null | 'save' | 'publish' | 'schedule' | 'unpublish'>(null);
  const [lastSaved, setLastSaved] = useState<string | null>(null);
  const [slugTouched, setSlugTouched] = useState(!isNew);
  const [mode, setMode] = useState<Mode>('write');
  const [panelOpen, setPanelOpen] = useState(true);
  const [sections, setSections] = useState<Record<SectionId, boolean>>({
    post: true,
    seo: false,
    author: false,
    stats: false,
  });
  const [previewOpen, setPreviewOpen] = useState(false);
  const [publishOpen, setPublishOpen] = useState(false);
  const [publishWhen, setPublishWhen] = useState<'now' | 'later'>('now');
  const [scheduleAt, setScheduleAt] = useState('');
  const [mediaFor, setMediaFor] = useState<null | 'cover' | 'inline'>(null);
  const [uploading, setUploading] = useState<null | 'cover' | 'inline'>(null);
  const [errors, setErrors] = useState<Partial<Record<FieldKey, string>>>({});
  const [backup, setBackup] = useState<{ draft: Draft; at: string } | null>(null);
  const [dropping, setDropping] = useState(false);
  const [, tick] = useState(0);

  const body = useRef<HTMLTextAreaElement | null>(null);
  const titleRef = useRef<HTMLTextAreaElement | null>(null);
  const excerptRef = useRef<HTMLTextAreaElement | null>(null);
  const coverInput = useRef<HTMLInputElement>(null);
  const inlineInput = useRef<HTMLInputElement>(null);
  const caret = useRef(0);

  const status: BlogStatus = post?.status ?? 'draft';
  const dirty = JSON.stringify(draft) !== baseline;

  const set = useCallback(<K extends keyof Draft>(key: K, value: Draft[K]) => {
    setDraft((d) => ({ ...d, [key]: value }));
    setErrors((e) => (key in e ? { ...e, [key]: undefined } : e));
  }, []);

  /* ---- load ---- */
  useEffect(() => {
    let alive = true;
    const fromStore = (serverUpdatedAt: string | null, current: Draft) => {
      try {
        const raw = window.localStorage.getItem(backupKey(id));
        if (!raw) return;
        const b = JSON.parse(raw) as { draft: Draft; at: string };
        const newer = !serverUpdatedAt || new Date(b.at) > new Date(serverUpdatedAt);
        if (newer && JSON.stringify(b.draft) !== JSON.stringify(current)) setBackup(b);
        else window.localStorage.removeItem(backupKey(id));
      } catch {
        // a broken backup is simply ignored
      }
    };
    if (isNew) {
      fromStore(null, emptyDraft());
      requestAnimationFrame(() => titleRef.current?.focus());
      return;
    }
    get<{ post: BlogPost }>(`/admin/blog/posts/${id}`)
      .then(({ post: p }) => {
        if (!alive) return;
        const d = draftFromPost(p);
        setPost(p);
        setDraft(d);
        setBaseline(JSON.stringify(d));
        setScheduleAt(toLocalInput(p.scheduledAt));
        setLastSaved(p.updatedAt);
        fromStore(p.updatedAt, d);
      })
      .catch((e) => {
        if (!alive) return;
        setLoadError({
          status: e instanceof ApiError ? e.status : 0,
          message: (e as Error).message || 'Could not load this article.',
        });
      })
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [id, isNew]);

  /* ---- keep a local copy of unsaved work, so a closed tab or lost connection loses nothing ---- */
  useEffect(() => {
    if (!dirty || loading) return;
    const t = setTimeout(() => {
      try {
        window.localStorage.setItem(
          backupKey(id),
          JSON.stringify({ draft, at: new Date().toISOString() }),
        );
      } catch {
        // storage full or blocked: nothing to do
      }
    }, 800);
    return () => clearTimeout(t);
  }, [draft, dirty, id, loading]);

  /* ---- warn before leaving with unsaved changes ---- */
  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [dirty]);

  /* ---- "saved 2 min ago" stays current ---- */
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 30_000);
    return () => clearInterval(t);
  }, []);

  /* ---- the URL follows the title until someone edits it ---- */
  useEffect(() => {
    if (!slugTouched) setDraft((d) => ({ ...d, slug: toBlogSlug(d.title) }));
  }, [draft.title, slugTouched]);

  /* ---- the panel starts closed on narrow screens ---- */
  useEffect(() => {
    if (window.matchMedia('(max-width: 1180px)').matches) setPanelOpen(false);
  }, []);

  const audit = useMemo(
    () =>
      computeSeoAudit({
        title: draft.title,
        slug: draft.slug,
        excerpt: draft.excerpt,
        contentMd: draft.contentMd,
        seoTitle: draft.seoTitle,
        seoDescription: draft.seoDescription,
        seoKeywords: draft.seoKeywords.join(', '),
        coverImageUrl: draft.coverImageUrl,
        coverImageAlt: draft.coverImageAlt,
        keyTakeaways: draft.keyTakeaways.join('\n'),
        faqsCount: draft.faqs.filter((f) => f.question.trim() && f.answer.trim()).length,
      }),
    [draft],
  );
  const words = useMemo(() => blogWordCount(draft.contentMd), [draft.contentMd]);
  const minutes = useMemo(() => blogReadingMinutes(draft.contentMd), [draft.contentMd]);
  const headingCount = useMemo(
    () => (draft.contentMd.match(/^#{2,3}\s+/gm) ?? []).length,
    [draft.contentMd],
  );

  /* ---- saving ---- */
  function focusField(field: FieldKey) {
    if (field === 'title') titleRef.current?.focus();
    else if (field === 'contentMd') body.current?.focus();
    else {
      setPanelOpen(true);
      setSections((s) => ({
        ...s,
        [field === 'excerpt' || field === 'category'
          ? 'post'
          : field === 'canonicalUrl'
            ? 'seo'
            : 'author']: true,
      }));
      if (field === 'excerpt') requestAnimationFrame(() => excerptRef.current?.focus());
    }
  }

  async function save(
    target: { status?: BlogStatus; scheduledAt?: string | null } = {},
    kind: 'save' | 'publish' | 'schedule' | 'unpublish' = 'save',
  ): Promise<boolean> {
    const problems = validate(draft);
    if (problems.length) {
      setErrors(Object.fromEntries(problems.map((p) => [p.field, p.message])));
      toast(problems[0]!.message, 'danger');
      focusField(problems[0]!.field);
      return false;
    }
    setSaving(kind);
    try {
      const payload = { ...buildPayload(draft, !isNew), ...target };
      if (isNew) {
        const res = await act<{ id: string; slug: string }>('POST', '/admin/blog/posts', {
          ...payload,
          status: target.status ?? 'draft',
        });
        window.localStorage.removeItem(backupKey(undefined));
        setBaseline(JSON.stringify(draft));
        toast(
          kind === 'publish'
            ? 'Article published'
            : kind === 'schedule'
              ? 'Article scheduled'
              : 'Draft saved',
          'success',
        );
        router.replace(`/blog/${res.id}`);
        return true;
      }
      await patch(`/admin/blog/posts/${id}`, payload);
      const fresh = await get<{ post: BlogPost }>(`/admin/blog/posts/${id}`);
      const d = draftFromPost(fresh.post);
      setPost(fresh.post);
      setDraft(d);
      setBaseline(JSON.stringify(d));
      setLastSaved(fresh.post.updatedAt);
      setScheduleAt(toLocalInput(fresh.post.scheduledAt));
      window.localStorage.removeItem(backupKey(id));
      toast(
        kind === 'publish'
          ? 'Article published'
          : kind === 'schedule'
            ? 'Article scheduled'
            : kind === 'unpublish'
              ? 'Moved back to drafts'
              : status === 'published'
                ? 'Changes are live'
                : 'Saved',
        'success',
      );
      return true;
    } catch (e) {
      toast((e as Error).message || 'Could not save the article', 'danger');
      return false;
    } finally {
      setSaving(null);
    }
  }

  async function confirmPublish() {
    if (publishWhen === 'later') {
      const when = scheduleAt ? new Date(scheduleAt) : null;
      if (!when || Number.isNaN(when.getTime()) || when.getTime() < Date.now() + 60_000) {
        toast('Pick a date and time in the future.', 'danger');
        return;
      }
      if (await save({ status: 'scheduled', scheduledAt: when.toISOString() }, 'schedule'))
        setPublishOpen(false);
    } else if (await save({ status: 'published', scheduledAt: null }, 'publish')) {
      setPublishOpen(false);
    }
  }

  // Cmd/Ctrl+S saves, wherever the focus is
  const saveRef = useRef(save);
  saveRef.current = save;
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void saveRef.current();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  /* ---- body editing ---- */
  function edit(make: (value: string, start: number, end: number) => TextEdit) {
    const run = () => {
      const el = body.current;
      if (el) applyEdit(el, make(el.value, el.selectionStart, el.selectionEnd));
    };
    if (mode === 'preview') {
      // the textarea is not on the page in preview: bring it back, then edit
      setMode('write');
      requestAnimationFrame(() => requestAnimationFrame(run));
    } else run();
  }

  function onBodyKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    const mod = e.metaKey || e.ctrlKey;
    const k = e.key.toLowerCase();
    if (mod && k === 'b') {
      e.preventDefault();
      edit((v, s, en) => wrapSelection(v, s, en, '**', 'bold text'));
    } else if (mod && k === 'i') {
      e.preventDefault();
      edit((v, s, en) => wrapSelection(v, s, en, '*', 'italic text'));
    } else if (mod && k === 'k') {
      e.preventDefault();
      edit((v, s, en) => insertLink(v, s, en));
    } else if (e.key === 'Enter' && !e.shiftKey && !mod) {
      const el = e.currentTarget;
      if (el.selectionStart !== el.selectionEnd) return;
      const c = continueList(el.value, el.selectionStart);
      if (c) {
        e.preventDefault();
        applyEdit(el, c);
      }
    } else if (e.key === 'Tab' && !mod) {
      // Tab indents rather than leaving the editor; Esc then Tab still moves on
      e.preventDefault();
      edit((v, s, en) => ({ from: s, to: en, insert: '  ', selStart: s + 2, selEnd: s + 2 }));
    }
  }

  async function insertImageFile(file: File) {
    setUploading('inline');
    try {
      const alt = altFromFilename(file.name);
      const path = await uploadBlogImage(file, alt);
      const el = body.current;
      if (el) {
        el.setSelectionRange(caret.current, caret.current);
        edit((v, s, en) =>
          insertBlock(v, s, en, `![${alt}](${path})`, { offset: 2, length: alt.length }),
        );
      }
      toast('Image added. Edit the words in [ ] to describe it.', 'success');
    } catch (e) {
      toast((e as Error).message || 'Upload failed', 'danger');
    } finally {
      setUploading(null);
    }
  }

  function onBodyPaste(e: ClipboardEvent<HTMLTextAreaElement>) {
    const file = Array.from(e.clipboardData.files).find((f) => f.type.startsWith('image/'));
    if (file) {
      e.preventDefault();
      caret.current = e.currentTarget.selectionStart;
      void insertImageFile(file);
    }
  }

  function onBodyDrop(e: DragEvent<HTMLTextAreaElement>) {
    setDropping(false);
    const file = Array.from(e.dataTransfer.files).find((f) => f.type.startsWith('image/'));
    if (file) {
      e.preventDefault();
      caret.current = e.currentTarget.selectionStart;
      void insertImageFile(file);
    }
  }

  async function uploadCover(file: File) {
    setUploading('cover');
    try {
      const alt = draft.coverImageAlt || draft.title || altFromFilename(file.name);
      const path = await uploadBlogImage(file, alt);
      set('coverImageUrl', path);
      if (!draft.coverImageAlt.trim())
        set('coverImageAlt', draft.title.trim() || altFromFilename(file.name));
    } catch (e) {
      toast((e as Error).message || 'Upload failed', 'danger');
    } finally {
      setUploading(null);
    }
  }

  function leave(e: React.MouseEvent) {
    if (dirty && !window.confirm('You have unsaved changes. Leave without saving?'))
      e.preventDefault();
  }

  /* ---- render ---- */
  if (loading) {
    return (
      <div className="be-loading">
        <Skeleton lines={8} />
      </div>
    );
  }
  if (loadError) {
    return (
      <EmptyState
        icon="file-text"
        title={loadError.status === 404 ? 'Article not found' : 'Could not open this article'}
        action={
          <Link href="/blog" className="btn btn-secondary">
            Back to articles
          </Link>
        }
      >
        {loadError.status === 404 ? 'It may have been deleted.' : loadError.message}
      </EmptyState>
    );
  }

  const coverSrc = resolveMediaUrl(API_URL, draft.coverImageUrl);
  const liveUrl = `${BLOG_SITE_URL}/blog/${post?.slug ?? draft.slug}`;
  const categories = Array.from(new Set([...BLOG_CATEGORIES, draft.category].filter(Boolean)));
  const savedLabel = saving
    ? 'Saving…'
    : dirty
      ? 'Unsaved changes'
      : isNew
        ? 'Not saved yet'
        : lastSaved
          ? `Saved ${relativeTime(lastSaved)}`
          : 'Saved';

  const primary =
    status === 'published'
      ? { label: 'Update', run: () => void save({}, 'save'), disabled: !dirty }
      : status === 'scheduled'
        ? { label: 'Update', run: () => void save({}, 'save'), disabled: !dirty }
        : { label: 'Publish', run: () => setPublishOpen(true), disabled: false };

  return (
    <div className={`be${panelOpen ? ' be--panel' : ''}`}>
      {/* ---- top bar ---- */}
      <div className="be-bar">
        <div className="be-bar-left">
          <Link href="/blog" className="be-back" onClick={leave}>
            <Icon name="arrow-left" size="sm" />
            <span>Articles</span>
          </Link>
          <span className="be-bar-sep" aria-hidden="true" />
          <Badge tone={STATUS_TONE[status]}>{STATUS_LABEL[status]}</Badge>
          {status === 'scheduled' && post?.scheduledAt && (
            <span className="be-bar-meta">
              <Icon name="calendar" size="sm" />
              {new Date(post.scheduledAt).toLocaleString('en-NG', {
                day: 'numeric',
                month: 'short',
                hour: 'numeric',
                minute: '2-digit',
              })}
            </span>
          )}
          <span className={`be-save-state${dirty ? ' is-dirty' : ''}`} aria-live="polite">
            {savedLabel}
          </span>
        </div>
        <div className="be-bar-right">
          {status === 'published' && (
            <a
              href={liveUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="btn btn-ghost btn-sm"
            >
              <Icon name="external-link" size="sm" />
              <span className="be-hide-sm">View live</span>
            </a>
          )}
          <Button variant="ghost" small onClick={() => setPreviewOpen(true)}>
            <Icon name="eye" size="sm" />
            <span className="be-hide-sm">Preview</span>
          </Button>
          {(status === 'draft' || status === 'archived') && (
            <Button
              variant="secondary"
              small
              onClick={() => void save({}, 'save')}
              disabled={Boolean(saving) || (!dirty && !isNew)}
            >
              {saving === 'save' ? 'Saving…' : 'Save draft'}
            </Button>
          )}
          {(status === 'published' || status === 'scheduled') && (
            <Button
              variant="ghost"
              small
              onClick={() => void save({ status: 'draft', scheduledAt: null }, 'unpublish')}
              disabled={Boolean(saving)}
            >
              {status === 'published' ? 'Unpublish' : 'Unschedule'}
            </Button>
          )}
          <Button small onClick={primary.run} disabled={Boolean(saving) || primary.disabled}>
            {saving && saving !== 'save' && saving !== 'unpublish'
              ? 'Publishing…'
              : saving === 'save' && status !== 'draft'
                ? 'Saving…'
                : primary.label}
          </Button>
          <button
            type="button"
            className={`be-icon-btn${panelOpen ? ' is-on' : ''}`}
            aria-pressed={panelOpen}
            aria-label={panelOpen ? 'Hide settings' : 'Show settings'}
            title="Settings"
            onClick={() => setPanelOpen((o) => !o)}
          >
            <Icon name="panel-right" size="sm" />
          </button>
        </div>
      </div>

      {backup && (
        <div className="be-restore">
          <Alert tone="warning">
            <div className="be-restore-row">
              <span>Unsaved changes from {relativeTime(backup.at)} were found on this device.</span>
              <span className="be-restore-actions">
                <Button
                  small
                  variant="secondary"
                  onClick={() => {
                    setDraft(backup.draft);
                    setSlugTouched(true);
                    setBackup(null);
                  }}
                >
                  Restore them
                </Button>
                <Button
                  small
                  variant="ghost"
                  onClick={() => {
                    window.localStorage.removeItem(backupKey(id));
                    setBackup(null);
                  }}
                >
                  Discard
                </Button>
              </span>
            </div>
          </Alert>
        </div>
      )}

      <div className="be-layout">
        {/* ---- writing canvas ---- */}
        <div className="be-canvas">
          {/* cover */}
          <input
            ref={coverInput}
            type="file"
            accept={IMAGE_TYPES}
            hidden
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void uploadCover(f);
              e.target.value = '';
            }}
          />
          {coverSrc ? (
            <figure className="be-cover">
              <img src={coverSrc} alt={draft.coverImageAlt} />
              <div className="be-cover-actions">
                <Button
                  small
                  variant="light"
                  onClick={() => coverInput.current?.click()}
                  disabled={uploading === 'cover'}
                >
                  <Icon name="upload" size="sm" />
                  {uploading === 'cover' ? 'Uploading…' : 'Replace'}
                </Button>
                <Button small variant="light" onClick={() => setMediaFor('cover')}>
                  <Icon name="image" size="sm" />
                  Library
                </Button>
                <Button
                  small
                  variant="light"
                  onClick={() => {
                    set('coverImageUrl', '');
                    set('coverImageAlt', '');
                  }}
                >
                  <Icon name="trash-2" size="sm" />
                  Remove
                </Button>
              </div>
              <figcaption>
                <Icon name="file-text" size="sm" />
                <input
                  value={draft.coverImageAlt}
                  onChange={(e) => set('coverImageAlt', e.target.value)}
                  placeholder="Describe the image for people who cannot see it (alt text)"
                  maxLength={200}
                  aria-label="Cover image alt text"
                />
              </figcaption>
            </figure>
          ) : (
            <div
              className={`be-cover-drop${uploading === 'cover' ? ' is-busy' : ''}`}
              onDragOver={(e) => {
                e.preventDefault();
                e.currentTarget.classList.add('is-over');
              }}
              onDragLeave={(e) => e.currentTarget.classList.remove('is-over')}
              onDrop={(e) => {
                e.preventDefault();
                e.currentTarget.classList.remove('is-over');
                const f = e.dataTransfer.files[0];
                if (f) void uploadCover(f);
              }}
            >
              <button
                type="button"
                onClick={() => coverInput.current?.click()}
                disabled={uploading === 'cover'}
              >
                <Icon name="image-plus" size="sm" />
                {uploading === 'cover' ? 'Uploading…' : 'Add cover image'}
              </button>
              <span>or</span>
              <button type="button" onClick={() => setMediaFor('cover')}>
                choose from library
              </button>
              <span className="be-cover-drop-hint">Drop an image here · 1600 × 900 works best</span>
            </div>
          )}

          {/* title & subtitle */}
          <AutoGrow
            inputRef={titleRef}
            className={`be-title${errors.title ? ' has-error' : ''}`}
            value={draft.title}
            onChange={(e) => set('title', e.target.value.replace(/\n/g, ' '))}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                body.current?.focus();
              }
            }}
            placeholder="Article title"
            aria-label="Title"
            maxLength={180}
          />
          {errors.title && <p className="be-error">{errors.title}</p>}
          <AutoGrow
            className="be-subtitle"
            value={draft.subtitle}
            onChange={(e) => set('subtitle', e.target.value.replace(/\n/g, ' '))}
            placeholder="Add a subtitle (optional)"
            aria-label="Subtitle"
            maxLength={260}
          />

          {/* toolbar */}
          <div className="be-toolbar" role="toolbar" aria-label="Formatting">
            <div className="be-seg" role="group" aria-label="View">
              {(
                [
                  ['write', 'Write', 'pencil'],
                  ['split', 'Split', 'columns-2'],
                  ['preview', 'Preview', 'eye'],
                ] as const
              ).map(([m, label, icon]) => (
                <button key={m} type="button" aria-pressed={mode === m} onClick={() => setMode(m)}>
                  <Icon name={icon} size="sm" />
                  <span className="be-hide-sm">{label}</span>
                </button>
              ))}
            </div>
            <span className="be-toolbar-sep" aria-hidden="true" />
            <div className="be-tools">
              <ToolButton
                icon="heading-2"
                label="Section heading"
                onClick={() => edit((v, s, e) => toggleLinePrefix(v, s, e, 'h2'))}
              />
              <ToolButton
                icon="heading-3"
                label="Subheading"
                onClick={() => edit((v, s, e) => toggleLinePrefix(v, s, e, 'h3'))}
              />
              <ToolButton
                icon="bold"
                label="Bold"
                keys="⌘B"
                onClick={() => edit((v, s, e) => wrapSelection(v, s, e, '**', 'bold text'))}
              />
              <ToolButton
                icon="italic"
                label="Italic"
                keys="⌘I"
                onClick={() => edit((v, s, e) => wrapSelection(v, s, e, '*', 'italic text'))}
              />
              <ToolButton
                icon="link"
                label="Link"
                keys="⌘K"
                onClick={() => edit((v, s, e) => insertLink(v, s, e))}
              />
              <span className="be-toolbar-sep" aria-hidden="true" />
              <ToolButton
                icon="list"
                label="Bulleted list"
                onClick={() => edit((v, s, e) => toggleLinePrefix(v, s, e, 'bullet'))}
              />
              <ToolButton
                icon="list-ordered"
                label="Numbered list"
                onClick={() => edit((v, s, e) => toggleLinePrefix(v, s, e, 'number'))}
              />
              <ToolButton
                icon="quote"
                label="Callout"
                onClick={() => edit((v, s, e) => toggleLinePrefix(v, s, e, 'quote'))}
              />
              <span className="be-toolbar-sep" aria-hidden="true" />
              <input
                ref={inlineInput}
                type="file"
                accept={IMAGE_TYPES}
                hidden
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) void insertImageFile(f);
                  e.target.value = '';
                }}
              />
              <ToolButton
                icon="image"
                label={uploading === 'inline' ? 'Uploading image…' : 'Image'}
                onClick={() => {
                  caret.current = body.current?.selectionStart ?? draft.contentMd.length;
                  setMediaFor('inline');
                }}
                disabled={uploading === 'inline'}
              />
              <ToolButton
                icon="table"
                label="Table"
                onClick={() =>
                  edit((v, s, e) =>
                    insertBlock(v, s, e, '| Column | Column |\n| --- | --- |\n| Value | Value |', {
                      offset: 2,
                      length: 6,
                    }),
                  )
                }
              />
              <ToolButton
                icon="minus"
                label="Divider"
                onClick={() => edit((v, s, e) => insertBlock(v, s, e, '---'))}
              />
              <InsertMenu onPick={(snippet) => edit((v, s, e) => insertBlock(v, s, e, snippet))} />
            </div>
          </div>

          {/* body */}
          <div className={`be-body be-body--${mode}${errors.contentMd ? ' has-error' : ''}`}>
            {mode !== 'preview' && (
              <div className={`be-write${dropping ? ' is-dropping' : ''}`}>
                <AutoGrow
                  inputRef={body}
                  className="be-md"
                  value={draft.contentMd}
                  onChange={(e) => set('contentMd', e.target.value)}
                  onKeyDown={onBodyKeyDown}
                  onPaste={onBodyPaste}
                  onDrop={onBodyDrop}
                  onDragOver={(e) => {
                    if (Array.from(e.dataTransfer.items).some((i) => i.type.startsWith('image/'))) {
                      e.preventDefault();
                      setDropping(true);
                    }
                  }}
                  onDragLeave={() => setDropping(false)}
                  onSelect={(e) => (caret.current = e.currentTarget.selectionStart)}
                  placeholder="Start writing. Use ## for a section heading, - for a list, and paste or drop images straight in."
                  aria-label="Article body (Markdown)"
                  minRows={18}
                  spellCheck
                />
                {dropping && (
                  <div className="be-drop-veil" aria-hidden="true">
                    <Icon name="image-plus" />
                    Drop to add the image here
                  </div>
                )}
              </div>
            )}
            {mode !== 'write' && (
              <div className="be-live" aria-label="Preview">
                <ProsePreview md={draft.contentMd} />
              </div>
            )}
          </div>
          {errors.contentMd && <p className="be-error">{errors.contentMd}</p>}
          <div className="be-stats" aria-live="off">
            <span>{words.toLocaleString()} words</span>
            <span>{minutes} min read</span>
            <span>
              {headingCount} {headingCount === 1 ? 'section' : 'sections'}
            </span>
            <span className="be-stats-tip">
              Markdown: ## heading · **bold** · *italic* · [link](/features) ·{' '}
              {'[[calculator:zakah]]'}
            </span>
          </div>

          {/* takeaways */}
          <div className="be-extra">
            <div className="be-extra-head">
              <div>
                <h2>Key takeaways</h2>
                <p>Shown in a summary box at the top of the article. Up to 6 short points.</p>
              </div>
              <span className="be-extra-count">
                {draft.keyTakeaways.filter((t) => t.trim()).length} / 6
              </span>
            </div>
            <ol className="be-list">
              {draft.keyTakeaways.map((t, i) => (
                <li key={i}>
                  <span className="be-list-n">{i + 1}</span>
                  <input
                    value={t}
                    maxLength={240}
                    placeholder="One clear, useful point"
                    aria-label={`Takeaway ${i + 1}`}
                    onChange={(e) =>
                      set(
                        'keyTakeaways',
                        draft.keyTakeaways.map((x, j) => (j === i ? e.target.value : x)),
                      )
                    }
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        if (draft.keyTakeaways.length < 6) {
                          const next = [...draft.keyTakeaways];
                          next.splice(i + 1, 0, '');
                          set('keyTakeaways', next);
                          requestAnimationFrame(() => {
                            const inputs =
                              document.querySelectorAll<HTMLInputElement>('.be-list input');
                            inputs[i + 1]?.focus();
                          });
                        }
                      } else if (e.key === 'Backspace' && !t && draft.keyTakeaways.length) {
                        e.preventDefault();
                        set(
                          'keyTakeaways',
                          draft.keyTakeaways.filter((_, j) => j !== i),
                        );
                        requestAnimationFrame(() => {
                          const inputs =
                            document.querySelectorAll<HTMLInputElement>('.be-list input');
                          inputs[Math.max(0, i - 1)]?.focus();
                        });
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="be-icon-btn"
                    aria-label={`Remove takeaway ${i + 1}`}
                    onClick={() =>
                      set(
                        'keyTakeaways',
                        draft.keyTakeaways.filter((_, j) => j !== i),
                      )
                    }
                  >
                    <Icon name="x" size="sm" />
                  </button>
                </li>
              ))}
            </ol>
            {draft.keyTakeaways.length < 6 && (
              <button
                type="button"
                className="be-add"
                onClick={() => {
                  set('keyTakeaways', [...draft.keyTakeaways, '']);
                  requestAnimationFrame(() => {
                    const inputs = document.querySelectorAll<HTMLInputElement>('.be-list input');
                    inputs[inputs.length - 1]?.focus();
                  });
                }}
              >
                <Icon name="plus" size="sm" />
                Add takeaway
              </button>
            )}
          </div>

          {/* FAQs */}
          <div className="be-extra">
            <div className="be-extra-head">
              <div>
                <h2>Frequently asked questions</h2>
                <p>
                  Shown as an accordion after the article, and marked up so Google can show them.
                </p>
              </div>
              <span className="be-extra-count">{draft.faqs.length} / 10</span>
            </div>
            <div className="be-faqs">
              {draft.faqs.map((f, i) => (
                <div key={i} className="be-faq">
                  <div className="be-faq-head">
                    <span className="be-list-n">Q{i + 1}</span>
                    <input
                      value={f.question}
                      maxLength={260}
                      placeholder="What do readers ask?"
                      aria-label={`Question ${i + 1}`}
                      onChange={(e) =>
                        set(
                          'faqs',
                          draft.faqs.map((x, j) =>
                            j === i ? { ...x, question: e.target.value } : x,
                          ),
                        )
                      }
                    />
                    <button
                      type="button"
                      className="be-icon-btn"
                      aria-label={`Move question ${i + 1} up`}
                      disabled={i === 0}
                      onClick={() => {
                        const next = [...draft.faqs];
                        [next[i - 1], next[i]] = [next[i]!, next[i - 1]!];
                        set('faqs', next);
                      }}
                    >
                      <Icon name="arrow-up" size="sm" />
                    </button>
                    <button
                      type="button"
                      className="be-icon-btn"
                      aria-label={`Remove question ${i + 1}`}
                      onClick={() =>
                        set(
                          'faqs',
                          draft.faqs.filter((_, j) => j !== i),
                        )
                      }
                    >
                      <Icon name="trash-2" size="sm" />
                    </button>
                  </div>
                  <AutoGrow
                    value={f.answer}
                    maxLength={1200}
                    minRows={2}
                    placeholder="A clear, direct answer. 40–80 words works well."
                    aria-label={`Answer ${i + 1}`}
                    onChange={(e) =>
                      set(
                        'faqs',
                        draft.faqs.map((x, j) => (j === i ? { ...x, answer: e.target.value } : x)),
                      )
                    }
                  />
                </div>
              ))}
            </div>
            {draft.faqs.length < 10 && (
              <button
                type="button"
                className="be-add"
                onClick={() => set('faqs', [...draft.faqs, { question: '', answer: '' }])}
              >
                <Icon name="plus" size="sm" />
                Add question
              </button>
            )}
          </div>
        </div>

        {/* ---- settings panel ---- */}
        {panelOpen && (
          <button
            type="button"
            className="be-scrim"
            aria-label="Close settings"
            onClick={() => setPanelOpen(false)}
          />
        )}
        <aside className="be-panel" aria-label="Article settings" hidden={!panelOpen}>
          <div className="be-panel-head">
            <h2>Settings</h2>
            <button
              type="button"
              className="be-icon-btn"
              aria-label="Close settings"
              onClick={() => setPanelOpen(false)}
            >
              <Icon name="x" size="sm" />
            </button>
          </div>

          <PanelSection
            id="post"
            title="Post"
            icon="file-text"
            open={sections.post}
            onToggle={() => setSections((s) => ({ ...s, post: !s.post }))}
          >
            <Field
              label="Excerpt"
              htmlFor="be-excerpt"
              error={errors.excerpt}
              counter={<Counter n={draft.excerpt.trim().length} min={110} max={160} />}
              hint="Shown on cards, and used as the search description unless you set one."
            >
              <AutoGrow
                id="be-excerpt"
                inputRef={excerptRef}
                className="be-input"
                minRows={3}
                value={draft.excerpt}
                maxLength={500}
                onChange={(e) => set('excerpt', e.target.value)}
                placeholder="Two sentences that make someone want to read on"
              />
            </Field>

            <Field
              label="URL"
              htmlFor="be-slug"
              hint={
                status === 'published' && post && draft.slug !== post.slug ? (
                  <span className="be-warn">
                    <Icon name="triangle-alert" size="sm" />
                    Changing the URL of a live article breaks links already shared.
                  </span>
                ) : (
                  `${BLOG_SITE_URL.replace(/^https?:\/\//, '')}/blog/${draft.slug || '…'}`
                )
              }
            >
              <div className="be-affix">
                <span>/blog/</span>
                <input
                  id="be-slug"
                  value={draft.slug}
                  onChange={(e) => {
                    setSlugTouched(true);
                    set('slug', toBlogSlug(e.target.value));
                  }}
                  placeholder="article-url"
                  maxLength={120}
                />
                {slugTouched && draft.title && draft.slug !== toBlogSlug(draft.title) && (
                  <button
                    type="button"
                    className="be-affix-btn"
                    title="Match the title"
                    aria-label="Make the URL match the title"
                    onClick={() => {
                      setSlugTouched(false);
                      set('slug', toBlogSlug(draft.title));
                    }}
                  >
                    <Icon name="refresh-cw" size="sm" />
                  </button>
                )}
              </div>
            </Field>

            <Field label="Category" htmlFor="be-category" error={errors.category}>
              <select
                id="be-category"
                className="be-input"
                value={draft.category}
                onChange={(e) => set('category', e.target.value)}
              >
                {categories.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </Field>

            <TagInput
              label="Tags"
              value={draft.tags}
              onChange={(v) => set('tags', v)}
              placeholder="Type a tag and press Enter"
              hint="Each tag gets its own page on the blog."
              max={12}
            />

            <Field label="Language">
              <div className="be-seg be-seg--full" role="group" aria-label="Language">
                {(
                  [
                    ['en', 'English'],
                    ['ha', 'Hausa'],
                  ] as const
                ).map(([k, label]) => (
                  <button
                    key={k}
                    type="button"
                    aria-pressed={draft.locale === k}
                    onClick={() => set('locale', k)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </Field>

            <Field
              label={draft.locale === 'en' ? 'Hausa version (URL)' : 'English version (URL)'}
              htmlFor="be-translation"
              hint="Links the two versions, so readers and Google can switch between them."
            >
              <div className="be-affix">
                <span>/blog/</span>
                <input
                  id="be-translation"
                  value={draft.translationSlug}
                  onChange={(e) => set('translationSlug', toBlogSlug(e.target.value))}
                  placeholder="optional"
                  maxLength={120}
                />
              </div>
            </Field>

            <Switch
              checked={draft.featured}
              onChange={(v) => set('featured', v)}
              label="Feature this article"
              hint="Shown large at the top of the blog and first on the home page."
            />
          </PanelSection>

          <PanelSection
            id="seo"
            title="Search & social"
            icon="search"
            aside={<SeoScoreRing score={audit.score} size={26} />}
            open={sections.seo}
            onToggle={() => setSections((s) => ({ ...s, seo: !s.seo }))}
          >
            <SerpPreview
              siteUrl={BLOG_SITE_URL}
              slug={draft.slug}
              title={audit.effectiveTitle}
              description={audit.effectiveDesc}
            />
            <Field
              label="Search title"
              htmlFor="be-seo-title"
              counter={
                <Counter n={(draft.seoTitle || draft.title).trim().length} min={35} max={60} />
              }
              hint="Leave empty to use the article title."
            >
              <input
                id="be-seo-title"
                className="be-input"
                value={draft.seoTitle}
                maxLength={120}
                onChange={(e) => set('seoTitle', e.target.value)}
                placeholder={draft.title || 'Title shown in Google'}
              />
            </Field>
            <Field
              label="Meta description"
              htmlFor="be-seo-desc"
              counter={
                <Counter
                  n={(draft.seoDescription || draft.excerpt).trim().length}
                  min={110}
                  max={160}
                />
              }
              hint="Leave empty to use the excerpt."
            >
              <AutoGrow
                id="be-seo-desc"
                className="be-input"
                minRows={3}
                value={draft.seoDescription}
                maxLength={320}
                onChange={(e) => set('seoDescription', e.target.value)}
                placeholder={draft.excerpt || 'Description shown in Google'}
              />
            </Field>
            <TagInput
              label="Keywords"
              value={draft.seoKeywords}
              onChange={(v) => set('seoKeywords', v)}
              placeholder="e.g. halal business financing"
              hint="The first keyword is the one the checklist looks for."
              max={15}
              suggestions={draft.tags}
            />
            <Field
              label="Canonical URL"
              htmlFor="be-canonical"
              error={errors.canonicalUrl}
              hint="Only if this article first appeared elsewhere."
            >
              <input
                id="be-canonical"
                className="be-input"
                value={draft.canonicalUrl}
                onChange={(e) => set('canonicalUrl', e.target.value)}
                placeholder={liveUrl}
                inputMode="url"
              />
            </Field>
            <div className="be-checks-head">
              <span>Checklist</span>
              <span>
                {audit.passed} of {audit.checks.length} done
              </span>
            </div>
            <SeoChecklist checks={audit.checks} />
          </PanelSection>

          <PanelSection
            id="author"
            title="Author"
            icon="user"
            aside={<span className="be-section-aside">{draft.authorName}</span>}
            open={sections.author}
            onToggle={() => setSections((s) => ({ ...s, author: !s.author }))}
          >
            <Field label="Name" htmlFor="be-author">
              <input
                id="be-author"
                className="be-input"
                value={draft.authorName}
                maxLength={120}
                onChange={(e) => set('authorName', e.target.value)}
              />
            </Field>
            <Field label="Role" htmlFor="be-role">
              <input
                id="be-role"
                className="be-input"
                value={draft.authorRole}
                maxLength={120}
                onChange={(e) => set('authorRole', e.target.value)}
                placeholder="e.g. Chartered Accountant"
              />
            </Field>
            <Field
              label="Short bio"
              htmlFor="be-bio"
              counter={<Counter n={draft.authorBio.length} max={400} />}
              hint="Shown at the end of the article. Say why the author knows this topic."
            >
              <AutoGrow
                id="be-bio"
                className="be-input"
                minRows={3}
                value={draft.authorBio}
                maxLength={400}
                onChange={(e) => set('authorBio', e.target.value)}
              />
            </Field>
            <Field label="LinkedIn" htmlFor="be-linkedin" error={errors.authorLinkedinUrl}>
              <input
                id="be-linkedin"
                className="be-input"
                value={draft.authorLinkedinUrl}
                onChange={(e) => set('authorLinkedinUrl', e.target.value)}
                placeholder="https://linkedin.com/in/…"
                inputMode="url"
              />
            </Field>
          </PanelSection>

          {post && post.status !== 'draft' && (
            <PanelSection
              id="stats"
              title="Performance"
              icon="bar-chart-3"
              open={sections.stats}
              onToggle={() => setSections((s) => ({ ...s, stats: !s.stats }))}
            >
              <dl className="be-perf">
                <div>
                  <dt>Views</dt>
                  <dd>{post.viewsCount.toLocaleString()}</dd>
                </div>
                <div>
                  <dt>Found it helpful</dt>
                  <dd>{post.likesCount.toLocaleString()}</dd>
                </div>
                <div>
                  <dt>Trial clicks</dt>
                  <dd>{post.ctaClicksCount.toLocaleString()}</dd>
                </div>
                <div>
                  <dt>Leads to CRM</dt>
                  <dd>{post.leadsCount.toLocaleString()}</dd>
                </div>
              </dl>
            </PanelSection>
          )}
        </aside>
      </div>

      {/* ---- dialogs ---- */}
      <MediaPicker
        open={mediaFor !== null}
        onClose={() => setMediaFor(null)}
        title={mediaFor === 'cover' ? 'Choose a cover image' : 'Add an image to the article'}
        onPick={(path, alt) => {
          if (mediaFor === 'cover') {
            set('coverImageUrl', path);
            if (!draft.coverImageAlt.trim()) set('coverImageAlt', alt);
          } else {
            const el = body.current;
            if (el) el.setSelectionRange(caret.current, caret.current);
            edit((v, s, e) =>
              insertBlock(v, s, e, `![${alt}](${path})`, { offset: 2, length: alt.length }),
            );
          }
        }}
      />

      <Modal
        open={publishOpen}
        onClose={() => setPublishOpen(false)}
        title="Ready to publish?"
        sub={draft.title || 'Untitled article'}
      >
        <div className="stack-md">
          <div className="be-publish-options" role="radiogroup" aria-label="When to publish">
            <label className={`be-option${publishWhen === 'now' ? ' is-on' : ''}`}>
              <input
                type="radio"
                name="when"
                checked={publishWhen === 'now'}
                onChange={() => setPublishWhen('now')}
              />
              <span>
                <strong>Publish now</strong>
                <span>Goes live on the blog straight away.</span>
              </span>
            </label>
            <label className={`be-option${publishWhen === 'later' ? ' is-on' : ''}`}>
              <input
                type="radio"
                name="when"
                checked={publishWhen === 'later'}
                onChange={() => setPublishWhen('later')}
              />
              <span>
                <strong>Schedule for later</strong>
                <span>Publishes itself at the time you choose.</span>
              </span>
            </label>
            {publishWhen === 'later' && (
              <input
                type="datetime-local"
                className="input"
                value={scheduleAt}
                min={toLocalInput(new Date(Date.now() + 5 * 60_000).toISOString())}
                onChange={(e) => setScheduleAt(e.target.value)}
                aria-label="Publish date and time"
              />
            )}
          </div>

          <div
            className={`be-publish-seo be-publish-seo--${audit.score >= 80 ? 'good' : audit.score >= 55 ? 'fair' : 'poor'}`}
          >
            <SeoScoreRing score={audit.score} />
            <div>
              <strong>
                {audit.score >= 80
                  ? 'Well set up for search'
                  : `${audit.checks.length - audit.passed} search improvements left`}
              </strong>
              <span>
                {audit.score >= 80
                  ? 'Title, description and structure look good.'
                  : audit.checks
                      .filter((c) => !c.ok)
                      .slice(0, 2)
                      .map((c) => c.fix)
                      .join(' ')}
              </span>
            </div>
            {audit.score < 80 && (
              <button
                type="button"
                className="be-link-btn"
                onClick={() => {
                  setPublishOpen(false);
                  setPanelOpen(true);
                  setSections((s) => ({ ...s, seo: true }));
                }}
              >
                Review
              </button>
            )}
          </div>

          <Switch
            checked={draft.featured}
            onChange={(v) => set('featured', v)}
            label="Feature on the blog and home page"
          />

          <div className="be-dialog-actions">
            <Button variant="ghost" onClick={() => setPublishOpen(false)}>
              Not yet
            </Button>
            <Button onClick={() => void confirmPublish()} disabled={Boolean(saving)}>
              {saving
                ? 'Publishing…'
                : publishWhen === 'later'
                  ? 'Schedule article'
                  : 'Publish now'}
            </Button>
          </div>
        </div>
      </Modal>

      <ArticlePreview
        open={previewOpen}
        onClose={() => setPreviewOpen(false)}
        article={{
          title: draft.title,
          subtitle: draft.subtitle,
          category: draft.category,
          authorName: draft.authorName,
          authorRole: draft.authorRole,
          coverImageUrl: draft.coverImageUrl,
          coverImageAlt: draft.coverImageAlt,
          keyTakeaways: draft.keyTakeaways,
          faqs: draft.faqs,
          contentMd: draft.contentMd,
          readingMinutes: minutes,
        }}
      />
    </div>
  );
}

function ToolButton({
  icon,
  label,
  keys,
  onClick,
  disabled,
}: {
  icon: string;
  label: string;
  keys?: string;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      className="be-tool"
      onMouseDown={(e) => e.preventDefault() /* keep the text selection */}
      onClick={onClick}
      disabled={disabled}
      aria-label={keys ? `${label} (${keys})` : label}
      title={keys ? `${label}  ${keys}` : label}
    >
      <Icon name={icon} size="sm" />
    </button>
  );
}

const INSERTS: { label: string; hint: string; icon: string; snippet: string }[] = [
  {
    label: 'Zakah calculator',
    hint: 'Nisab and Zakah due',
    icon: 'calculator',
    snippet: '[[calculator:zakah]]',
  },
  {
    label: 'Murabahah calculator',
    hint: 'Fixed-markup instalments',
    icon: 'calculator',
    snippet: '[[calculator:murabaha]]',
  },
  {
    label: 'Payroll calculator',
    hint: 'Pension, NHF and total cost',
    icon: 'calculator',
    snippet: '[[calculator:payroll]]',
  },
  { label: 'Code block', hint: 'Fixed-width text', icon: 'code', snippet: '```\ncode\n```' },
];

function InsertMenu({ onPick }: { onPick: (snippet: string) => void }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent | globalThis.KeyboardEvent) => {
      if (
        e instanceof globalThis.KeyboardEvent
          ? e.key === 'Escape'
          : !box.current?.contains(e.target as Node)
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
  return (
    <div className="be-insert" ref={box}>
      <button
        type="button"
        className="be-tool be-tool--text"
        aria-expanded={open}
        aria-haspopup="menu"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => setOpen((o) => !o)}
      >
        <Icon name="plus" size="sm" />
        <span>Insert</span>
      </button>
      {open && (
        <div className="be-menu" role="menu">
          {INSERTS.map((it) => (
            <button
              key={it.label}
              type="button"
              role="menuitem"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                onPick(it.snippet);
                setOpen(false);
              }}
            >
              <Icon name={it.icon} size="sm" />
              <span>
                <strong>{it.label}</strong>
                <span>{it.hint}</span>
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
