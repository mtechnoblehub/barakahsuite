'use client';

import { Alert, Button, Icon, TextField } from '@barakah/ui';
import { useLocale, useTranslations } from 'next-intl';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { type FormEvent, Suspense, useEffect, useRef, useState } from 'react';
import { PartnerAside } from '@/components/partner-aside';
import { PartnerPlaceFields } from '@/components/place-fields';
import { API_URL, type PartnerSession, postPublic } from '@/lib/api';
import { usePartnerSession } from '@/lib/session';

interface Category {
  key: string;
  label: string;
  description: string | null;
}

// staff manage the categories in the Admin Console; these three are shown until the list loads
const DEFAULT_CATEGORIES: Category[] = [
  { key: 'referral', label: 'Referral', description: 'For individuals who refer businesses.' },
  { key: 'strategic', label: 'Strategic', description: 'For influencers and community voices.' },
  { key: 'channel', label: 'Channel', description: 'For companies, such as accounting firms.' },
];
const KNOWN = ['referral', 'strategic', 'channel'] as const;

const passwordOk = (p: string) => p.length >= 10 && /[A-Za-z]/.test(p) && /\d/.test(p);

function ApplyForm() {
  const t = useTranslations('apply');
  const tp = useTranslations('place');
  // the standard categories in the page's language; any other in the words staff gave it
  const english = useLocale().startsWith('en');
  const known = (k: string): k is (typeof KNOWN)[number] =>
    (KNOWN as readonly string[]).includes(k);
  const label = (c: Category) =>
    !english && known(c.key) ? t(`categories.${c.key}.label`) : c.label;
  const about = (c: Category) =>
    !english && known(c.key) ? t(`categories.${c.key}.description`) : c.description;
  const router = useRouter();
  const search = useSearchParams();
  const { state, accept } = usePartnerSession();
  const invitedBy = search.get('ref') ?? '';

  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [phone, setPhone] = useState('');
  const [category, setCategory] = useState('referral');
  const [categories, setCategories] = useState<Category[]>(DEFAULT_CATEGORIES);
  const [organizationName, setOrganizationName] = useState('');
  const [place, setPlace] = useState({ state: '', lga: '' });
  const [locationCity, setLocationCity] = useState('');
  const [recruitedByCode, setRecruitedByCode] = useState(invitedBy);
  const [error, setError] = useState<string | null>(null);
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    fetch(`${API_URL}/partner/categories`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { categories?: Category[] } | null) => {
        if (!d?.categories?.length) return;
        setCategories(d.categories);
        setCategory((cur) =>
          d.categories!.some((c) => c.key === cur) ? cur : d.categories![0]!.key,
        );
      })
      .catch(() => undefined);
  }, []);

  // already a partner and signed in on arrival: nothing to apply for. Not after applying here, which signs the new
  // partner in and sends them on to setup instead.
  const applied = useRef(false);
  useEffect(() => {
    if (state.status === 'ready' && !applied.current) router.replace('/dashboard');
  }, [state.status, router]);

  const company = category === 'channel';
  const problems = {
    name: name.trim().length < 2 ? t('errors.name') : null,
    org: company && organizationName.trim().length < 2 ? t('errors.org') : null,
    email: !/^\S+@\S+\.\S+$/.test(email.trim()) ? t('errors.email') : null,
    password: !passwordOk(password) ? t('passwordHint') : null,
    place: !place.state || !place.lga ? tp('chooseLga') : null,
  };

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setTried(true);
    if (Object.values(problems).some(Boolean)) return;
    setBusy(true);
    setError(null);
    try {
      const session = await postPublic<PartnerSession>('/partner/auth/apply', {
        name: name.trim(),
        email: email.trim(),
        password,
        phone: phone.trim() || undefined,
        category,
        organizationName: organizationName.trim() || undefined,
        locationState: place.state,
        locationLga: place.lga,
        locationCity: locationCity.trim() || undefined,
        recruitedByCode: recruitedByCode.trim() || undefined,
      });
      applied.current = true;
      accept(session);
      router.replace('/onboarding');
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const show = (k: keyof typeof problems) => (tried ? (problems[k] ?? undefined) : undefined);

  return (
    <div className="auth">
      <PartnerAside />
      <main className="auth-main" id="main">
        <div className="auth-card ph-apply-card">
          <div>
            <span className="auth-icon" aria-hidden="true">
              <Icon name="handshake" />
            </span>
            <h1>{t('title')}</h1>
            <p className="sub">{t('sub')}</p>
          </div>
          {invitedBy && (
            <p className="who-chip">
              <Icon name="users" size="sm" />{' '}
              {t.rich('invited', { code: invitedBy, c: (c) => <code>{c}</code> })}
            </p>
          )}
          {error && <Alert tone="danger">{error}</Alert>}
          <form method="post" onSubmit={onSubmit} className="stack-form" noValidate>
            <fieldset className="ph-fieldset">
              <legend>{t('howPartner')}</legend>
              <div className="ph-choices">
                {categories.map((c) => (
                  <label key={c.key} className="ph-choice">
                    <input
                      type="radio"
                      name="category"
                      value={c.key}
                      checked={category === c.key}
                      onChange={() => setCategory(c.key)}
                    />
                    <span>
                      <strong>{label(c)}</strong>
                      {about(c) && <span className="small muted">{about(c)}</span>}
                    </span>
                  </label>
                ))}
              </div>
            </fieldset>
            <TextField
              label={t('fullName')}
              value={name}
              onChange={(e) => setName(e.target.value)}
              required
              autoComplete="name"
              error={show('name')}
            />
            <TextField
              label={company ? t('companyName') : t('organisation')}
              value={organizationName}
              onChange={(e) => setOrganizationName(e.target.value)}
              required={company}
              autoComplete="organization"
              hint={company ? undefined : t('optional')}
              error={show('org')}
            />
            <div className="form-grid">
              <TextField
                label={t('email')}
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
                autoComplete="email"
                error={show('email')}
              />
              <TextField
                label={t('phone')}
                type="tel"
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                autoComplete="tel"
                hint={t('phoneHint')}
              />
              <PartnerPlaceFields
                {...place}
                onChange={setPlace}
                errors={
                  tried && problems.place
                    ? place.state
                      ? { lga: problems.place }
                      : { state: tp('chooseState') }
                    : undefined
                }
              />
              <TextField
                label={t('city')}
                value={locationCity}
                onChange={(e) => setLocationCity(e.target.value)}
              />
            </div>
            <TextField
              label={t('password')}
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
              autoComplete="new-password"
              hint={t('passwordHint')}
              error={show('password')}
            />
            {!invitedBy && (
              <TextField
                label={t('invitedBy')}
                value={recruitedByCode}
                onChange={(e) => setRecruitedByCode(e.target.value)}
                placeholder="PRT-…"
                hint={t('invitedByHint')}
              />
            )}
            <Button type="submit" loading={busy}>
              {t('submit')}
            </Button>
          </form>
          <p className="auth-foot">
            {t.rich('haveAccount', { link: (c) => <Link href="/login">{c}</Link> })}
          </p>
          <small className="auth-legal">{t('legal')}</small>
        </div>
      </main>
    </div>
  );
}

export default function PartnerApplyPage() {
  return (
    <Suspense fallback={<div className="main" aria-busy="true" />}>
      <ApplyForm />
    </Suspense>
  );
}
