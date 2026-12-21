import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';

import { LegalDocument } from '@/components/legal-document';

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations('termsOfUse');
  return { title: t('metaTitle'), description: t('metaDescription') };
}

/** The Terms of Use, as staff publish them in the Admin Console (Terms & privacy). */
export default async function TermsOfUsePage({
  searchParams,
}: {
  searchParams: Promise<{ version?: string }>;
}) {
  const version = (await searchParams).version?.trim() || undefined;
  return <LegalDocument scope="terms" href="/terms" ns="termsOfUse" version={version} />;
}
