import { LegalText } from '@barakah/ui';
import { getFormatter, getLocale, getTranslations } from 'next-intl/server';
import Link from 'next/link';
import type { ReactNode } from 'react';

import { PageHero } from '@/components/page-hero';
import { API_URL } from '@/lib/config';

/** The documents staff write and publish in the Admin Console (Terms & privacy). */
export type LegalScope = 'funding' | 'terms' | 'privacy';
/** Each page's own words: its kicker, title and what to say when it cannot be shown. */
export type LegalNamespace = 'fundingTerms' | 'termsOfUse' | 'privacyPolicy';

interface Published {
  version: string;
  title: string;
  lead: string | null;
  body: string;
  publishedAt: string;
  current: boolean;
}

async function load(scope: LegalScope, version?: string): Promise<Published | null> {
  const path = version
    ? `/public/funding-terms/${encodeURIComponent(version)}?scope=${scope}`
    : `/public/funding-terms?scope=${scope}`;
  try {
    // refreshed at most a minute after staff publish a new version
    const res = await fetch(`${API_URL}${path}`, { next: { revalidate: 60 } });
    return res.ok ? ((await res.json()) as Published) : null;
  } catch {
    return null;
  }
}

/**
 * A published legal document: the version in force, or an earlier one by name (?version=…), so the
 * wording that applied on a given date can always be read again.
 */
export async function LegalDocument({
  scope,
  href,
  ns,
  version,
}: {
  scope: LegalScope;
  /** this page's own address, for the "read the current version" link */
  href: string;
  ns: LegalNamespace;
  version?: string;
}) {
  const doc = await load(scope, version);
  const t = await getTranslations(ns);
  const format = await getFormatter();
  const english = (await getLocale()).startsWith('en');
  const current = (c: ReactNode) => <Link href={href}>{c}</Link>;
  const mail = (c: ReactNode) => <a href="mailto:support@barakahsuite.com">{c}</a>;

  if (!doc) {
    return (
      <>
        <PageHero
          kicker={t('kicker')}
          title={t('title')}
          lead={version ? t('notFound', { version }) : t('unavailable')}
        />
        <section className="section">
          <div className="wrap legal-doc">
            <p>
              {version && t.rich('readCurrentOr', { link: current })}
              {t.rich('writeTo', { mail })}
            </p>
          </div>
        </section>
      </>
    );
  }

  return (
    <>
      <PageHero kicker={t('kicker')} title={doc.title} lead={doc.lead ?? ''} />
      <section className="section">
        <div className="wrap legal-doc">
          <p className="legal-meta">
            {t('meta', {
              version: doc.version,
              date: format.dateTime(new Date(doc.publishedAt), {
                day: 'numeric',
                month: 'long',
                year: 'numeric',
              }),
            })}
          </p>
          {/* staff publish these documents in English only; say so, and mark the text as English for screen readers */}
          {!english && <p className="legal-notice">{t('englishOnly')}</p>}
          {!doc.current && <p className="legal-notice">{t.rich('earlier', { link: current })}</p>}
          <div lang={english ? undefined : 'en'}>
            <LegalText body={doc.body} className="legal-body" />
          </div>
        </div>
      </section>
    </>
  );
}
