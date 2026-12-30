'use client';
import {
  Alert,
  Badge,
  Button,
  Card,
  EmptyState,
  formatNaira,
  Modal,
  PageHead,
  SelectField,
  Skeleton,
  TextAreaField,
  TextField,
  useToast,
  plainLabel,
} from '@barakah/ui';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { type Community, MessageForm } from '@/components/partners/communities-tab';
import { ApiError, get, patch } from '@/lib/api';
import { day } from '@/lib/companies';

interface Detail {
  community: Community & { rank: number | null };
  members: Array<{
    id: string;
    name: string;
    email: string;
    phone: string | null;
    organizationName: string | null;
    tier: string;
    stage: string;
    referralCode: string;
    referredBusinesses: number;
  }>;
  messages: Array<{
    id: string;
    title: string;
    body: string;
    audience: 'community' | 'state';
    sentAt: string;
    sentBy: string | null;
  }>;
}

/** One partner community: its partners, how it ranks, its lead, and what staff sent it. */
export default function CommunityPage() {
  const { id } = useParams<{ id: string }>();
  const [d, setD] = useState<Detail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [messaging, setMessaging] = useState(false);
  const load = useCallback(
    () =>
      get<Detail>(`/admin/partner-hub/communities/${id}`)
        .then(setD)
        .catch((e: ApiError) => setError(e.message)),
    [id],
  );
  useEffect(() => {
    void load();
  }, [load]);

  if (error) return <Alert tone="danger">{error}</Alert>;
  if (!d) return <Skeleton lines={8} />;
  const c = d.community;
  return (
    <>
      <PageHead
        title={c.name}
        sub={[
          c.name !== `${c.lga}, ${c.state}` && `${c.lga}, ${c.state}`,
          c.rank && `Ranked ${c.rank} of the communities`,
        ]
          .filter(Boolean)
          .join(' · ')}
        actions={
          <div className="actions">
            <Link className="btn btn-secondary" href="/partners?tab=communities">
              All communities
            </Link>
            <Button variant="secondary" onClick={() => setEditing(true)}>
              Edit
            </Button>
            <Button onClick={() => setMessaging(true)}>Message this community</Button>
          </div>
        }
      />
      {c.description && <p className="muted">{c.description}</p>}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
          gap: 12,
          marginBlockEnd: 16,
        }}
      >
        {(
          [
            ['Partners', String(c.partners)],
            ['Paying businesses', String(c.payingBusinesses)],
            ['Businesses referred', String(c.referredBusinesses)],
            ['Commission earned', formatNaira(String(c.commissionEarnedKobo))],
          ] as const
        ).map(([label, value]) => (
          <Card key={label}>
            <div className="small muted">{label}</div>
            <div style={{ fontSize: '1.35rem', fontWeight: 700, marginTop: 4 }}>{value}</div>
          </Card>
        ))}
      </div>

      <Card title="Partners in this community">
        {d.members.length === 0 ? (
          <EmptyState icon="users" title="No partners here now" />
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Partner</th>
                  <th>Contact</th>
                  <th>Tier</th>
                  <th>Stage</th>
                  <th className="num">Businesses referred</th>
                </tr>
              </thead>
              <tbody>
                {d.members.map((m) => (
                  <tr key={m.id}>
                    <td>
                      <strong>{m.name}</strong>{' '}
                      {c.lead?.id === m.id && <Badge tone="success">Lead</Badge>}
                      {m.organizationName && (
                        <>
                          <br />
                          <span className="muted small">{m.organizationName}</span>
                        </>
                      )}
                    </td>
                    <td>
                      {m.email}
                      {m.phone && (
                        <>
                          <br />
                          <span className="muted small">{m.phone}</span>
                        </>
                      )}
                    </td>
                    <td style={{ textTransform: 'capitalize' }}>{m.tier}</td>
                    <td>{plainLabel(m.stage)}</td>
                    <td className="num">{m.referredBusinesses}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Card title="Messages sent">
        {d.messages.length === 0 ? (
          <p className="muted">Nothing sent to this community or its State yet.</p>
        ) : (
          <ul style={{ display: 'grid', gap: 12, listStyle: 'none', padding: 0, margin: 0 }}>
            {d.messages.map((m) => (
              <li key={m.id}>
                <strong>{m.title}</strong>{' '}
                <Badge tone={m.audience === 'community' ? 'info' : 'neutral'}>
                  {m.audience === 'community' ? 'This community' : `All of ${c.state}`}
                </Badge>
                <br />
                <span className="muted small">
                  {day(m.sentAt)}
                  {m.sentBy ? ` · ${m.sentBy}` : ''}
                </span>
                <p style={{ margin: '4px 0 0', whiteSpace: 'pre-wrap' }}>{m.body}</p>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Modal open={editing} onClose={() => setEditing(false)} title="Edit community">
        {editing && (
          <EditForm
            detail={d}
            onDone={(changed) => {
              setEditing(false);
              if (changed) void load();
            }}
          />
        )}
      </Modal>
      <Modal open={messaging} onClose={() => setMessaging(false)} title="Message this community">
        {messaging && (
          <MessageForm
            initialState={c.state}
            initialLga={c.lga}
            fixed
            onDone={() => {
              setMessaging(false);
              void load();
            }}
          />
        )}
      </Modal>
    </>
  );
}

function EditForm({ detail, onDone }: { detail: Detail; onDone: (changed: boolean) => void }) {
  const toast = useToast();
  const c = detail.community;
  const [name, setName] = useState(c.name);
  const [description, setDescription] = useState(c.description ?? '');
  const [lead, setLead] = useState(c.lead?.id ?? '');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const save = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      await patch(`/admin/partner-hub/communities/${c.id}`, {
        name: name.trim(),
        description: description.trim() || null,
        leadPartnerId: lead || null,
      });
      toast('Community saved', 'success');
      onDone(true);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form onSubmit={save} style={{ display: 'grid', gap: 12 }}>
      <TextField label="Name" required value={name} onChange={(e) => setName(e.target.value)} />
      <TextAreaField
        label="Description (optional)"
        rows={3}
        value={description}
        onChange={(e) => setDescription(e.target.value)}
      />
      <SelectField
        label="Community lead (optional)"
        value={lead}
        onChange={(e) => setLead(e.target.value)}
        hint="One of the community's partners, who partners can see as its lead."
      >
        <option value="">No lead</option>
        {detail.members.map((m) => (
          <option key={m.id} value={m.id}>
            {m.name}
          </option>
        ))}
      </SelectField>
      {err && <Alert tone="danger">{err}</Alert>}
      <div className="actions" style={{ justifyContent: 'flex-end' }}>
        <Button type="button" variant="secondary" onClick={() => onDone(false)}>
          Cancel
        </Button>
        <Button type="submit" loading={busy} disabled={name.trim().length < 2}>
          Save
        </Button>
      </div>
    </form>
  );
}
