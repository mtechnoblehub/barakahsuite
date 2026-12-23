'use client';
import { NIGERIA_STATES } from '@barakah/contracts';
import { PlaceFields } from '@barakah/ui';
import { useTranslations } from 'next-intl';

/** The partner's State and LGA, in their language: the LGA list follows the chosen State. */
export function PartnerPlaceFields(props: {
  state: string;
  lga: string;
  onChange: (next: { state: string; lga: string }) => void;
  errors?: { state?: string; lga?: string };
  disabled?: boolean;
}) {
  const t = useTranslations('place');
  return (
    <PlaceFields
      {...props}
      states={NIGERIA_STATES}
      required
      labels={{
        state: t('state'),
        lga: t('lga'),
        chooseState: t('chooseState'),
        chooseLga: t('chooseLga'),
        stateFirst: t('stateFirst'),
      }}
    />
  );
}
