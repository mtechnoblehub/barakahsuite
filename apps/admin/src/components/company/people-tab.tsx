'use client';
import { Badge, Button, Card, Icon, TextField, useToast, plainLabel } from '@barakah/ui';
import { useState } from 'react';
import { act, ApiError } from '@/lib/api';
import { relative, when } from '@/lib/companies';
import type { CompanyDetail, Member } from '@/lib/company-detail';
import { ActionForm } from './action-form';

export function PeopleTab({ detail: d, reload }: { detail: CompanyDetail; reload: () => void }) {
  const toast = useToast();
  const base = `/admin/companies/${d.company.id}`;
  const canHelp = d.permissions.includes('support:act');
  const canReset = d.permissions.includes('support:reset2fa');
  const [busy, setBusy] = useState<string | null>(null);
  const [reset, setReset] = useState<Member | null>(null);
  const [login, setLogin] = useState<{ m: Member; correct: boolean } | null>(null);
  const people = d.people!;

  async function run(key: string, fn: () => Promise<unknown>, ok: string) {
    setBusy(key);
    try {
      await fn();
      toast(ok);
      reload();
    } catch (e) {
      toast(e instanceof ApiError ? e.message : 'That did not work. Please try again.', 'danger');
    } finally {
      setBusy(null);
    }
  }

  return (
    <>
      <Card title={`People (${people.members.length})`}>
        <div className="table-wrap stack" tabIndex={0} role="region" aria-label="People">
          <table className="table">
            <caption className="visually-hidden">People in this business</caption>
            <thead>
              <tr>
                <th>Person</th>
                <th>Role</th>
                <th>Last active</th>
                <th>Sign-in</th>
                {canHelp && <th>Help</th>}
              </tr>
            </thead>
            <tbody>
              {people.members.map((m) => (
                <tr key={m.userId}>
                  <td>
                    <strong>{m.name}</strong> {m.isOwner && <Badge tone="info">Owner</Badge>}
                    <br />
                    <span className="muted small">
                      {m.email}
                      {m.phone ? ` · ${m.phone}` : ''}
                    </span>
                  </td>
                  <td>{m.role}</td>
                  <td>
                    {m.lastActiveAt ? (
                      <>
                        {when(m.lastActiveAt)}
                        <br />
                        <span className="muted small">{relative(m.lastActiveAt)}</span>
                      </>
                    ) : (
                      'Never'
                    )}
                  </td>
                  <td className="chips">
                    {!m.emailConfirmed && <Badge tone="warning">E-mail not confirmed</Badge>}
                    {m.locked && <Badge tone="danger">Locked</Badge>}
                    {m.twoStep && <Badge tone="success">Two-step on</Badge>}
                    {m.googleOnly && <Badge>Google</Badge>}
                    {m.status !== 'active' && <Badge tone="neutral">{plainLabel(m.status)}</Badge>}
                  </td>
                  {canHelp && (
                    <td className="chips">
                      {!m.emailConfirmed && (
                        <Button
                          type="button"
                          small
                          variant="secondary"
                          loading={busy === `v${m.userId}`}
                          onClick={() =>
                            run(
                              `v${m.userId}`,
                              () => act('POST', `${base}/people/${m.userId}/resend-verification`),
                              'Confirmation e-mail sent',
                            )
                          }
                        >
                          <Icon name="mail" size="sm" /> Resend e-mail
                        </Button>
                      )}
                      {m.awaitingSignIn && (
                        <>
                          <Button
                            type="button"
                            small
                            variant="secondary"
                            onClick={() => setLogin({ m, correct: false })}
                          >
                            <Icon name="send" size="sm" /> Send login details again
                          </Button>
                          <Button
                            type="button"
                            small
                            variant="secondary"
                            onClick={() => setLogin({ m, correct: true })}
                          >
                            <Icon name="pencil" size="sm" /> Correct e-mail address
                          </Button>
                        </>
                      )}
                      {m.locked && (
                        <Button
                          type="button"
                          small
                          variant="secondary"
                          loading={busy === `u${m.userId}`}
                          onClick={() =>
                            run(
                              `u${m.userId}`,
                              () => act('POST', `${base}/people/${m.userId}/unlock`),
                              'Unlocked',
                            )
                          }
                        >
                          <Icon name="lock-open" size="sm" /> Unlock
                        </Button>
                      )}
                      <Button
                        type="button"
                        small
                        variant="secondary"
                        loading={busy === `s${m.userId}`}
                        onClick={() =>
                          run(
                            `s${m.userId}`,
                            () => act('POST', `${base}/people/${m.userId}/sign-out`),
                            'Signed out everywhere',
                          )
                        }
                      >
                        <Icon name="refresh-cw" size="sm" /> Sign out everywhere
                      </Button>
                      {canReset && m.twoStep && (
                        <Button type="button" small variant="secondary" onClick={() => setReset(m)}>
                          <Icon name="key-round" size="sm" /> Reset two-step
                        </Button>
                      )}
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      <Card title={`Invitations waiting (${people.invitations.length})`}>
        {people.invitations.length === 0 ? (
          <p className="muted">Nobody has been invited and not yet joined.</p>
        ) : (
          <ul className="list">
            {people.invitations.map((i) => (
              <li key={i.id}>
                <span>
                  <strong>{i.email}</strong> as {i.role}
                  <span className="muted small">
                    {' '}
                    sent {relative(i.sentAt)}
                    {i.expired ? ', expired' : ''}
                  </span>
                </span>
                {canHelp && (
                  <Button
                    type="button"
                    small
                    variant="secondary"
                    loading={busy === `i${i.id}`}
                    onClick={() =>
                      run(
                        `i${i.id}`,
                        () => act('POST', `${base}/invitations/${i.id}/resend`),
                        'Invitation sent again',
                      )
                    }
                  >
                    <Icon name="send" size="sm" /> Send again
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
      </Card>

      {login && (
        <LoginDetailsForm
          base={base}
          member={login.m}
          correct={login.correct}
          onClose={() => setLogin(null)}
          onDone={reload}
        />
      )}

      {reset && (
        <ActionForm
          title={`Reset two-step sign-in for ${reset.name}`}
          sub="This needs a second super admin to approve it."
          consequence="Once approved, they are signed out everywhere and told by e-mail. Check who they are before you ask."
          submit="Ask for approval"
          done="Request sent for approval"
          onClose={() => setReset(null)}
          onDone={reload}
          run={(reason) => act('POST', `${base}/people/${reset.userId}/reset-two-step`, { reason })}
        />
      )}
    </>
  );
}

/** readable, strong enough for the password rules, and easy to read out over the phone */
function temporaryPassword(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  let body = '';
  // the password rules need a letter and a digit
  while (!/\d/.test(body) || !/[A-Za-z]/.test(body)) {
    const pick = crypto.getRandomValues(new Uint32Array(12));
    body = Array.from(pick, (n) => chars[n % chars.length]).join('');
  }
  return `${body.slice(0, 4)}-${body.slice(4, 8)}-${body.slice(8)}`;
}

function LoginDetailsForm({
  base,
  member: m,
  correct,
  onClose,
  onDone,
}: {
  base: string;
  member: Member;
  correct: boolean;
  onClose: () => void;
  onDone: () => void;
}) {
  const [email, setEmail] = useState(m.email);
  const [password, setPassword] = useState(temporaryPassword);
  const changed = email.trim().toLowerCase() !== m.email.toLowerCase();
  return (
    <ActionForm
      title={
        correct ? `Correct the e-mail address of ${m.name}` : `Send ${m.name} login details again`
      }
      sub={
        correct
          ? 'Fixes a mistyped address, then sends the login details to the new one. Any link sent to the old address stops working.'
          : 'Sets a new temporary password and sends the welcome e-mail again. Any link sent before stops working.'
      }
      consequence="They must choose their own password the first time they sign in. You can also read the password to them by phone: it is not shown again after this."
      submit={correct ? 'Correct and send' : 'Send login details'}
      done="Login details sent"
      doneFrom={(r) => {
        const x = r as { email: string; sent: boolean };
        return x.sent
          ? `Login details sent to ${x.email}`
          : 'Saved, but the e-mail could not be sent. Give them the password yourself.';
      }}
      onClose={onClose}
      onDone={onDone}
      run={(reason) =>
        act('POST', `${base}/people/${m.userId}/login-details`, {
          password,
          reason,
          ...(changed ? { email: email.trim() } : {}),
        })
      }
    >
      <TextField
        label={correct ? 'Correct e-mail address' : 'Sent to'}
        type="email"
        value={email}
        readOnly={!correct}
        onChange={(e) => setEmail(e.target.value)}
        hint={correct && changed ? `Was ${m.email}` : undefined}
      />
      <TextField
        label="Temporary password"
        value={password}
        minLength={12}
        onChange={(e) => setPassword(e.target.value)}
        hint="Made for you. Change it if you like (at least 12 characters)."
      />
    </ActionForm>
  );
}
