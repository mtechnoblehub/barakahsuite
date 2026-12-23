'use client';
import {
  Alert,
  Button,
  Card,
  EmptyState,
  formatNaira,
  Modal,
  PlaceFields,
  SelectField,
  Skeleton,
  TextAreaField,
  TextField,
  useToast,
} from '@barakah/ui';
import Link from 'next/link';
import { type FormEvent, useEffect, useState } from 'react';
import { act, ApiError, get, qs } from '@/lib/api';
import { usePlaces } from '@/lib/places';

export interface Community {
  id: string;
  state: string;
  lga: string;
  name: string;
  description: string | null;
  lead: { id: string; name: string } | null;
  partners: number;
  referredBusinesses: number;
  payingBusinesses: number;
  commissionEarnedKobo: number;
  rank: number;
}

/**
 * The partner communities, one per LGA, ranked by the paying businesses their partners brought in: the community
 * leaderboard. Staff filter by State, open a community, and message the partners of a State or an LGA.
 */
export function CommunitiesTab() {
  const places = usePlaces();
  const [state, setState] = useState('');
  const [data, setData] = useState<{
    communities: Community[];
    partnersWithoutCommunity: number;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [messaging, setMessaging] = useState(false);

  useEffect(() => {
    let live = true;
    setData(null);
    get<{ communities: Community[]; partnersWithoutCommunity: number }>(
      `/admin/partner-hub/communities${qs({ state: state || undefined })}`,
    )
      .then((d) => live && setData(d))
      .catch((e: ApiError) => live && setError(e.message));
    return () => {
      live = false;
    };
  }, [state]);

  return (
    <Card>
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          gap: 12,
          alignItems: 'flex-end',
          justifyContent: 'space-between',
          marginBottom: 14,
        }}
      >
        <SelectField label="State" value={state} onChange={(e) => setState(e.target.value)}>
          <option value="">Every State</option>
          {places.map((s) => (
            <option key={s.name} value={s.name}>
              {s.name}
            </option>
          ))}
        </SelectField>
        <Button onClick={() => setMessaging(true)}>Message partners</Button>
      </div>
      {error ? (
        <Alert tone="danger">{error}</Alert>
      ) : !data ? (
        <Skeleton lines={5} />
      ) : (
        <>
          {data.partnersWithoutCommunity > 0 && (
            <p className="muted small">
              {data.partnersWithoutCommunity} partner
              {data.partnersWithoutCommunity === 1 ? ' has' : 's have'} not given their LGA yet, so
              they are in no community. The Partner Hub asks them the next time they sign in.
            </p>
          )}
          {data.communities.length === 0 ? (
            <EmptyState icon="users" title="No communities yet">
              A community starts when the first partner in an LGA joins or gives their location.
            </EmptyState>
          ) : (
            <div className="table-wrap stack">
              <table className="table">
                <thead>
                  <tr>
                    <th className="num">Rank</th>
                    <th>Community</th>
                    <th>Lead</th>
                    <th className="num">Partners</th>
                    <th className="num">Paying businesses</th>
                    <th className="num">Businesses referred</th>
                    <th className="num">Commission earned</th>
                  </tr>
                </thead>
                <tbody>
                  {data.communities.map((c) => (
                    <tr key={c.id}>
                      <td className="num">{c.rank}</td>
                      <td>
                        <Link className="link" href={`/partners/communities/${c.id}`}>
                          <strong>{c.name}</strong>
                        </Link>
                        {c.name !== `${c.lga}, ${c.state}` && (
                          <>
                            <br />
                            <span className="muted small">
                              {c.lga}, {c.state}
                            </span>
                          </>
                        )}
                      </td>
                      <td>{c.lead?.name ?? <span className="muted">None yet</span>}</td>
                      <td className="num">{c.partners}</td>
                      <td className="num">{c.payingBusinesses}</td>
                      <td className="num">{c.referredBusinesses}</td>
                      <td className="num">{formatNaira(String(c.commissionEarnedKobo))}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
      <Modal open={messaging} onClose={() => setMessaging(false)} title="Message partners">
        {messaging && <MessageForm onDone={() => setMessaging(false)} initialState={state} />}
      </Modal>
    </Card>
  );
}

/** A message to every partner of a State, or of one LGA. It shows with their alerts in the Partner Hub. */
export function MessageForm({
  onDone,
  initialState = '',
  initialLga = '',
  fixed,
}: {
  onDone: () => void;
  initialState?: string;
  initialLga?: string;
  /** the place cannot be changed: messaging one community from its own page */
  fixed?: boolean;
}) {
  const toast = useToast();
  const places = usePlaces();
  const [place, setPlace] = useState({ state: initialState, lga: initialLga });
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const send = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      const r = await act<{ reached: number }>('POST', '/admin/partner-hub/communities/messages', {
        state: place.state,
        ...(place.lga ? { lga: place.lga } : {}),
        title: title.trim(),
        body: body.trim(),
      });
      toast(`Sent to ${r.reached} partner${r.reached === 1 ? '' : 's'}`, 'success');
      onDone();
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : (e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={send} style={{ display: 'grid', gap: 12 }}>
      <PlaceFields
        states={places}
        state={place.state}
        lga={place.lga}
        onChange={setPlace}
        disabled={fixed}
        labels={{ chooseLga: 'Every LGA in the State' }}
      />
      <TextField label="Title" required value={title} onChange={(e) => setTitle(e.target.value)} />
      <TextAreaField
        label="Message"
        required
        rows={5}
        value={body}
        onChange={(e) => setBody(e.target.value)}
        hint="Partners see it with their alerts in the Partner Hub."
      />
      {err && <Alert tone="danger">{err}</Alert>}
      <div className="actions" style={{ justifyContent: 'flex-end' }}>
        <Button type="button" variant="secondary" onClick={onDone}>
          Cancel
        </Button>
        <Button
          type="submit"
          loading={busy}
          disabled={!place.state || title.trim().length < 3 || body.trim().length < 4}
        >
          Send
        </Button>
      </div>
    </form>
  );
}
