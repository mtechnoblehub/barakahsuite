'use client';
import { Button, Icon, useToast } from '@barakah/ui';
import { useTranslations } from 'next-intl';
import { type FormEvent, useState } from 'react';
import { BusinessPlaceFields } from '@/components/place-fields';
import { api, ApiError } from '@/lib/api';
import { useSubmit } from '@/lib/use-submit';

/**
 * Shown instead of the app to someone who can edit the business's details while the business has no State and
 * LGA: businesses are grouped by place for financing and support, so the answer is needed before carrying on.
 */
export function LocationGate({ company, onSaved }: { company: string; onSaved: () => void }) {
  const t = useTranslations('place');
  const toast = useToast();
  const [place, setPlace] = useState({ state: '', lga: '' });
  const s = useSubmit();
  const field = (p: string) => (s.error instanceof ApiError ? s.error.field(p) : undefined);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void s.run(async () => {
      await api('/org/profile', { method: 'PATCH', body: place });
      toast(t('saved'));
      onSaved();
    });
  };
  return (
    <section className="card two-factor-gate" aria-labelledby="place-gate-title">
      <span className="list-icon" aria-hidden="true">
        <Icon name="map-pin" />
      </span>
      <h1 id="place-gate-title">{t('askTitle', { company })}</h1>
      <p className="muted">{t('askText')}</p>
      <form onSubmit={submit} noValidate style={{ display: 'grid', gap: 12 }}>
        <BusinessPlaceFields
          {...place}
          onChange={setPlace}
          errors={{ state: field('state'), lga: field('lga') }}
        />
        <div className="actions">
          <Button type="submit" loading={s.pending} disabled={!place.state || !place.lga}>
            {t('save')}
          </Button>
        </div>
      </form>
    </section>
  );
}
