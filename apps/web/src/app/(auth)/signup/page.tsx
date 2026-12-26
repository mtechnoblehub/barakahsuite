'use client';
import { Button, TextField } from '@barakah/ui';
import { useTranslations } from 'next-intl';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { type FormEvent, type ReactNode, Suspense, useRef, useState } from 'react';
import { Honeypot } from '@/components/honeypot';
import { PasswordRules } from '@/components/password-rules';
import { AuthLayout } from '@/components/auth-layout';
import { GoogleSignIn } from '@/components/google-button';
import { api, ApiError, newIdempotencyKey } from '@/lib/api';
import { passwordProblems } from '@/lib/messages';
import { useHydrated } from '@/lib/use-hydrated';
import { useSubmit } from '@/lib/use-submit';
import { usePartnerBanks, VirtualAccountBankField } from '@/components/virtual-account-bank-field';
import { BusinessPlaceFields } from '@/components/place-fields';

// the public website, where the Terms of Use and Privacy Policy are published
const SITE_URL = (process.env.NEXT_PUBLIC_SITE_URL || 'http://localhost:3002').replace(/\/$/, '');
const legalLink = (path: string) => (c: ReactNode) => (
  <a href={`${SITE_URL}${path}`} target="_blank" rel="noopener noreferrer">
    {c}
  </a>
);

function SignupForm() {
  const router = useRouter();
  const t = useTranslations('auth');
  const refParam = useSearchParams().get('ref') ?? '';
  const [f, setF] = useState({
    businessName: '',
    ownerName: '',
    email: '',
    phone: '',
    password: '',
  });
  const [referralCode, setReferralCode] = useState(refParam);
  const banks = usePartnerBanks();
  const [bank, setBank] = useState('');
  const [place, setPlace] = useState({ state: '', lga: '' });
  const key = useRef(newIdempotencyKey()); // a double tap sends the same key, so one company is made, not two
  const [website, setWebsite] = useState('');
  const s = useSubmit();
  const hydrated = useHydrated();
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) =>
    setF((x) => ({ ...x, [k]: e.target.value }));

  const submit = (e: FormEvent) => {
    e.preventDefault();
    void s.run(async () => {
      await api('/auth/register', {
        method: 'POST',
        anonymous: true,
        idempotencyKey: key.current,
        body: {
          ...f,
          businessName: f.businessName.trim(),
          ownerName: f.ownerName.trim(),
          email: f.email.trim(),
          phone: f.phone.trim(),
          ...place,
          ...(referralCode.trim() ? { referralCode: referralCode.trim().toUpperCase() } : {}),
          ...(bank ? { virtualAccountBank: bank } : {}),
          ...(website ? { website } : {}),
        },
      });
      router.push(`/verify-email?sent=1&email=${encodeURIComponent(f.email.trim())}`);
    });
  };
  const err = s.error instanceof ApiError ? s.error : null;
  const problems = passwordProblems(s.error);
  const field = (p: string) => err?.field(p);

  return (
    <AuthLayout
      title={t('signup.title')}
      sub={t('signup.sub')}
      foot={
        <>
          {t.rich('signup.haveAccount', { link: (c) => <Link href="/login">{c}</Link> })}
          {' · '}
          <Link href="/vendor-signup">List as a Vendor only →</Link>
        </>
      }
    >
      <GoogleSignIn label={t('signup.google')} next="/dashboard" />
      <form method="post" onSubmit={submit} noValidate>
        <TextField
          label={t('businessName')}
          name="businessName"
          autoComplete="organization"
          value={f.businessName}
          onChange={set('businessName')}
          required
          error={field('businessName')}
        />
        <TextField
          label={t('yourName')}
          name="ownerName"
          autoComplete="name"
          value={f.ownerName}
          onChange={set('ownerName')}
          required
          error={field('ownerName')}
        />
        <TextField
          label={t('email')}
          name="email"
          type="email"
          autoComplete="email"
          value={f.email}
          onChange={set('email')}
          required
          error={field('email')}
        />
        <TextField
          label={t('phone')}
          name="phone"
          type="tel"
          autoComplete="tel"
          value={f.phone}
          onChange={set('phone')}
          required
          hint={t('phoneHint')}
          error={field('phone')}
        />
        <BusinessPlaceFields
          {...place}
          onChange={setPlace}
          errors={{ state: field('state'), lga: field('lga') }}
        />
        <TextField
          label={t('password')}
          name="password"
          type="password"
          autoComplete="new-password"
          value={f.password}
          onChange={set('password')}
          required
          hint={t('passwordHint')}
          error={problems.length ? problems.join(' ') : undefined}
        />
        <PasswordRules value={f.password} />
        <VirtualAccountBankField
          banks={banks}
          value={bank}
          onChange={setBank}
          error={field('virtualAccountBank')}
        />
        <TextField
          label="Referral or sales code (optional)"
          name="referralCode"
          value={referralCode}
          onChange={(e) => setReferralCode(e.target.value)}
          placeholder="e.g. SLS-AMINA-4K9P"
          autoComplete="off"
          error={field('referralCode')}
        />
        <Honeypot value={website} onChange={setWebsite} />
        <Button type="submit" loading={s.pending} disabled={!hydrated}>
          {t('createAccount')}
        </Button>
      </form>
      <p className="muted small">
        {t.rich('agree', { terms: legalLink('/terms'), privacy: legalLink('/privacy') })}
      </p>
    </AuthLayout>
  );
}

export default function SignupPage() {
  return (
    <Suspense>
      <SignupForm />
    </Suspense>
  );
}
