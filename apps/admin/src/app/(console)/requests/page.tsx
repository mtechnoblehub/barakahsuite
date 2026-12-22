'use client';
import {
  Alert,
  Badge,
  Button,
  EmptyState,
  Icon,
  Modal,
  PageHead,
  SelectField,
  Skeleton,
  TextAreaField,
  TextField,
  useToast,
} from '@barakah/ui';
import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { act, ApiError, get, patch, qs } from '@/lib/api';
import { useDebounced } from '@/lib/use-debounced';

type EnquirySource =
  | 'website'
  | 'phone'
  | 'whatsapp'
  | 'referral'
  | 'salesperson'
  | 'walk_in'
  | 'other';

type ManualSource = Exclude<EnquirySource, 'website'>;

const SOURCE_LABELS: Record<EnquirySource, string> = {
  website: 'Website',
  phone: 'Phone call',
  whatsapp: 'WhatsApp',
  referral: 'Referral',
  salesperson: 'Salesperson',
  walk_in: 'Walk-in / Event',
  other: 'Other',
};

const MANUAL_SOURCES: Array<{ value: ManualSource; label: string }> = [
  { value: 'phone', label: 'Phone call' },
  { value: 'whatsapp', label: 'WhatsApp' },
  { value: 'referral', label: 'Referral' },
  { value: 'salesperson', label: 'Salesperson' },
  { value: 'walk_in', label: 'Walk-in / Event' },
  { value: 'other', label: 'Other' },
];

interface Enquiry {
  id: string;
  kind: string;
  source: EnquirySource;
  name: string;
  email: string | null;
  phone: string | null;
  business: string | null;
  referredBy: string | null;
  message: string | null;
  createdAt: string;
  recordedBy: string | null;
  handledAt: string | null;
  handledBy: string | null;
  demoCompletedAt: string | null;
  demoCompletedBy: string | null;
}

type Status = 'waiting' | 'handled' | 'all';
const PAGE = 25;
const when = (iso: string) =>
  new Date(iso).toLocaleString('en-NG', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'Africa/Lagos',
  });

export default function RequestsPage() {
  const [status, setStatus] = useState<Status>('waiting');
  const [search, setSearch] = useState('');
  const term = useDebounced(search.trim());
  const [offset, setOffset] = useState(0);
  const [data, setData] = useState<{
    enquiries: Enquiry[];
    more: boolean;
    waiting: number;
    staff?: Array<{ id: string; name: string }>;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  // Log offline demo modal state
  const [logOpen, setLogOpen] = useState(false);
  const [source, setSource] = useState<ManualSource>('whatsapp');
  const [name, setName] = useState('');
  const [business, setBusiness] = useState('');
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');
  const [referredBy, setReferredBy] = useState('');
  const [message, setMessage] = useState('');
  const [logCompleted, setLogCompleted] = useState(true);
  const [completedByStaffId, setCompletedByStaffId] = useState('');
  const [saving, setSaving] = useState(false);
  const [formErr, setFormErr] = useState<string | null>(null);

  const load = useCallback(
    () =>
      get<{
        enquiries: Enquiry[];
        more: boolean;
        waiting: number;
        staff?: Array<{ id: string; name: string }>;
      }>(`/admin/enquiries${qs({ status, search: term, limit: PAGE, offset })}`)
        .then((d) => {
          setData(d);
          setError(null);
        })
        .catch((e: ApiError) => setError(e.message)),
    [status, term, offset],
  );
  useEffect(() => {
    void load();
  }, [load]);

  const toast = useToast();

  const resetForm = () => {
    setSource('whatsapp');
    setName('');
    setBusiness('');
    setPhone('');
    setEmail('');
    setReferredBy('');
    setMessage('');
    setLogCompleted(true);
    setCompletedByStaffId('');
    setFormErr(null);
  };

  const openLogModal = () => {
    resetForm();
    setLogOpen(true);
  };

  const submitLog = async (ev: FormEvent) => {
    ev.preventDefault();
    setFormErr(null);
    if (name.trim().length < 2) {
      setFormErr('Enter the contact name.');
      return;
    }
    if (!phone.trim() && !email.trim()) {
      setFormErr('Enter at least a phone number or an e-mail address.');
      return;
    }
    setSaving(true);
    try {
      await act<{ id: string }>('POST', '/admin/enquiries', {
        kind: 'demo',
        source,
        name: name.trim(),
        business: business.trim() || undefined,
        phone: phone.trim() || undefined,
        email: email.trim() || undefined,
        referredBy: referredBy.trim() || undefined,
        message: message.trim() || undefined,
        demoCompleted: logCompleted,
        completedByStaffId: logCompleted && completedByStaffId ? completedByStaffId : undefined,
      });
      setLogOpen(false);
      toast(
        logCompleted
          ? 'Demo logged and marked completed — counted toward your KPIs.'
          : 'Demo logged in waiting queue.',
        'success',
      );
      if (logCompleted && status === 'waiting') {
        setStatus('handled');
        setOffset(0);
      } else if (!logCompleted && status === 'handled') {
        setStatus('waiting');
        setOffset(0);
      } else {
        await load();
      }
    } catch (err) {
      setFormErr((err as ApiError).message);
    } finally {
      setSaving(false);
    }
  };

  const set = async (e: Enquiry, handled: boolean) => {
    setBusy(e.id);
    try {
      await patch(`/admin/enquiries/${e.id}`, { handled });
      await load();
    } catch (err) {
      toast((err as ApiError).message, 'danger');
    } finally {
      setBusy(null);
    }
  };

  const setDemoCompleted = async (e: Enquiry, done: boolean) => {
    setBusy(`demo:${e.id}`);
    try {
      await patch(`/admin/enquiries/${e.id}`, { demoCompleted: done });
      toast(
        done ? 'Demo marked as completed — counted toward your KPIs.' : 'Demo completion cleared.',
        'success',
      );
      await load();
    } catch (err) {
      toast((err as ApiError).message, 'danger');
    } finally {
      setBusy(null);
    }
  };

  return (
    <>
      <PageHead
        title="Demo requests"
        sub="Website requests and demos logged from phone calls, WhatsApp, referrals, or salespeople."
        actions={
          <Button variant="primary" onClick={openLogModal}>
            <Icon name="plus" size="sm" /> Log demo
          </Button>
        }
      />
      <div className="toolbar">
        <TextField
          grow
          label="Search"
          type="search"
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
            setOffset(0);
          }}
          placeholder="Name, phone, e-mail, business, referrer or notes"
          autoComplete="off"
        />
        <div className="segmented" role="group" aria-label="Show requests">
          {(
            [
              ['waiting', data ? `Waiting (${data.waiting})` : 'Waiting'],
              ['handled', 'Dealt with'],
              ['all', 'All'],
            ] as const
          ).map(([v, label]) => (
            <button
              key={v}
              type="button"
              aria-pressed={status === v}
              onClick={() => {
                setStatus(v);
                setOffset(0);
              }}
            >
              {label}
            </button>
          ))}
        </div>
      </div>
      {error && <Alert tone="danger">{error}</Alert>}
      {!data && !error ? (
        <Skeleton lines={5} />
      ) : data && data.enquiries.length === 0 ? (
        <EmptyState
          icon="inbox"
          title={
            term
              ? 'No request matches'
              : status === 'waiting'
                ? 'Nothing is waiting'
                : 'No requests here'
          }
        >
          {term
            ? 'Try another word.'
            : status === 'waiting'
              ? 'Every request has been dealt with. New site requests or manually logged demos appear here.'
              : 'Requests from the site and manually logged demos appear here.'}
        </EmptyState>
      ) : data ? (
        <>
          <ul className="leads">
            {data.enquiries.map((e) => (
              <li key={e.id} className={`lead${e.handledAt ? ' done' : ''}`}>
                <div className="lead-head">
                  <div>
                    <strong>{e.name}</strong>
                    {e.business && <span className="muted"> · {e.business}</span>}
                  </div>
                  <span className="lead-tags">
                    <Badge tone={e.kind === 'demo' ? 'info' : 'neutral'}>
                      {e.kind === 'demo' ? 'Demo' : 'Contact'}
                    </Badge>
                    {e.source && e.source !== 'website' && (
                      <Badge tone="neutral">{SOURCE_LABELS[e.source] ?? e.source}</Badge>
                    )}
                    {e.demoCompletedAt && <Badge tone="success">Demo completed</Badge>}
                    {e.handledAt ? (
                      <Badge tone="success">Dealt with</Badge>
                    ) : (
                      <Badge tone="warning">Waiting</Badge>
                    )}
                  </span>
                </div>
                {e.message && <p className="lead-message">{e.message}</p>}
                <div className="lead-meta">
                  {e.email && (
                    <a className="link" href={`mailto:${e.email}`}>
                      {e.email}
                    </a>
                  )}
                  {e.phone && (
                    <a className="link" href={`tel:${e.phone.replace(/\s+/g, '')}`}>
                      {e.phone}
                    </a>
                  )}
                  {e.referredBy && <span className="muted small">Referred by {e.referredBy}</span>}
                  <span className="muted small">{when(e.createdAt)}</span>
                </div>
                <div className="lead-foot">
                  <div style={{ display: 'grid', gap: 2 }}>
                    {e.recordedBy && <span className="muted small">Logged by {e.recordedBy}</span>}
                    {e.handledAt && (
                      <span className="muted small">
                        Dealt with {when(e.handledAt)}
                        {e.handledBy ? ` by ${e.handledBy}` : ''}
                      </span>
                    )}
                    {e.demoCompletedAt && (
                      <span className="muted small">
                        Demo completed {when(e.demoCompletedAt)}
                        {e.demoCompletedBy ? ` by ${e.demoCompletedBy}` : ''}
                      </span>
                    )}
                  </div>
                  <div className="actions">
                    {e.kind === 'demo' && (
                      <Button
                        small
                        variant={e.demoCompletedAt ? 'ghost' : 'primary'}
                        loading={busy === `demo:${e.id}`}
                        aria-label={`${e.demoCompletedAt ? 'Undo demo completed' : 'Mark demo completed'}: request from ${e.name}`}
                        onClick={() => void setDemoCompleted(e, !e.demoCompletedAt)}
                      >
                        {e.demoCompletedAt ? 'Undo demo' : 'Mark demo completed'}
                      </Button>
                    )}
                    <Button
                      small
                      variant={e.handledAt ? 'ghost' : 'secondary'}
                      loading={busy === e.id}
                      aria-label={`${e.handledAt ? 'Reopen' : 'Mark as dealt with'}: request from ${e.name}`}
                      onClick={() => void set(e, !e.handledAt)}
                    >
                      {e.handledAt ? 'Reopen' : 'Mark as dealt with'}
                    </Button>
                  </div>
                </div>
              </li>
            ))}
          </ul>
          <div className="pager">
            <span>
              Showing {offset + 1} to {offset + data.enquiries.length}
            </span>
            <span className="pager-btns">
              <Button
                small
                variant="secondary"
                disabled={offset === 0}
                onClick={() => setOffset(Math.max(0, offset - PAGE))}
              >
                Previous
              </Button>
              <Button
                small
                variant="secondary"
                disabled={!data.more}
                onClick={() => setOffset(offset + PAGE)}
              >
                Next
              </Button>
            </span>
          </div>
        </>
      ) : null}

      <Modal open={logOpen} onClose={() => setLogOpen(false)} title="Log an offline demo">
        <form className="stack" onSubmit={submitLog} noValidate>
          {formErr && <Alert tone="danger">{formErr}</Alert>}
          <SelectField
            label="How did this demo come in?"
            value={source}
            onChange={(e) => setSource(e.target.value as ManualSource)}
          >
            {MANUAL_SOURCES.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </SelectField>
          <TextField
            label="Contact name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. Amina Bello"
            required
          />
          <TextField
            label="Business name"
            value={business}
            onChange={(e) => setBusiness(e.target.value)}
            placeholder="e.g. Arewa Textiles Ltd"
          />
          <div className="form-row">
            <TextField
              label="Phone / WhatsApp"
              type="tel"
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
              placeholder="+234 803 000 0000"
            />
            <TextField
              label="E-mail (optional)"
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="name@business.com"
            />
          </div>
          <TextField
            label="Salesperson / Referred by (optional)"
            value={referredBy}
            onChange={(e) => setReferredBy(e.target.value)}
            placeholder="Name of salesperson or referrer"
          />
          <TextAreaField
            label="Notes / Demo summary (optional)"
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            placeholder="What was covered, follow-up actions, or plan interest"
            rows={3}
          />
          <label
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              fontSize: '0.9rem',
              cursor: 'pointer',
            }}
          >
            <input
              type="checkbox"
              checked={logCompleted}
              onChange={(e) => setLogCompleted(e.target.checked)}
            />
            <span>Demo already completed (mark dealt with &amp; count toward KPIs)</span>
          </label>
          {logCompleted && data?.staff && data.staff.length > 0 && (
            <SelectField
              label="Completed by (staff member)"
              value={completedByStaffId}
              onChange={(e) => setCompletedByStaffId(e.target.value)}
            >
              <option value="">Me (current signed-in staff)</option>
              {data.staff.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </SelectField>
          )}
          <div className="actions" style={{ justifyContent: 'flex-end' }}>
            <Button type="button" variant="secondary" onClick={() => setLogOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" loading={saving}>
              {logCompleted ? 'Log completed demo' : 'Log demo'}
            </Button>
          </div>
        </form>
      </Modal>
    </>
  );
}
