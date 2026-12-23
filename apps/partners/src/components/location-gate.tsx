'use client';
import { Button, Icon, useToast } from '@barakah/ui';
import { useTranslations } from 'next-intl';
import { type FormEvent, useState } from 'react';
import { PartnerPlaceFields } from '@/components/place-fields';
import { act } from '@/lib/api';
import { usePartnerSession } from '@/lib/session';

/**
 * Shown instead of the Partner Hub to a partner with no State and LGA yet: the LGA places them in their
 * community, so it is asked before carrying on.
 */
export function LocationGate({ state, lga }: { state: string | null; lga: string | null }) {
  const t = useTranslations('place');
  const toast = useToast();
  const { refreshProfile } = usePartnerSession();
  const [place, setPlace] = useState({ state: state ?? '', lga: lga ?? '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await act('PATCH', '/partner/me', { locationState: place.state, locationLga: place.lga });
      toast(t('saved'));
      await refreshProfile();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="card" aria-labelledby="place-gate-title" style={{ maxInlineSize: 560 }}>
      <span className="list-icon" aria-hidden="true">
        <Icon name="map-pin" />
      </span>
      <h1 id="place-gate-title">{t('askTitle')}</h1>
      <p className="muted">{t('askText')}</p>
      <form onSubmit={submit} noValidate style={{ display: 'grid', gap: 12 }}>
        <PartnerPlaceFields {...place} onChange={setPlace} />
        {error && (
          <p className="small" role="alert" style={{ color: 'var(--danger-text)' }}>
            {error}
          </p>
        )}
        <div className="actions">
          <Button type="submit" loading={busy} disabled={!place.state || !place.lga}>
            {t('save')}
          </Button>
        </div>
      </form>
    </section>
  );
}
