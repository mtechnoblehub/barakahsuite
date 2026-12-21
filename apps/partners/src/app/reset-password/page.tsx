'use client';

import { Alert, Button, Icon, TextField } from '@barakah/ui';
import { useTranslations } from 'next-intl';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { type FormEvent, Suspense, useState } from 'react';
import { PartnerAside } from '@/components/partner-aside';
import { postPublic } from '@/lib/api';

function ResetForm() {
  const t = useTranslations('reset');
  const token = useSearchParams().get('token') ?? '';
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const mismatch = confirm.length > 0 && confirm !== password;

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (mismatch) return;
    setBusy(true);
    setError(null);
    try {
      await postPublic('/partner/auth/reset-password', { token, password }, false);
      setDone(true);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="auth">
      <PartnerAside />
      <main className="auth-main" id="main">
        <div className="auth-card">
          <div>
            <span className="auth-icon" aria-hidden="true">
              <Icon name="key-round" />
            </span>
            <h1>{t('resetTitle')}</h1>
            <p className="sub">{t('resetSub')}</p>
          </div>
          {done ? (
            <>
              <Alert tone="success" live>
                {t('resetDone')}
              </Alert>
              <Link className="btn btn-primary" href="/login">
                {t('signIn')}
              </Link>
            </>
          ) : !token ? (
            <>
              <Alert tone="danger">{t('noToken')}</Alert>
              <Link className="btn btn-secondary" href="/forgot-password">
                {t('askAgain')}
              </Link>
            </>
          ) : (
            <>
              {error && (
                <Alert tone="danger">
                  {error}{' '}
                  <Link className="link" href="/forgot-password">
                    {t('askAgain')}
                  </Link>
                </Alert>
              )}
              <form method="post" onSubmit={onSubmit} noValidate>
                <TextField
                  label={t('newPassword')}
                  name="password"
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  required
                  autoComplete="new-password"
                  hint={t('passwordHint')}
                />
                <TextField
                  label={t('confirmPassword')}
                  name="confirm"
                  type="password"
                  value={confirm}
                  onChange={(e) => setConfirm(e.target.value)}
                  required
                  autoComplete="new-password"
                  error={mismatch ? t('mismatch') : undefined}
                />
                <Button type="submit" loading={busy} disabled={!password || confirm !== password}>
                  {t('setPassword')}
                </Button>
              </form>
            </>
          )}
          <p className="auth-foot">
            <Link href="/login">{t('backToSignIn')}</Link>
          </p>
        </div>
      </main>
    </div>
  );
}

export default function PartnerResetPasswordPage() {
  return (
    <Suspense>
      <ResetForm />
    </Suspense>
  );
}
