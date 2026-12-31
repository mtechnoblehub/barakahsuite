'use client';

import {
  Badge,
  Button,
  EmptyState,
  Icon,
  Modal,
  PageHead,
  RowActions,
  Skeleton,
  Stat,
  useToast,
  plainLabel,
} from '@barakah/ui';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { type KeyboardEvent, useCallback, useEffect, useMemo, useState } from 'react';
import { computeSeoAudit, SeoScoreRing } from '@/components/blog/seo-checklist';
import {
  BLOG_SITE_URL,
  type BlogComment,
  type BlogListResponse,
  type BlogPost,
  type BlogStatus,
  type BlogSubscriber,
  relativeTime,
  resolveMediaUrl,
  STATUS_LABEL,
  STATUS_TONE,
} from '@/components/blog/types';
import { act, API_URL, get, patch } from '@/lib/api';
import { today } from '@/lib/funding-admin';

type Tab = 'posts' | 'comments' | 'subscribers' | 'performance';
type StatusFilter = 'all' | BlogStatus;
type CommentFilter = 'pending' | 'approved' | 'hidden' | 'all';

function seoScore(p: BlogPost) {
  return computeSeoAudit({
    title: p.title,
    slug: p.slug,
    excerpt: p.excerpt,
    contentMd: p.contentMd,
    seoTitle: p.seoTitle ?? '',
    seoDescription: p.seoDescription ?? '',
    seoKeywords: p.seoKeywords.join(', '),
    coverImageUrl: p.coverImageUrl ?? '',
    coverImageAlt: p.coverImageAlt ?? '',
    keyTakeaways: p.keyTakeaways.join('\n'),
    faqsCount: p.faqs.length,
  }).score;
}

function initials(name: string) {
  return (
    name
      .split(/\s+/)
      .filter(Boolean)
      .map((p) => p[0])
      .slice(0, 2)
      .join('')
      .toUpperCase() || '?'
  );
}

export default function AdminBlogPage() {
  const toast = useToast();
  const router = useRouter();
  const [tab, setTab] = useState<Tab>('posts');
  const [data, setData] = useState<BlogListResponse | null>(null);
  const [comments, setComments] = useState<BlogComment[]>([]);
  const [subscribers, setSubscribers] = useState<BlogSubscriber[]>([]);
  const [loading, setLoading] = useState(true);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [localeFilter, setLocaleFilter] = useState<'' | 'en' | 'ha'>('');
  const [search, setSearch] = useState('');
  const [commentFilter, setCommentFilter] = useState<CommentFilter>('pending');
  const [deleteTarget, setDeleteTarget] = useState<BlogPost | null>(null);
  const [deleting, setDeleting] = useState(false);

  const load = useCallback(async () => {
    try {
      const [postRes, commentRes, subRes] = await Promise.all([
        get<BlogListResponse>('/admin/blog/posts'),
        get<{ comments: BlogComment[] }>('/admin/blog/comments'),
        get<{ subscribers: BlogSubscriber[] }>('/admin/blog/subscribers'),
      ]);
      setData(postRes);
      setComments(commentRes.comments);
      setSubscribers(subRes.subscribers);
    } catch (e) {
      toast((e as Error).message || 'Could not load the blog', 'danger');
    } finally {
      setLoading(false);
    }
  }, [toast]);

  useEffect(() => {
    void load();
  }, [load]);

  const posts = useMemo(() => data?.posts ?? [], [data]);
  const counts = useMemo(() => {
    const c: Record<StatusFilter, number> = {
      all: posts.length,
      draft: 0,
      scheduled: 0,
      published: 0,
      archived: 0,
    };
    for (const p of posts) c[p.status]++;
    return c;
  }, [posts]);

  const visible = useMemo(() => {
    const q = search.trim().toLowerCase();
    return posts.filter(
      (p) =>
        (statusFilter === 'all' || p.status === statusFilter) &&
        (!localeFilter || p.locale === localeFilter) &&
        (!q ||
          p.title.toLowerCase().includes(q) ||
          p.slug.includes(q) ||
          p.category.toLowerCase().includes(q) ||
          p.tags.some((t) => t.toLowerCase().includes(q))),
    );
  }, [posts, statusFilter, localeFilter, search]);

  const pendingCount = comments.filter((c) => c.status === 'pending').length;
  const shownComments = comments.filter(
    (c) => commentFilter === 'all' || c.status === commentFilter,
  );

  async function setStatus(p: BlogPost, status: BlogStatus) {
    try {
      await patch(`/admin/blog/posts/${p.id}`, {
        status,
        ...(status !== 'scheduled' ? { scheduledAt: null } : {}),
      });
      toast(
        status === 'published'
          ? 'Article published'
          : status === 'archived'
            ? 'Article archived'
            : 'Moved to drafts',
        'success',
      );
      await load();
    } catch (e) {
      toast((e as Error).message || 'Could not change the status', 'danger');
    }
  }

  async function duplicate(p: BlogPost) {
    try {
      const res = await act<{ id: string }>('POST', '/admin/blog/posts', {
        title: `${p.title} (copy)`.slice(0, 180),
        slug: `${p.slug}-copy-${Date.now().toString(36)}`.slice(0, 120),
        ...(p.subtitle ? { subtitle: p.subtitle } : {}),
        excerpt: p.excerpt,
        contentMd: p.contentMd,
        category: p.category,
        tags: p.tags,
        ...(p.coverImageUrl ? { coverImageUrl: p.coverImageUrl } : {}),
        ...(p.coverImageAlt ? { coverImageAlt: p.coverImageAlt } : {}),
        authorName: p.authorName,
        ...(p.authorRole ? { authorRole: p.authorRole } : {}),
        ...(p.authorBio ? { authorBio: p.authorBio } : {}),
        ...(p.authorLinkedinUrl ? { authorLinkedinUrl: p.authorLinkedinUrl } : {}),
        keyTakeaways: p.keyTakeaways,
        faqs: p.faqs,
        locale: p.locale,
        seoKeywords: p.seoKeywords,
        status: 'draft',
      });
      toast('Copy created as a draft', 'success');
      router.push(`/blog/${res.id}`);
    } catch (e) {
      toast((e as Error).message || 'Could not duplicate the article', 'danger');
    }
  }

  async function confirmDelete() {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await act('DELETE', `/admin/blog/posts/${deleteTarget.id}`);
      toast('Article deleted', 'success');
      setDeleteTarget(null);
      await load();
    } catch (e) {
      toast((e as Error).message || 'Could not delete the article', 'danger');
    } finally {
      setDeleting(false);
    }
  }

  async function moderate(id: string, next: 'approved' | 'hidden') {
    // update in place first, so the queue responds at once
    setComments((cs) => cs.map((c) => (c.id === id ? { ...c, status: next } : c)));
    try {
      await patch(`/admin/blog/comments/${id}`, { status: next });
      toast(next === 'approved' ? 'Comment approved' : 'Comment hidden', 'success');
    } catch (e) {
      toast((e as Error).message || 'Could not update the comment', 'danger');
      await load();
    }
  }

  async function removeSubscriber(id: string) {
    try {
      await act('DELETE', `/admin/blog/subscribers/${id}`);
      toast('Subscriber removed', 'success');
      setSubscribers((s) => s.filter((x) => x.id !== id));
    } catch (e) {
      toast((e as Error).message || 'Could not remove the subscriber', 'danger');
    }
  }

  function exportSubscribersCsv() {
    const header = 'Email,Name,Locale,Source Article,Status,Subscribed At\n';
    const rows = subscribers
      .map((s) =>
        [
          s.email,
          s.name ?? '',
          s.locale,
          s.sourceSlug ?? '',
          s.status,
          new Date(s.createdAt).toISOString(),
        ]
          .map((v) => `"${String(v).replace(/"/g, '""')}"`)
          .join(','),
      )
      .join('\n');
    const url = URL.createObjectURL(new Blob([header + rows], { type: 'text/csv;charset=utf-8;' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `barakah-blog-subscribers-${today()}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  const openRow = (p: BlogPost) => router.push(`/blog/${p.id}`);
  const onRowKey = (e: KeyboardEvent<HTMLElement>, p: BlogPost) => {
    if (e.target !== e.currentTarget) return;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      openRow(p);
    }
  };

  const summary = data?.summary;
  const ranked = [...posts]
    .filter((p) => p.status === 'published')
    .sort(
      (a, b) =>
        b.leadsCount * 20 +
        b.ctaClicksCount * 5 +
        b.viewsCount -
        (a.leadsCount * 20 + a.ctaClicksCount * 5 + a.viewsCount),
    );

  return (
    <div className="stack-md">
      <PageHead
        title="Blog"
        sub="Write and publish articles, moderate comments, and see which posts bring in leads."
        actions={
          <>
            <a
              href={`${BLOG_SITE_URL}/blog`}
              target="_blank"
              rel="noopener noreferrer"
              className="btn btn-ghost"
            >
              <Icon name="external-link" size="sm" />
              View blog
            </a>
            <Link href="/blog/new" className="btn btn-primary">
              <Icon name="plus" size="sm" />
              New article
            </Link>
          </>
        }
      />

      <div className="stats">
        <Stat
          label="Published"
          icon="file-check"
          value={summary?.published ?? 0}
          hint={`${summary?.scheduled ?? 0} scheduled · ${summary?.drafts ?? 0} drafts`}
        />
        <Stat
          label="Views"
          icon="eye"
          value={(summary?.totalViews ?? 0).toLocaleString()}
          hint={`${(summary?.totalLikes ?? 0).toLocaleString()} found it helpful`}
        />
        <Stat
          label="Leads from the blog"
          icon="trending-up"
          chip="gold"
          value={(summary?.totalLeads ?? 0).toLocaleString()}
          hint={`${(summary?.totalCtaClicks ?? 0).toLocaleString()} trial clicks`}
        />
        <Stat
          label="Subscribers"
          icon="mail"
          chip="blue"
          value={(summary?.activeSubscribers ?? 0).toLocaleString()}
          hint="Weekly digest"
        />
      </div>

      <div className="tabs" role="tablist" aria-label="Blog">
        {(
          [
            ['posts', 'Articles', posts.length],
            ['comments', 'Comments', pendingCount],
            ['subscribers', 'Subscribers', subscribers.length],
            ['performance', 'Performance', null],
          ] as const
        ).map(([key, label, n]) => (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={tab === key}
            className={`tab${tab === key ? ' is-active' : ''}`}
            onClick={() => setTab(key)}
          >
            {label}
            {n !== null && n > 0 && (
              <span className={`tab-count${key === 'comments' ? ' is-alert' : ''}`}>{n}</span>
            )}
          </button>
        ))}
      </div>

      {tab === 'posts' && (
        <div className="card bl-card">
          <div className="bl-toolbar">
            <div className="be-seg" role="group" aria-label="Status">
              {(['all', 'published', 'scheduled', 'draft', 'archived'] as const).map((s) => (
                <button
                  key={s}
                  type="button"
                  aria-pressed={statusFilter === s}
                  onClick={() => setStatusFilter(s)}
                >
                  {s === 'all' ? 'All' : s === 'draft' ? 'Drafts' : STATUS_LABEL[s]}
                  <span className="be-seg-count">{counts[s]}</span>
                </button>
              ))}
            </div>
            <div className="bl-toolbar-right">
              <select
                className="input bl-select"
                value={localeFilter}
                onChange={(e) => setLocaleFilter(e.target.value as '' | 'en' | 'ha')}
                aria-label="Language"
              >
                <option value="">All languages</option>
                <option value="en">English</option>
                <option value="ha">Hausa</option>
              </select>
              <label className="bl-search">
                <Icon name="search" size="sm" />
                <input
                  type="search"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Search articles"
                  aria-label="Search articles"
                />
              </label>
            </div>
          </div>

          {loading ? (
            <div className="bl-pad">
              <Skeleton lines={6} />
            </div>
          ) : posts.length === 0 ? (
            <EmptyState
              icon="book-open-text"
              title="Write your first article"
              action={
                <Link href="/blog/new" className="btn btn-primary">
                  <Icon name="plus" size="sm" />
                  New article
                </Link>
              }
            >
              Helpful guides bring readers from Google and turn them into leads in the Sales CRM.
            </EmptyState>
          ) : visible.length === 0 ? (
            <EmptyState
              icon="search"
              title="No articles match"
              action={
                <Button
                  variant="secondary"
                  onClick={() => {
                    setStatusFilter('all');
                    setLocaleFilter('');
                    setSearch('');
                  }}
                >
                  Clear filters
                </Button>
              }
            >
              Try another word, or show every status.
            </EmptyState>
          ) : (
            <ul className="bl-rows">
              {visible.map((p) => {
                const cover = resolveMediaUrl(API_URL, p.coverImageUrl);
                const score = seoScore(p);
                const when =
                  p.status === 'scheduled' && p.scheduledAt
                    ? `Publishes ${relativeTime(p.scheduledAt)}`
                    : p.status === 'published' && p.publishedAt
                      ? `Published ${relativeTime(p.publishedAt)}`
                      : `Edited ${relativeTime(p.updatedAt)}`;
                return (
                  <li
                    key={p.id}
                    className="bl-row"
                    tabIndex={0}
                    onClick={(e) => {
                      if ((e.target as HTMLElement).closest('a, button, dialog')) return;
                      openRow(p);
                    }}
                    onKeyDown={(e) => onRowKey(e, p)}
                    aria-label={`${p.title}, ${STATUS_LABEL[p.status]}`}
                  >
                    <span className="bl-thumb">
                      {cover ? (
                        <img src={cover} alt="" loading="lazy" />
                      ) : (
                        <Icon name="file-text" />
                      )}
                    </span>
                    <div className="bl-main">
                      <Link href={`/blog/${p.id}`} className="bl-title">
                        {p.title}
                      </Link>
                      <div className="bl-meta">
                        <span>{plainLabel(p.category)}</span>
                        <span aria-hidden="true">·</span>
                        <span>{when}</span>
                        <span aria-hidden="true">·</span>
                        <span>{p.authorName}</span>
                        {p.locale === 'ha' && <Badge tone="neutral">HA</Badge>}
                        {p.featured && (
                          <span className="bl-featured">
                            <Icon name="star" size="sm" />
                            Featured
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="bl-status">
                      <Badge tone={STATUS_TONE[p.status]}>{STATUS_LABEL[p.status]}</Badge>
                    </div>
                    <div className="bl-numbers" aria-label="Performance">
                      {p.status === 'published' ? (
                        <>
                          <span title="Views">
                            <Icon name="eye" size="sm" />
                            {p.viewsCount.toLocaleString()}
                          </span>
                          <span title="Leads to CRM">
                            <Icon name="trending-up" size="sm" />
                            {p.leadsCount}
                          </span>
                        </>
                      ) : (
                        <span className="muted">{p.readingTimeMinutes} min read</span>
                      )}
                    </div>
                    <div className="bl-seo" title={`SEO score ${score}`}>
                      <SeoScoreRing score={score} size={32} />
                    </div>
                    <div className="bl-actions">
                      <RowActions
                        title={p.title}
                        sub={`${STATUS_LABEL[p.status]} · /blog/${p.slug}`}
                        label={`Actions for ${p.title}`}
                        actions={[
                          { label: 'Edit', icon: 'pencil', onSelect: () => openRow(p) },
                          {
                            label: 'View on the blog',
                            icon: 'external-link',
                            hidden: p.status !== 'published',
                            onSelect: () =>
                              window.open(`${BLOG_SITE_URL}/blog/${p.slug}`, '_blank', 'noopener'),
                          },
                          {
                            label: 'Publish now',
                            icon: 'send',
                            hidden: p.status === 'published',
                            onSelect: () => setStatus(p, 'published'),
                          },
                          {
                            label: 'Move to drafts',
                            icon: 'file-text',
                            hidden: p.status === 'draft',
                            onSelect: () => setStatus(p, 'draft'),
                          },
                          { label: 'Duplicate', icon: 'copy', onSelect: () => duplicate(p) },
                          {
                            label: 'Archive',
                            icon: 'inbox',
                            hidden: p.status === 'archived',
                            onSelect: () => setStatus(p, 'archived'),
                          },
                          {
                            label: 'Delete',
                            icon: 'trash-2',
                            danger: true,
                            onSelect: () => setDeleteTarget(p),
                          },
                        ]}
                      />
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}

      {tab === 'comments' && (
        <div className="card bl-card">
          <div className="bl-toolbar">
            <div className="be-seg" role="group" aria-label="Comment status">
              {(['pending', 'approved', 'hidden', 'all'] as const).map((s) => (
                <button
                  key={s}
                  type="button"
                  aria-pressed={commentFilter === s}
                  onClick={() => setCommentFilter(s)}
                >
                  {s === 'pending' ? 'Waiting' : s[0]!.toUpperCase() + s.slice(1)}
                  <span className="be-seg-count">
                    {s === 'all' ? comments.length : comments.filter((c) => c.status === s).length}
                  </span>
                </button>
              ))}
            </div>
          </div>
          {loading ? (
            <div className="bl-pad">
              <Skeleton lines={4} />
            </div>
          ) : shownComments.length === 0 ? (
            <EmptyState
              icon="message-circle"
              title={commentFilter === 'pending' ? 'Nothing waiting' : 'No comments here'}
            >
              {commentFilter === 'pending'
                ? 'New comments from readers wait here until you approve them.'
                : 'Comments appear here once readers start the conversation.'}
            </EmptyState>
          ) : (
            <ul className="bl-comments">
              {shownComments.map((c) => (
                <li key={c.id} className={`bl-comment bl-comment--${c.status}`}>
                  <span className="be-avatar">{initials(c.authorName)}</span>
                  <div className="bl-comment-main">
                    <div className="bl-comment-meta">
                      <strong>{c.authorName}</strong>
                      {c.authorEmail && <span className="muted">{c.authorEmail}</span>}
                      <span className="muted">· {relativeTime(c.createdAt)}</span>
                      {c.status !== 'pending' && (
                        <Badge tone={c.status === 'approved' ? 'success' : 'neutral'}>
                          {c.status === 'approved' ? 'Approved' : 'Hidden'}
                        </Badge>
                      )}
                    </div>
                    <p>{c.body}</p>
                    <a
                      className="bl-comment-post"
                      href={`${BLOG_SITE_URL}/blog/${c.postSlug}#comments-heading`}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      On “{c.postTitle}”
                      <Icon name="arrow-up-right" size="sm" />
                    </a>
                  </div>
                  <div className="bl-comment-actions">
                    {c.status !== 'approved' && (
                      <Button small onClick={() => void moderate(c.id, 'approved')}>
                        <Icon name="check" size="sm" />
                        Approve
                      </Button>
                    )}
                    {c.status !== 'hidden' && (
                      <Button small variant="ghost" onClick={() => void moderate(c.id, 'hidden')}>
                        Hide
                      </Button>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {tab === 'subscribers' && (
        <div className="card stack-md">
          <div className="flex-between">
            <div>
              <strong>Newsletter subscribers</strong>
              <div className="muted small">Readers who signed up on the blog or an article.</div>
            </div>
            {subscribers.length > 0 && (
              <Button variant="secondary" small onClick={exportSubscribersCsv}>
                <Icon name="download" size="sm" />
                Export CSV
              </Button>
            )}
          </div>
          {loading ? (
            <Skeleton lines={4} />
          ) : !subscribers.length ? (
            <EmptyState icon="mail" title="No subscribers yet">
              Readers who join the weekly digest appear here.
            </EmptyState>
          ) : (
            <div className="table-wrap stack">
              <table className="table">
                <thead>
                  <tr>
                    <th>Email</th>
                    <th>Name</th>
                    <th>Language</th>
                    <th>Signed up from</th>
                    <th>Date</th>
                    <th aria-label="Actions" />
                  </tr>
                </thead>
                <tbody>
                  {subscribers.map((s) => (
                    <tr key={s.id}>
                      <td style={{ fontWeight: 600 }}>{s.email}</td>
                      <td>{s.name || '—'}</td>
                      <td>
                        <Badge tone="neutral">{s.locale.toUpperCase()}</Badge>
                      </td>
                      <td>{s.sourceSlug ? `/blog/${s.sourceSlug}` : 'Blog home'}</td>
                      <td>{new Date(s.createdAt).toLocaleDateString('en-NG')}</td>
                      <td style={{ textAlign: 'right' }}>
                        <Button variant="ghost" small onClick={() => void removeSubscriber(s.id)}>
                          Remove
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {tab === 'performance' && (
        <div className="card stack-md">
          <div>
            <strong>Which articles bring in business</strong>
            <div className="muted small">
              Published articles, ranked by leads, then trial clicks, then views.
            </div>
          </div>
          {!ranked.length ? (
            <EmptyState icon="bar-chart-3" title="No numbers yet">
              Publish an article to start seeing views, trial clicks and leads.
            </EmptyState>
          ) : (
            <div className="table-wrap stack">
              <table className="table">
                <thead>
                  <tr>
                    <th>Article</th>
                    <th className="num-col">Views</th>
                    <th className="num-col">Helpful</th>
                    <th className="num-col">Trial clicks</th>
                    <th className="num-col">Leads</th>
                    <th className="num-col">Lead rate</th>
                  </tr>
                </thead>
                <tbody>
                  {ranked.map((p) => (
                    <tr key={p.id}>
                      <td>
                        <Link href={`/blog/${p.id}`} style={{ fontWeight: 600 }}>
                          {p.title}
                        </Link>
                        <div className="muted small">
                          {p.category} · {p.locale.toUpperCase()}
                        </div>
                      </td>
                      <td className="num-col">{p.viewsCount.toLocaleString()}</td>
                      <td className="num-col">{p.likesCount.toLocaleString()}</td>
                      <td className="num-col">{p.ctaClicksCount.toLocaleString()}</td>
                      <td className="num-col">
                        <Badge tone={p.leadsCount > 0 ? 'success' : 'neutral'}>
                          {p.leadsCount}
                        </Badge>
                      </td>
                      <td className="num-col">
                        {p.viewsCount > 0
                          ? ((p.leadsCount / p.viewsCount) * 100).toFixed(1)
                          : '0.0'}
                        %
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      <Modal
        open={Boolean(deleteTarget)}
        onClose={() => setDeleteTarget(null)}
        title="Delete this article?"
      >
        <div className="stack-md">
          <p>
            <strong>{deleteTarget?.title}</strong> and its comments will be deleted for good.
            {deleteTarget?.status === 'published' &&
              ' Links people have shared to it will stop working. Archiving hides it and keeps it.'}
          </p>
          <div className="be-dialog-actions">
            <Button variant="ghost" onClick={() => setDeleteTarget(null)}>
              Cancel
            </Button>
            {deleteTarget?.status === 'published' && (
              <Button
                variant="secondary"
                onClick={() => {
                  const t = deleteTarget;
                  setDeleteTarget(null);
                  void setStatus(t, 'archived');
                }}
              >
                Archive instead
              </Button>
            )}
            <Button variant="danger" onClick={() => void confirmDelete()} disabled={deleting}>
              {deleting ? 'Deleting…' : 'Delete article'}
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
