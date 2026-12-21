import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';

import { LegalDocument } from '@/components/legal-document';

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations('privacyPolicy');
  return { title: t('metaTitle'), description: t('metaDescription') };
}

/** The Privacy Policy, as staff publish it in the Admin Console (Terms & privacy). */
export default async function PrivacyPolicyPage({
  searchParams,
}: {
  searchParams: Promise<{ version?: string }>;
}) {
  const version = (await searchParams).version?.trim() || undefined;
  return <LegalDocument scope="privacy" href="/privacy" ns="privacyPolicy" version={version} />;
}
