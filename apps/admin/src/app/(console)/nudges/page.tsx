'use client';
import {
  Alert,
  Badge,
  Button,
  Card,
  Modal,
  PageHead,
  SelectField,
  Skeleton,
  TextAreaField,
  TextField,
  useToast,
} from '@barakah/ui';
import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { act, ApiError, get, patch } from '@/lib/api';

interface Rule {
  key: string;
  name: string;
  trigger: string;
  enabled: boolean;
  title: string;
  body: string;
  link: string;
  quietDays: number;
  repeatDays: number;
  sendHour: number;
  lastRunOn: string | null;
  dueNow: { businesses: number; people: number };
  lastWeek: { people: number; businesses: number; pushed: number };
}
interface Overview {
  settings: { paused: boolean; dailyLimit: number };
  pushEnabled: boolean;
  devices: { people: number; devices: number };
  links: Array<{ path: string; label: string }>;
  rules: Rule[];
}

const hourLabel = (h: number) =>
  `${String(h % 12 === 0 ? 12 : h % 12)}:00 ${h < 12 ? 'a.m.' : 'p.m.'}`;
// the rules about activity count quiet days; the investment one is due whenever there is something new
const usesQuietDays = (key: string) => key === 'no_sales' || key === 'no_payments';

/**
 * The activity nudges: what each says, what makes a business due for it, how often it may repeat and at what hour it
 * goes out. Every plan gets them, free included; each person can turn them off in the app.
 */
export default function NudgesPage() {
  const toast = useToast();
  const [d, setD] = useState<Overview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<Rule | null>(null);
  const [sending, setSending] = useState<string | null>(null);
  const load = useCallback(
    () =>
      get<Overview>('/admin/nudges')
        .then(setD)
        .catch((e: ApiError) => setError(e.message)),
    [],
  );
  useEffect(() => {
    void load();
  }, [load]);

  const save = async (body: object, done: string) => {
    try {
      await patch('/admin/nudges/settings', body);
      toast(done, 'success');
      await load();
    } catch (e) {
      toast((e as Error).message, 'danger');
    }
  };
  const toggle = async (r: Rule) => {
    try {
      await patch(`/admin/nudges/${r.key}`, { enabled: !r.enabled });
      await load();
    } catch (e) {
      toast((e as Error).message, 'danger');
    }
  };
  const sendNow = async (r: Rule) => {
    if (!window.confirm(`Send "${r.name}" now to the ${r.dueNow.people} people due for it?`))
      return;
    setSending(r.key);
    try {
      const out = await act<{ sent: number }>('POST', `/admin/nudges/${r.key}/send-now`);
      toast(`Sent to ${out.sent} ${out.sent === 1 ? 'person' : 'people'}`, 'success');
      await load();
    } catch (e) {
      toast((e as Error).message, 'danger');
    } finally {
      setSending(null);
    }
  };

  if (error) return <Alert tone="danger">{error}</Alert>;
  if (!d) return <Skeleton lines={8} />;
  return (
    <>
      <PageHead
        title="Nudges"
        sub="Short reminders that bring businesses back to Barakah Suite every day: a push on their phone or computer and a message in the app's bell. Every plan gets them, free included."
        actions={
          <Button
            variant={d.settings.paused ? 'primary' : 'secondary'}
            onClick={() =>
              void save(
                { paused: !d.settings.paused },
                d.settings.paused ? 'Nudges started again' : 'Every nudge is paused',
              )
            }
          >
            {d.settings.paused ? 'Start the nudges again' : 'Pause every nudge'}
          </Button>
        }
      />
      {d.settings.paused && (
        <Alert tone="warning">
          Every nudge is paused. Nothing is sent until you start them again.
        </Alert>
      )}
      {!d.pushEnabled && (
        <Alert tone="info">
          Push to phones and computers is not set up on the server yet (VAPID keys), so nudges reach
          the app&apos;s bell only.
        </Alert>
      )}

      <Card>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 24, alignItems: 'flex-end' }}>
          <SelectField
            label="At most, per person per day"
            value={String(d.settings.dailyLimit)}
            onChange={(e) => void save({ dailyLimit: Number(e.target.value) }, 'Daily limit saved')}
            hint="All nudges together, so nobody gets too many."
          >
            {[1, 2, 3, 4, 5].map((n) => (
              <option key={n} value={n}>
                {n} nudge{n === 1 ? '' : 's'}
              </option>
            ))}
          </SelectField>
          <div>
            <div className="small muted">Devices that get push</div>
            <div style={{ fontSize: '1.35rem', fontWeight: 700 }}>
              {d.devices.devices}{' '}
              <span className="small muted">from {d.devices.people} people</span>
            </div>
          </div>
        </div>
        <p className="small muted" style={{ marginBlockEnd: 0 }}>
          Nudges go to each business&apos;s owners and admins. Times are Lagos time.
        </p>
      </Card>

      {d.rules.map((r) => (
        <Card key={r.key}>
          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              gap: 12,
              justifyContent: 'space-between',
              alignItems: 'flex-start',
            }}
          >
            <div style={{ flex: '1 1 320px' }}>
              <h2 style={{ margin: 0 }}>
                {r.name}{' '}
                <Badge tone={r.enabled ? 'success' : 'neutral'}>{r.enabled ? 'On' : 'Off'}</Badge>
              </h2>
              <p className="muted small">{r.trigger}</p>
              <blockquote
                style={{
                  margin: '8px 0',
                  paddingInlineStart: 12,
                  borderInlineStart: '3px solid var(--border)',
                }}
              >
                <strong>{r.title}</strong>
                <br />
                {r.body}
                <br />
                <span className="small muted">
                  Opens {d.links.find((l) => l.path === r.link)?.label ?? r.link}
                </span>
              </blockquote>
              <p className="small" style={{ margin: 0 }}>
                {usesQuietDays(r.key)
                  ? `After ${r.quietDays} quiet day${r.quietDays === 1 ? '' : 's'} · `
                  : ''}
                at most once every {r.repeatDays} day{r.repeatDays === 1 ? '' : 's'} a business · at{' '}
                {hourLabel(r.sendHour)}
                {r.lastRunOn ? ` · last went out ${r.lastRunOn}` : ''}
              </p>
              <p className="small muted" style={{ margin: '4px 0 0' }}>
                Due now: {r.dueNow.businesses} business{r.dueNow.businesses === 1 ? '' : 'es'} (
                {r.dueNow.people} {r.dueNow.people === 1 ? 'person' : 'people'}) · last 7 days: sent
                to {r.lastWeek.people}, {r.lastWeek.pushed} by push
              </p>
            </div>
            <div className="actions">
              <Button variant="secondary" onClick={() => setEditing(r)}>
                Edit
              </Button>
              <Button variant="secondary" onClick={() => void toggle(r)}>
                {r.enabled ? 'Turn off' : 'Turn on'}
              </Button>
              <Button
                variant="secondary"
                loading={sending === r.key}
                disabled={!r.dueNow.people || d.settings.paused}
                onClick={() => void sendNow(r)}
              >
                Send now
              </Button>
            </div>
          </div>
        </Card>
      ))}

      <Modal
        open={!!editing}
        onClose={() => setEditing(null)}
        title={editing ? `Edit: ${editing.name}` : ''}
      >
        {editing && (
          <RuleForm
            rule={editing}
            links={d.links}
            onDone={(changed) => {
              setEditing(null);
              if (changed) void load();
            }}
          />
        )}
      </Modal>
    </>
  );
}

function RuleForm({
  rule,
  links,
  onDone,
}: {
  rule: Rule;
  links: Overview['links'];
  onDone: (changed: boolean) => void;
}) {
  const toast = useToast();
  const [f, setF] = useState({
    title: rule.title,
    body: rule.body,
    link: rule.link,
    quietDays: String(rule.quietDays),
    repeatDays: String(rule.repeatDays),
    sendHour: String(rule.sendHour),
  });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) =>
    setF((x) => ({ ...x, [k]: e.target.value }));
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      await patch(`/admin/nudges/${rule.key}`, {
        title: f.title.trim(),
        body: f.body.trim(),
        link: f.link,
        quietDays: Number(f.quietDays),
        repeatDays: Number(f.repeatDays),
        sendHour: Number(f.sendHour),
      });
      toast('Nudge saved', 'success');
      onDone(true);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const words = rule.key === 'new_investment' ? '{business}, {opportunity}' : '{business}, {days}';
  return (
    <form onSubmit={submit} style={{ display: 'grid', gap: 12 }}>
      <TextField label="Title" required maxLength={80} value={f.title} onChange={set('title')} />
      <TextAreaField
        label="Message"
        required
        rows={3}
        maxLength={240}
        value={f.body}
        onChange={set('body')}
        hint={`Up to 240 characters. ${words} are filled in for each business.`}
      />
      <SelectField label="Opens" value={f.link} onChange={set('link')}>
        {links.map((l) => (
          <option key={l.path} value={l.path}>
            {l.label}
          </option>
        ))}
      </SelectField>
      {usesQuietDays(rule.key) && (
        <TextField
          label="Due after this many quiet days"
          type="number"
          min={1}
          max={60}
          value={f.quietDays}
          onChange={set('quietDays')}
        />
      )}
      <TextField
        label="At most once every (days), per business"
        type="number"
        min={1}
        max={90}
        value={f.repeatDays}
        onChange={set('repeatDays')}
      />
      <SelectField label="Sent at (Lagos time)" value={f.sendHour} onChange={set('sendHour')}>
        {Array.from({ length: 24 }, (_, h) => (
          <option key={h} value={h}>
            {hourLabel(h)}
          </option>
        ))}
      </SelectField>
      {err && <Alert tone="danger">{err}</Alert>}
      <div className="actions" style={{ justifyContent: 'flex-end' }}>
        <Button type="button" variant="secondary" onClick={() => onDone(false)}>
          Cancel
        </Button>
        <Button type="submit" loading={busy}>
          Save
        </Button>
      </div>
    </form>
  );
}
