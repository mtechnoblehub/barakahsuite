'use client';
import {
  Alert,
  Badge,
  Button,
  Card,
  EmptyState,
  Modal,
  PinnedAnnouncements,
  SelectField,
  Skeleton,
  TextAreaField,
  TextField,
  useToast,
} from '@barakah/ui';
import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { act, ApiError, get } from '@/lib/api';

type Audience = 'businesses' | 'partners' | 'everyone';
type Style = 'news' | 'warning' | 'update';
interface Row {
  id: string;
  audience: Audience;
  style: Style;
  title: string;
  body: string;
  linkUrl: string | null;
  linkLabel: string | null;
  live: boolean;
  createdAt: string;
  createdBy: string | null;
  endedAt: string | null;
  endedBy: string | null;
}

const AUDIENCE: Record<Audience, string> = {
  businesses: 'Businesses',
  partners: 'Partners',
  everyone: 'Businesses and partners',
};
const STYLE: Record<Style, string> = {
  news: 'News or promotion',
  warning: 'Warning (e.g. maintenance)',
  update: 'Update (asks people to refresh)',
};
const empty = {
  audience: 'partners' as Audience,
  style: 'news' as Style,
  title: '',
  body: '',
  url: '',
  label: '',
};
const day = (iso: string) => iso.slice(0, 16).replace('T', ' ');

/**
 * Pinned announcements: a banner at the top of every page of the business app and/or the Partner Hub, kept there
 * until staff end it. Separate from broadcasts, which arrive once among the notifications.
 */
export function PinnedAnnouncementsPanel() {
  const toast = useToast();
  const [rows, setRows] = useState<Row[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [f, setF] = useState(empty);
  const [busy, setBusy] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setRows((await get<{ announcements: Row[] }>('/admin/pinned-announcements')).announcements);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not load pinned announcements');
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const set = (k: keyof typeof empty) => (e: { target: { value: string } }) =>
    setF((x) => ({ ...x, [k]: e.target.value }));

  const publish = async (e: FormEvent) => {
    e.preventDefault();
    setBusy('new');
    setFormError(null);
    try {
      const r = await act<{ announcements: Row[] }>('POST', '/admin/pinned-announcements', {
        audience: f.audience,
        style: f.style,
        title: f.title.trim(),
        body: f.body.trim(),
        ...(f.url.trim() ? { link: { url: f.url.trim(), label: f.label.trim() } } : {}),
      });
      setRows(r.announcements);
      setOpen(false);
      setF(empty);
      toast('Pinned. It now shows at the top of every page', 'success');
    } catch (err) {
      setFormError(err instanceof ApiError ? err.message : 'Could not publish');
    } finally {
      setBusy(null);
    }
  };
  const end = async (a: Row) => {
    setBusy(a.id);
    try {
      setRows(
        (await act<{ announcements: Row[] }>('POST', `/admin/pinned-announcements/${a.id}/end`))
          .announcements,
      );
      toast(`"${a.title}" is no longer shown`, 'success');
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Could not end it', 'danger');
    } finally {
      setBusy(null);
    }
  };

  const live = rows?.filter((r) => r.live) ?? [];
  const past = rows?.filter((r) => !r.live) ?? [];

  return (
    <Card title="Pinned announcements">
      <div style={{ display: 'grid', gap: 16 }}>
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            gap: 12,
            justifyContent: 'space-between',
            alignItems: 'center',
          }}
        >
          <p className="small muted" style={{ margin: 0, maxInlineSize: '60ch' }}>
            A banner at the top of every page, for promotions, targets, maintenance and upgrades. It
            stays until you end it, and is kept apart from everyday notifications.
          </p>
          <Button onClick={() => setOpen(true)}>Pin an announcement</Button>
        </div>
        {error && <Alert tone="danger">{error}</Alert>}
        {!rows ? (
          <Skeleton lines={3} />
        ) : live.length === 0 ? (
          <EmptyState icon="bell" title="Nothing pinned right now" />
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Announcement</th>
                  <th>Shown to</th>
                  <th>Since</th>
                  <th>
                    <span className="visually-hidden">Action</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {live.map((a) => (
                  <tr key={a.id}>
                    <td>
                      <strong>{a.title}</strong>
                      <span className="cell-sub">{a.body}</span>
                    </td>
                    <td>
                      <Badge tone="success">Live</Badge>{' '}
                      <span className="small">{AUDIENCE[a.audience]}</span>
                    </td>
                    <td className="small">
                      {day(a.createdAt)}
                      {a.createdBy && <span className="cell-sub">by {a.createdBy}</span>}
                    </td>
                    <td>
                      <Button
                        variant="danger"
                        small
                        loading={busy === a.id}
                        onClick={() => void end(a)}
                      >
                        End
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {past.length > 0 && (
          <details>
            <summary className="small">Ended ({past.length})</summary>
            <ul className="small muted">
              {past.map((a) => (
                <li key={a.id}>
                  {a.title} · {AUDIENCE[a.audience]} · {day(a.createdAt)} to{' '}
                  {a.endedAt ? day(a.endedAt) : ''}
                  {a.endedBy ? ` (ended by ${a.endedBy})` : ''}
                </li>
              ))}
            </ul>
          </details>
        )}
      </div>

      <Modal open={open} title="Pin an announcement" onClose={() => setOpen(false)}>
        <form onSubmit={publish} className="stack-form">
          {formError && <Alert tone="danger">{formError}</Alert>}
          <SelectField label="Shown to" value={f.audience} onChange={set('audience')}>
            {Object.entries(AUDIENCE).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </SelectField>
          <SelectField label="Kind" value={f.style} onChange={set('style')}>
            {Object.entries(STYLE).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </SelectField>
          <TextField
            label="Title"
            value={f.title}
            onChange={set('title')}
            maxLength={120}
            required
          />
          <TextAreaField
            label="Message"
            value={f.body}
            onChange={set('body')}
            maxLength={600}
            rows={3}
            required
            hint="Keep it short: one or two sentences."
          />
          <TextField
            label="Button link (optional)"
            value={f.url}
            onChange={set('url')}
            placeholder="/referrals or https://..."
          />
          {f.url.trim() && (
            <TextField
              label="Button text"
              value={f.label}
              onChange={set('label')}
              maxLength={40}
              required
            />
          )}
          {f.title.trim() && f.body.trim() && (
            <div>
              <p className="small muted">Preview</p>
              <PinnedAnnouncements
                label="Preview"
                refreshLabel="Refresh page"
                items={[
                  {
                    id: 'preview',
                    style: f.style,
                    title: f.title,
                    body: f.body,
                    linkUrl: f.url.trim() || null,
                    linkLabel: f.url.trim() ? f.label || 'Open' : null,
                  },
                ]}
              />
            </div>
          )}
          <div className="actions">
            <Button type="button" variant="secondary" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" loading={busy === 'new'}>
              Pin now
            </Button>
          </div>
        </form>
      </Modal>
    </Card>
  );
}
