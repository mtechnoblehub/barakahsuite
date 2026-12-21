'use client';

import { Alert, Button, Icon, TextField } from '@barakah/ui';
import { useTranslations } from 'next-intl';
import Link from 'next/link';
import { type FormEvent, useState } from 'react';
import { PartnerAside } from '@/components/partner-aside';
import { postPublic } from '@/lib/api';

/** Ask for a password reset link. The answer is the same whether or not the address has an account. */
export default function PartnerForgotPasswordPage() {
  const t = useTranslations('reset');
  const [email, setEmail] = useState('');
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await postPublic('/partner/auth/forgot-password', { email: email.trim() }, false);
      setSent(true);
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
            <h1>{t('forgotTitle')}</h1>
            <p className="sub">{t('forgotSub')}</p>
          </div>
          {sent ? (
            <Alert tone="success" live>
              {t('sent', { email: email.trim() })}
            </Alert>
          ) : (
            <>
              {error && <Alert tone="danger">{error}</Alert>}
              <form method="post" onSubmit={onSubmit} noValidate>
                <TextField
                  label={t('email')}
                  name="email"
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  required
                  autoComplete="username"
                />
                <Button type="submit" loading={busy} disabled={!email.trim()}>
                  {t('sendLink')}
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
