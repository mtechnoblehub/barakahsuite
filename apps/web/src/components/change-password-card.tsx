'use client';
import { Alert, Button, Card, TextField, useToast } from '@barakah/ui';
import { type FormEvent, useState } from 'react';
import { PasswordRules } from '@/components/password-rules';
import { api, ApiError } from '@/lib/api';
import { passwordProblems } from '@/lib/messages';
import { useSubmit } from '@/lib/use-submit';

/**
 * Change the password while signed in. Asks for the current one; other devices are signed out afterwards. Someone
 * who signs in with Google has no password, so they are offered a link to set one instead.
 */
export function ChangePasswordCard({
  email,
  hasPassword,
  onChanged,
  title = 'Change password',
}: {
  /** called once the password has been changed, e.g. to reload the session */
  onChanged?: () => void;
  title?: string;
  email: string;
  hasPassword: boolean;
}) {
  const toast = useToast();
  const s = useSubmit();
  const [f, setF] = useState({ current: '', next: '', confirm: '' });
  const [linkSent, setLinkSent] = useState(false);
  const err = s.error instanceof ApiError ? s.error : null;
  const problems = passwordProblems(s.error);
  const mismatch = f.confirm.length > 0 && f.confirm !== f.next;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (mismatch) return;
    void s.run(async () => {
      const r = await api<{ otherSessionsEnded: number }>('/me/password', {
        method: 'POST',
        body: { currentPassword: f.current, newPassword: f.next },
      });
      setF({ current: '', next: '', confirm: '' });
      onChanged?.();
      toast(
        r.otherSessionsEnded > 0
          ? `Password changed. You were signed out on ${r.otherSessionsEnded} other device${r.otherSessionsEnded === 1 ? '' : 's'}`
          : 'Password changed',
        'success',
      );
    });
  };

  const sendLink = () =>
    void s.run(async () => {
      await api('/auth/forgot-password', { method: 'POST', anonymous: true, body: { email } });
      setLinkSent(true);
    });

  if (!hasPassword)
    return (
      <Card title="Password">
        <p className="muted small">
          You sign in with Google, so your account has no password. To be able to sign in with your
          e-mail and a password too, we can send you a link to set one.
        </p>
        {linkSent ? (
          <Alert tone="success">A link to set your password is on its way to {email}.</Alert>
        ) : (
          <Button variant="secondary" loading={s.pending} onClick={sendLink}>
            Send me a link
          </Button>
        )}
      </Card>
    );

  return (
    <Card title={title}>
      <form onSubmit={submit} noValidate>
        {s.message && !err?.errors.length && <Alert tone="danger">{s.message}</Alert>}
        <input type="text" name="username" autoComplete="username" value={email} readOnly hidden />
        <TextField
          label="Current password"
          type="password"
          autoComplete="current-password"
          value={f.current}
          onChange={(e) => setF((x) => ({ ...x, current: e.target.value }))}
          required
          error={err?.field('currentPassword')}
        />
        <TextField
          label="New password"
          type="password"
          autoComplete="new-password"
          value={f.next}
          onChange={(e) => setF((x) => ({ ...x, next: e.target.value }))}
          required
          hint="At least 10 characters, with a letter and a number."
          error={problems.length ? problems.join(' ') : err?.field('newPassword')}
        />
        <PasswordRules value={f.next} />
        <TextField
          label="Confirm new password"
          type="password"
          autoComplete="new-password"
          value={f.confirm}
          onChange={(e) => setF((x) => ({ ...x, confirm: e.target.value }))}
          required
          error={mismatch ? 'The two new passwords do not match' : undefined}
        />
        <p className="muted small">You stay signed in here. Every other device is signed out.</p>
        <div className="modal-actions">
          <Button
            type="submit"
            loading={s.pending}
            disabled={!f.current || !f.next || f.confirm !== f.next}
          >
            Change password
          </Button>
        </div>
      </form>
    </Card>
  );
}
