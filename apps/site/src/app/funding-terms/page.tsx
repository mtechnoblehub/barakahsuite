import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';

import { LegalDocument } from '@/components/legal-document';

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations('fundingTerms');
  return { title: t('metaTitle'), description: t('metaDescription') };
}

/** The Funding Terms and Conditions, as staff publish them in the Admin Console. */
export default async function FundingTermsPage({
  searchParams,
}: {
  searchParams: Promise<{ version?: string }>;
}) {
  const version = (await searchParams).version?.trim() || undefined;
  return (
    <LegalDocument scope="funding" href="/funding-terms" ns="fundingTerms" version={version} />
  );
}
