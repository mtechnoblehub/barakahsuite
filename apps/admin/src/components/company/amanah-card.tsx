'use client';
import {
  Alert,
  Badge,
  Button,
  Card,
  Modal,
  Skeleton,
  TextAreaField,
  TextField,
  useToast,
} from '@barakah/ui';
import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { act, ApiError, get } from '@/lib/api';
import { day } from '@/lib/companies';

interface Standing {
  calculatedScore: number;
  effectiveScore: number;
  readinessBand: string;
  eligibleToApply: boolean;
  lockReasons: string[];
  override: {
    score: number;
    until: string;
    reason: string;
    setBy: string | null;
    setAt: string;
    inForce: boolean;
  } | null;
}

const isoIn = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
const band = (b: string) => b.replace(/_/g, ' ');

/**
 * A business's Barakah Amanah Index, and a score a super admin set for it. A set score stands in for the calculated
 * one until its end date and unlocks applying for funding; overdue repayments, a default, a fraud or compliance flag
 * and missing mandatory KYC still lock it.
 */
export function AmanahCard({ companyId, superAdmin }: { companyId: string; superAdmin: boolean }) {
  const toast = useToast();
  const [d, setD] = useState<Standing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<'set' | 'remove' | null>(null);
  const load = useCallback(
    () =>
      get<Standing>(`/admin/funding/amanah/${companyId}`)
        .then((x) => {
          setD(x);
          setError(null);
        })
        .catch((e: ApiError) => setError(e.message)),
    [companyId],
  );
  useEffect(() => {
    void load();
  }, [load]);

  return (
    <Card title="Amanah Index">
      {error ? (
        <Alert tone="danger">{error}</Alert>
      ) : !d ? (
        <Skeleton lines={3} />
      ) : (
        <>
          <dl className="kv">
            <dt>Score now</dt>
            <dd>
              <strong>{d.effectiveScore.toFixed(1)} / 100</strong>{' '}
              <span className="muted small" style={{ textTransform: 'capitalize' }}>
                {band(d.readinessBand)}
              </span>
            </dd>
            {d.override?.inForce && (
              <>
                <dt>Calculated from its records</dt>
                <dd>{d.calculatedScore.toFixed(1)} / 100</dd>
              </>
            )}
            <dt>Funding</dt>
            <dd>
              <Badge tone={d.eligibleToApply ? 'success' : 'warning'}>
                {d.eligibleToApply ? 'Can apply' : 'Application locked'}
              </Badge>
            </dd>
          </dl>
          {!d.eligibleToApply && d.lockReasons.length > 0 && (
            <ul className="small muted" style={{ margin: '4px 0 0', paddingInlineStart: 18 }}>
              {d.lockReasons.map((r) => (
                <li key={r}>{r}</li>
              ))}
            </ul>
          )}
          {d.override && (
            <Alert tone={d.override.inForce ? 'info' : 'warning'}>
              {d.override.inForce ? 'Score set to' : 'A set score of'}{' '}
              <strong>{d.override.score}</strong> {d.override.inForce ? 'until' : 'ended on'}{' '}
              {day(d.override.until)}
              {d.override.setBy ? ` by ${d.override.setBy}` : ''}. Reason: {d.override.reason}
            </Alert>
          )}
          {superAdmin && (
            <div className="actions" style={{ marginBlockStart: 12 }}>
              <Button variant="secondary" onClick={() => setMode('set')}>
                {d.override ? 'Change the set score' : 'Set the score'}
              </Button>
              {d.override && (
                <Button variant="secondary" onClick={() => setMode('remove')}>
                  Remove the set score
                </Button>
              )}
            </div>
          )}
        </>
      )}
      <Modal
        open={mode !== null}
        onClose={() => setMode(null)}
        title={mode === 'remove' ? 'Remove the set score' : 'Set the Amanah score'}
      >
        {mode && d && (
          <OverrideForm
            companyId={companyId}
            mode={mode}
            current={d}
            onDone={(next, message) => {
              setMode(null);
              if (next) {
                setD(next);
                toast(message, 'success');
              }
            }}
          />
        )}
      </Modal>
    </Card>
  );
}

function OverrideForm({
  companyId,
  mode,
  current,
  onDone,
}: {
  companyId: string;
  mode: 'set' | 'remove';
  current: Standing;
  onDone: (next: Standing | null, message: string) => void;
}) {
  const [score, setScore] = useState(String(current.override?.score ?? 75));
  const [until, setUntil] = useState(current.override?.until ?? isoIn(30));
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const n = Number(score);
  const valid =
    mode === 'remove'
      ? reason.trim().length >= 5
      : score.trim() !== '' && n >= 0 && n <= 100 && !!until && reason.trim().length >= 5;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      const next =
        mode === 'remove'
          ? await act<Standing>('POST', `/admin/funding/amanah/${companyId}/override/remove`, {
              reason: reason.trim(),
            })
          : await act<Standing>('PUT', `/admin/funding/amanah/${companyId}/override`, {
              score: n,
              until,
              reason: reason.trim(),
            });
      onDone(next, mode === 'remove' ? 'Back on its calculated score' : 'Amanah score set');
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} style={{ display: 'grid', gap: 12 }}>
      {mode === 'set' ? (
        <>
          <p className="muted small" style={{ margin: 0 }}>
            The business sees this score at once, and can apply for funding: the score, 30-day
            streak and 90-day history rules count as met. Overdue repayments, a default, a fraud or
            compliance flag, or missing mandatory KYC still lock applying. On the end date it goes
            back to its calculated score ({current.calculatedScore.toFixed(1)}).
          </p>
          <TextField
            label="Score (0 to 100)"
            type="number"
            min={0}
            max={100}
            step="0.1"
            required
            value={score}
            onChange={(e) => setScore(e.target.value)}
          />
          <TextField
            label="Until (last day it applies)"
            type="date"
            required
            min={isoIn(0)}
            max={isoIn(365)}
            value={until}
            onChange={(e) => setUntil(e.target.value)}
          />
        </>
      ) : (
        <p className="muted small" style={{ margin: 0 }}>
          The business goes back to its calculated score ({current.calculatedScore.toFixed(1)}) at
          once, and the usual rules for applying apply again.
        </p>
      )}
      <TextAreaField
        label="Reason"
        required
        rows={3}
        maxLength={500}
        value={reason}
        onChange={(e) => setReason(e.target.value)}
        hint="Recorded in the staff audit log."
      />
      {err && <Alert tone="danger">{err}</Alert>}
      <div className="actions" style={{ justifyContent: 'flex-end' }}>
        <Button type="button" variant="secondary" onClick={() => onDone(null, '')}>
          Cancel
        </Button>
        <Button type="submit" loading={busy} disabled={!valid}>
          {mode === 'remove' ? 'Remove' : 'Set the score'}
        </Button>
      </div>
    </form>
  );
}
