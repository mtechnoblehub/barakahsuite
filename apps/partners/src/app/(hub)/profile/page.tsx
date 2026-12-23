'use client';
import { Alert, Button, Card, PageHead, TextField, useToast } from '@barakah/ui';
import { useTranslations } from 'next-intl';
import { PartnerPlaceFields } from '@/components/place-fields';
import { type FormEvent, useState } from 'react';
import { act, ApiError, type PartnerProfile } from '@/lib/api';
import { usePartnerSession } from '@/lib/session';

const message = (e: unknown, fallback: string) => (e instanceof ApiError ? e.message : fallback);

function DetailsCard({
  partner,
  onSaved,
}: {
  partner: PartnerProfile;
  onSaved: () => Promise<void>;
}) {
  const t = useTranslations('profile');
  const toast = useToast();
  // the name is checked against the partner's ID and bank account once identity checks are under way
  const nameLocked = partner.kycStatus === 'submitted' || partner.kycStatus === 'approved';
  const [f, setF] = useState({
    name: partner.name,
    phone: partner.phone ?? '',
    organizationName: partner.organizationName ?? '',
    locationState: partner.locationState ?? '',
    locationLga: partner.locationLga ?? '',
    locationCity: partner.locationCity ?? '',
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) =>
    setF((x) => ({ ...x, [k]: e.target.value }));

  const save = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await act('PATCH', '/partner/me', {
        ...(nameLocked ? {} : { name: f.name.trim() }),
        ...(f.phone.trim() ? { phone: f.phone.trim() } : {}),
        organizationName: f.organizationName.trim(),
        // the State and LGA go together; the LGA decides the partner's community
        ...(f.locationState && f.locationLga
          ? { locationState: f.locationState, locationLga: f.locationLga }
          : {}),
        locationCity: f.locationCity.trim(),
      });
      await onSaved();
      toast(t('saved'), 'success');
    } catch (err) {
      setError(message(err, t('saveFailed')));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card title={t('details')}>
      <form onSubmit={save} noValidate>
        {error && <Alert tone="danger">{error}</Alert>}
        <div className="form-grid">
          <TextField
            label={t('name')}
            value={f.name}
            onChange={set('name')}
            autoComplete="name"
            readOnly={nameLocked}
            hint={nameLocked ? t('nameLocked') : undefined}
          />
          <TextField label={t('email')} value={partner.email} readOnly hint={t('emailHint')} />
          <TextField
            label={t('phone')}
            type="tel"
            value={f.phone}
            onChange={set('phone')}
            autoComplete="tel"
          />
          <TextField
            label={t('organization')}
            value={f.organizationName}
            onChange={set('organizationName')}
            autoComplete="organization"
          />
          <PartnerPlaceFields
            state={f.locationState}
            lga={f.locationLga}
            onChange={(p) => setF((x) => ({ ...x, locationState: p.state, locationLga: p.lga }))}
          />
          <TextField label={t('city')} value={f.locationCity} onChange={set('locationCity')} />
        </div>
        <div className="modal-actions">
          <Button type="submit" loading={busy}>
            {t('save')}
          </Button>
        </div>
      </form>
    </Card>
  );
}

function PasswordCard({ email }: { email: string }) {
  const t = useTranslations('profile');
  const toast = useToast();
  const [f, setF] = useState({ current: '', next: '', confirm: '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mismatch = f.confirm.length > 0 && f.confirm !== f.next;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (mismatch) return;
    setBusy(true);
    setError(null);
    try {
      const r = await act<{ otherSessionsEnded: number }>('POST', '/partner/me/password', {
        currentPassword: f.current,
        newPassword: f.next,
      });
      setF({ current: '', next: '', confirm: '' });
      toast(
        r.otherSessionsEnded > 0
          ? t('passwordChangedOthers', { count: r.otherSessionsEnded })
          : t('passwordChanged'),
        'success',
      );
    } catch (err) {
      setError(message(err, t('passwordFailed')));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card title={t('changePassword')}>
      <form onSubmit={submit} noValidate>
        {error && <Alert tone="danger">{error}</Alert>}
        <input type="text" name="username" autoComplete="username" value={email} readOnly hidden />
        <TextField
          label={t('currentPassword')}
          type="password"
          autoComplete="current-password"
          value={f.current}
          onChange={(e) => setF((x) => ({ ...x, current: e.target.value }))}
          required
        />
        <div className="form-grid">
          <TextField
            label={t('newPassword')}
            type="password"
            autoComplete="new-password"
            value={f.next}
            onChange={(e) => setF((x) => ({ ...x, next: e.target.value }))}
            required
            hint={t('passwordHint')}
          />
          <TextField
            label={t('confirmPassword')}
            type="password"
            autoComplete="new-password"
            value={f.confirm}
            onChange={(e) => setF((x) => ({ ...x, confirm: e.target.value }))}
            required
            error={mismatch ? t('mismatch') : undefined}
          />
        </div>
        <p className="muted small">{t('othersSignedOut')}</p>
        <div className="modal-actions">
          <Button
            type="submit"
            loading={busy}
            disabled={!f.current || !f.next || f.confirm !== f.next}
          >
            {t('changePassword')}
          </Button>
        </div>
      </form>
    </Card>
  );
}

export default function PartnerProfilePage() {
  const t = useTranslations('profile');
  const { state, refreshProfile } = usePartnerSession();
  if (state.status !== 'ready') return null;
  return (
    <>
      <PageHead title={t('title')} sub={t('sub')} />
      <DetailsCard partner={state.partner} onSaved={refreshProfile} />
      <PasswordCard email={state.partner.email} />
    </>
  );
}
