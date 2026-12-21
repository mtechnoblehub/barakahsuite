'use client';

import {
  Alert,
  Badge,
  Button,
  Card,
  EmptyState,
  LegalText,
  Modal,
  PageHead,
  Skeleton,
  TextAreaField,
  TextField,
  useToast,
} from '@barakah/ui';
import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { SectionTabs } from '@/components/console';
import { act, ApiError, get } from '@/lib/api';
import { useSession } from '@/lib/session';

interface TermsVersion {
  id: string;
  version: string | null;
  status: 'draft' | 'published' | 'superseded';
  title: string;
  lead: string | null;
  body: string;
  changeNote: string | null;
  updatedAt: string;
  updatedBy: string | null;
  publishedAt: string | null;
  publishedBy: string | null;
  consentCount: number | null;
}
type HistoryRow = Omit<TermsVersion, 'body' | 'lead'>;
interface Overview {
  published: TermsVersion | null;
  draft: TermsVersion | null;
  history: HistoryRow[];
}

const when = (iso: string | null) =>
  iso
    ? new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeStyle: 'short' }).format(
        new Date(iso),
      )
    : '—';

const FORMAT_HELP = [
  ['## 2. Heading', 'a section heading'],
  ['## Heading {#financial-records}', 'a heading other pages link to (keep this one)'],
  ['- item', 'a bulleted list, one line per item'],
  ['**words**', 'bold'],
  ['[label](https://…)', 'a link: https://, mailto: or a site path such as /contact'],
  ['blank line', 'starts a new paragraph'],
];

type Scope = 'funding' | 'takaful' | 'investment' | 'terms' | 'privacy';

const SCOPE: Record<
  Scope,
  { tab: string; name: string; agreeWhen: string; empty: string; site?: string }
> = {
  funding: {
    tab: 'Funding',
    name: 'Funding Terms and Conditions',
    agreeWhen: 'when they submit a funding application',
    empty: 'Businesses cannot submit a funding application until a version is published.',
  },
  takaful: {
    tab: 'Takaful',
    name: 'Takaful Terms and Privacy Notice',
    agreeWhen: 'before they enrol a Takaful policy',
    empty: 'Businesses cannot enrol a Takaful policy until a version is published.',
  },
  investment: {
    tab: 'Investments',
    name: 'Investment Terms and Privacy Notice',
    agreeWhen: 'before they apply to invest or ask a provider to contact them',
    empty: 'Businesses cannot apply to invest until a version is published.',
  },
  terms: {
    tab: 'Terms of Use',
    name: 'Terms of Use',
    agreeWhen: 'by using Barakah Suite',
    empty: 'The website shows "not available" at /terms until a version is published.',
    site: '/terms',
  },
  privacy: {
    tab: 'Privacy Policy',
    name: 'Privacy Policy',
    agreeWhen: 'by using Barakah Suite',
    empty: 'The website shows "not available" at /privacy until a version is published.',
    site: '/privacy',
  },
};

const TABS = [
  { key: 'funding' as const, label: SCOPE.funding.tab, icon: 'banknote' },
  { key: 'takaful' as const, label: SCOPE.takaful.tab, icon: 'shield-check' },
  { key: 'investment' as const, label: SCOPE.investment.tab, icon: 'trending-up' },
  { key: 'terms' as const, label: SCOPE.terms.tab, icon: 'scale' },
  { key: 'privacy' as const, label: SCOPE.privacy.tab, icon: 'lock' },
];

export default function FundingTermsPage() {
  const toast = useToast();
  const { state } = useSession();
  const perms = state.status === 'ready' ? state.staff.permissions : undefined;
  const role = state.status === 'ready' ? state.staff.role : '';
  const canEdit = perms
    ? perms.includes('funding:approve') || perms.includes('settings:manage')
    : role === 'super_admin';

  const [scope, setScope] = useState<Scope>('funding');
  const [data, setData] = useState<Overview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [title, setTitle] = useState('');
  const [lead, setLead] = useState('');
  const [body, setBody] = useState('');
  const [busy, setBusy] = useState(false);
  const [publishOpen, setPublishOpen] = useState(false);
  const [changeNote, setChangeNote] = useState('');
  const [discardOpen, setDiscardOpen] = useState(false);
  const [viewing, setViewing] = useState<TermsVersion | null>(null);

  const load = useCallback(async () => {
    try {
      setData(null);
      const d = await get<Overview>(`/admin/funding-terms?scope=${scope}`);
      setData(d);
      // edit the draft if there is one, otherwise start from the text in force
      const base = d.draft ?? d.published;
      setTitle(base?.title ?? SCOPE[scope].name);
      setLead(base?.lead ?? '');
      setBody(base?.body ?? '');
      setError(null);
    } catch (e) {
      setError(
        e instanceof ApiError && e.status === 403
          ? 'Your role cannot view these terms.'
          : (e as Error).message,
      );
    }
  }, [scope]);

  useEffect(() => {
    void load();
  }, [load]);

  const base = data?.draft ?? data?.published;
  const unsaved =
    !!base &&
    (title !== base.title || (lead || null) !== (base.lead || null) || body !== base.body);
  const differsFromPublished =
    !!data?.published &&
    (title !== data.published.title ||
      (lead || null) !== (data.published.lead || null) ||
      body !== data.published.body);

  async function saveDraft(quiet = false) {
    await act('PUT', `/admin/funding-terms/draft?scope=${scope}`, {
      title: title.trim(),
      lead: lead.trim() || null,
      body,
    });
    if (!quiet) toast('Draft saved', 'success');
  }

  async function onSave() {
    setBusy(true);
    try {
      await saveDraft();
      await load();
    } catch (e) {
      toast((e as Error).message, 'danger');
    } finally {
      setBusy(false);
    }
  }

  async function onPublish(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      if (unsaved || !data?.draft) await saveDraft(true);
      const res = await act<{ version: string }>(
        'POST',
        `/admin/funding-terms/publish?scope=${scope}`,
        {
          changeNote: changeNote.trim(),
        },
      );
      toast(`Version ${res.version} is now in force`, 'success');
      setPublishOpen(false);
      setChangeNote('');
      await load();
    } catch (err) {
      toast((err as Error).message, 'danger');
    } finally {
      setBusy(false);
    }
  }

  async function onDiscard() {
    setBusy(true);
    try {
      await act('DELETE', `/admin/funding-terms/draft?scope=${scope}`);
      toast('Draft discarded', 'success');
      setDiscardOpen(false);
      await load();
    } catch (err) {
      toast((err as Error).message, 'danger');
    } finally {
      setBusy(false);
    }
  }

  async function onView(v: HistoryRow) {
    try {
      setViewing(
        await get<TermsVersion>(`/admin/funding-terms/versions/${encodeURIComponent(v.version!)}`),
      );
    } catch (err) {
      toast((err as Error).message, 'danger');
    }
  }

  if (error) {
    return (
      <>
        <PageHead title="Terms & privacy" />
        <SectionTabs label="Which terms" value={scope} onChange={setScope} items={TABS} />
        <Alert tone="danger">{error}</Alert>
      </>
    );
  }
  if (!data) {
    return (
      <>
        <PageHead title="Terms & privacy" />
        <SectionTabs label="Which terms" value={scope} onChange={setScope} items={TABS} />
        <Skeleton lines={10} />
      </>
    );
  }

  const pub = data.published;

  return (
    <>
      <PageHead
        title="Terms & privacy"
        sub={
          SCOPE[scope].site
            ? `The ${SCOPE[scope].name} shown on the website at ${SCOPE[scope].site}, which everyone agrees to ${SCOPE[scope].agreeWhen}. Each published version is kept and can be read again.`
            : `The ${SCOPE[scope].name} businesses accept ${SCOPE[scope].agreeWhen}. Each published version is kept, and every acceptance records the version agreed to.`
        }
      />
      <SectionTabs label="Which terms" value={scope} onChange={setScope} items={TABS} />

      <Card title="In force">
        {pub ? (
          <dl className="kv compact">
            <dt>Version</dt>
            <dd>
              <strong>{pub.version}</strong>
            </dd>
            <dt>Published</dt>
            <dd>
              {when(pub.publishedAt)}
              {pub.publishedBy ? ` by ${pub.publishedBy}` : ''}
            </dd>
            <dt>What changed</dt>
            <dd>{pub.changeNote ?? '—'}</dd>
            {pub.consentCount !== null && (
              <>
                <dt>Businesses agreed</dt>
                <dd>{pub.consentCount}</dd>
              </>
            )}
          </dl>
        ) : (
          <EmptyState icon="file-text" title="Nothing published yet">
            {SCOPE[scope].empty}
          </EmptyState>
        )}
      </Card>

      {canEdit ? (
        <Card title={data.draft ? 'Draft' : 'Edit the terms'}>
          <p className="small muted" style={{ marginTop: 0 }}>
            {data.draft
              ? `Draft last saved ${when(data.draft.updatedAt)}${data.draft.updatedBy ? ` by ${data.draft.updatedBy}` : ''}. Nobody outside the console sees it until it is published.`
              : 'You are editing a copy of the version in force. Saving starts a draft; the public keeps seeing the published text until you publish.'}
            {unsaved && (
              <>
                {' '}
                <Badge tone="warning">Unsaved changes</Badge>
              </>
            )}
          </p>
          <div className="stack-form">
            <TextField
              label="Title"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              required
              maxLength={160}
            />
            <TextField
              label="Introduction (shown under the title)"
              value={lead}
              onChange={(e) => setLead(e.target.value)}
              maxLength={400}
            />
            <div className="cols-2" style={{ alignItems: 'start' }}>
              <TextAreaField
                label="Terms"
                value={body}
                onChange={(e) => setBody(e.target.value)}
                rows={28}
                maxLength={60000}
                style={{ fontFamily: 'var(--font-mono, monospace)', fontSize: '0.85rem' }}
              />
              <div className="field">
                <span className="small muted">Preview, as businesses will see it</span>
                <div
                  className="legal-preview"
                  style={{
                    border: '1px solid var(--line)',
                    borderRadius: 8,
                    padding: '4px 16px',
                    maxHeight: 640,
                    overflow: 'auto',
                  }}
                >
                  <h1 style={{ fontSize: '1.3rem' }}>{title || 'Untitled'}</h1>
                  {lead && <p className="muted">{lead}</p>}
                  <LegalText body={body} />
                </div>
              </div>
            </div>
            <details>
              <summary className="small">How to format the terms</summary>
              <table className="table" style={{ marginTop: 8 }}>
                <tbody>
                  {FORMAT_HELP.map(([write, gives]) => (
                    <tr key={write}>
                      <td>
                        <code>{write}</code>
                      </td>
                      <td className="small">{gives}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </details>
            <div className="actions" style={{ justifyContent: 'flex-end' }}>
              {data.draft && (
                <Button variant="secondary" onClick={() => setDiscardOpen(true)} disabled={busy}>
                  Discard draft
                </Button>
              )}
              <Button
                variant="secondary"
                loading={busy}
                disabled={!unsaved && !!data.draft}
                onClick={() => void onSave()}
              >
                Save draft
              </Button>
              <Button
                disabled={busy || (!differsFromPublished && !!pub)}
                onClick={() => setPublishOpen(true)}
              >
                Publish…
              </Button>
            </div>
          </div>
        </Card>
      ) : (
        <Alert tone="info">
          You can read the terms here. Publishing a new version needs the funding approval or
          settings permission.
        </Alert>
      )}

      <Card title="All versions">
        {data.history.length === 0 ? (
          <p className="small muted">No versions published yet.</p>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Version</th>
                  <th>Published</th>
                  <th>What changed</th>
                  <th className="num-col">Businesses on it</th>
                  <th className="num-col">Text</th>
                </tr>
              </thead>
              <tbody>
                {data.history.map((v) => (
                  <tr key={v.id}>
                    <td>
                      <strong>{v.version}</strong>{' '}
                      {v.status === 'published' ? (
                        <Badge tone="success">In force</Badge>
                      ) : (
                        <Badge tone="neutral">Replaced</Badge>
                      )}
                    </td>
                    <td className="small">
                      {when(v.publishedAt)}
                      {v.publishedBy ? ` · ${v.publishedBy}` : ''}
                    </td>
                    <td className="small">{v.changeNote ?? '—'}</td>
                    <td className="num num-col">{v.consentCount ?? '—'}</td>
                    <td className="num-col">
                      <Button small variant="secondary" onClick={() => void onView(v)}>
                        View
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Modal open={publishOpen} title="Publish these terms?" onClose={() => setPublishOpen(false)}>
        <form onSubmit={onPublish} className="stack-form">
          <p style={{ margin: 0 }}>
            The new version goes live on the website within a minute and replaces{' '}
            {pub ? <strong>{pub.version}</strong> : 'nothing'}. Businesses that agreed to an earlier
            version keep that agreement; anyone submitting from now on agrees to this one. Published
            text cannot be edited afterwards: a correction means publishing another version.
          </p>
          <TextAreaField
            label="What changed (shown in the version history)"
            value={changeNote}
            onChange={(e) => setChangeNote(e.target.value)}
            required
            minLength={4}
            maxLength={500}
            rows={3}
          />
          <div className="actions" style={{ justifyContent: 'flex-end' }}>
            <Button type="button" variant="secondary" onClick={() => setPublishOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" loading={busy}>
              Publish
            </Button>
          </div>
        </form>
      </Modal>

      <Modal open={discardOpen} title="Discard the draft?" onClose={() => setDiscardOpen(false)}>
        <div className="stack">
          <p style={{ margin: 0 }}>
            The draft&apos;s changes are lost. The published terms are not affected.
          </p>
          <div className="actions" style={{ justifyContent: 'flex-end' }}>
            <Button variant="secondary" onClick={() => setDiscardOpen(false)}>
              Keep it
            </Button>
            <Button variant="danger" loading={busy} onClick={() => void onDiscard()}>
              Discard draft
            </Button>
          </div>
        </div>
      </Modal>

      <Modal
        open={Boolean(viewing)}
        wide
        title={viewing ? `${viewing.title} · ${viewing.version}` : ''}
        onClose={() => setViewing(null)}
      >
        {viewing && (
          <div>
            <p className="small muted" style={{ marginTop: 0 }}>
              Published {when(viewing.publishedAt)}
              {viewing.publishedBy ? ` by ${viewing.publishedBy}` : ''}
            </p>
            {viewing.lead && <p className="muted">{viewing.lead}</p>}
            <LegalText body={viewing.body} />
          </div>
        )}
      </Modal>
    </>
  );
}
