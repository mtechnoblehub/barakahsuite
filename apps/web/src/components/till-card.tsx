'use client';
import {
  Alert,
  Button,
  Card,
  formatNaira,
  Modal,
  parseNairaToKobo,
  SelectField,
  TextField,
  useToast,
} from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useState } from 'react';
import { api, ApiError } from '@/lib/api';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';
import { useSubmit } from '@/lib/use-submit';

export interface TillSession {
  id: string;
  number: string;
  cashier: { id: string; name: string };
  branch: string | null;
  openedAt: string;
  openingFloat: string;
  closedAt: string | null;
  expected: string | null;
  counted: string | null;
  difference: string | null;
  note: string | null;
  status: 'open' | 'counted' | 'closed';
  decidedBy: string | null;
  decisionNote: string | null;
  /** extra cash nobody has explained yet, in kobo */
  surplusHeld: string;
}
export const tillTime = (iso: string) =>
  new Date(iso).toLocaleString('en-NG', {
    day: 'numeric',
    month: 'short',
    hour: 'numeric',
    minute: '2-digit',
    timeZone: 'Africa/Lagos',
  });

/** The cashier's own till: open it with a float, then count the cash at the end. */
export function TillCard() {
  const { can } = useSession();
  const toast = useToast();
  const qc = useQueryClient();
  const s = useSubmit();
  const allowed = can('accounting:quick_sale:create');
  const q = useApi<{
    session: TillSession | null;
    floatFrom: Array<{ id: string; code: string; name: string }>;
  }>('/accounting/till', undefined, { enabled: allowed });
  const [panel, setPanel] = useState<'open' | 'count' | null>(null);
  const [amount, setAmount] = useState('');
  const [from, setFrom] = useState('');
  const [note, setNote] = useState('');
  // the count did not agree, so a note is needed; the cashier is not told by how much
  const [differs, setDiffers] = useState(false);
  if (!allowed || !q.data) return null;
  const till = q.data.session;
  const kobo = parseNairaToKobo(amount);
  const start = (p: 'open' | 'count') => {
    setAmount('');
    setFrom('');
    setNote('');
    setDiffers(false);
    setPanel(p);
  };
  const open = (e: FormEvent) => {
    e.preventDefault();
    if (kobo === null) return;
    void s.run(async () => {
      const t = await api<TillSession>('/accounting/till', {
        method: 'POST',
        body: { openingFloat: kobo.toString(), ...(from ? { floatAccountId: from } : {}) },
      });
      await qc.invalidateQueries();
      setPanel(null);
      toast(`Till ${t.number} is open`, 'success');
    });
  };
  const count = (e: FormEvent) => {
    e.preventDefault();
    if (kobo === null || !till) return;
    void s.run(async () => {
      let t: TillSession;
      try {
        t = await api<TillSession>(`/accounting/till/${till.id}/close`, {
          method: 'POST',
          body: { counted: kobo.toString(), ...(note.trim() ? { note: note.trim() } : {}) },
        });
      } catch (err) {
        if (err instanceof ApiError && err.code === 'NOTE_REQUIRED') {
          setDiffers(true);
          return;
        }
        throw err;
      }
      await qc.invalidateQueries();
      setPanel(null);
      toast(
        t.status === 'closed'
          ? `Till ${t.number} agrees and is closed`
          : `Till ${t.number} is closed. The difference is waiting for someone to agree it`,
        t.status === 'closed' ? 'success' : undefined,
      );
    });
  };
  return (
    <Card title="Your till">
      {till ? (
        <>
          <p>
            <strong>{till.number}</strong> opened {tillTime(till.openedAt)} with{' '}
            {formatNaira(till.openingFloat)}.
          </p>
          {till.decisionNote && (
            <Alert tone="warning">Please count again. {till.decisionNote}</Alert>
          )}
          <Button variant="secondary" onClick={() => start('count')}>
            Count and close
          </Button>
        </>
      ) : (
        <>
          <p className="muted small">
            Open your till before you start, so the cash can be checked when you finish. You can
            still sell without one.
          </p>
          <Button variant="secondary" onClick={() => start('open')}>
            Open till
          </Button>
        </>
      )}
      <Modal open={panel === 'open'} onClose={() => setPanel(null)} title="Open your till">
        <form className="stack" onSubmit={open} noValidate>
          <TextField
            label="Cash in the till now (₦)"
            inputMode="decimal"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            hint="Enter 0 if it starts empty."
            required
          />
          <SelectField
            label="Where this cash came from"
            value={from}
            onChange={(e) => setFrom(e.target.value)}
            hint="Choose an account only if the cash was just taken out of it."
          >
            <option value="">It was already in cash on hand</option>
            {q.data.floatFrom.map((a) => (
              <option key={a.id} value={a.id}>
                {a.code} {a.name}
              </option>
            ))}
          </SelectField>
          <div className="actions" style={{ justifyContent: 'flex-end' }}>
            <Button type="button" variant="ghost" onClick={() => setPanel(null)}>
              Cancel
            </Button>
            <Button type="submit" loading={s.pending} disabled={kobo === null}>
              Open till
            </Button>
          </div>
        </form>
      </Modal>
      <Modal open={panel === 'count'} onClose={() => setPanel(null)} title="Count your till">
        <form className="stack" onSubmit={count} noValidate>
          <p className="small muted">
            Count all the cash in the till, including what you started with.
          </p>
          <TextField
            label="Cash counted (₦)"
            inputMode="decimal"
            value={amount}
            onChange={(e) => {
              setAmount(e.target.value);
              setDiffers(false);
            }}
            required
          />
          {differs && (
            <>
              <Alert tone="warning">
                This is not what the books expect. Count again, or say what may have happened.
              </Alert>
              <TextField
                label="What may have happened"
                value={note}
                onChange={(e) => setNote(e.target.value)}
                maxLength={500}
                required
              />
            </>
          )}
          <div className="actions" style={{ justifyContent: 'flex-end' }}>
            <Button type="button" variant="ghost" onClick={() => setPanel(null)}>
              Cancel
            </Button>
            <Button
              type="submit"
              loading={s.pending}
              disabled={kobo === null || (differs && note.trim().length < 3)}
            >
              Close till
            </Button>
          </div>
        </form>
      </Modal>
    </Card>
  );
}
