import { buttonClass } from '@barakah/ui';
import type { Metadata } from 'next';
import Link from 'next/link';
import { AppLink } from '@/components/app-link';
import { PageHero } from '@/components/page-hero';
import { API_URL } from '@/lib/config';
import { ApiExplorer, type OpenApiDoc } from './api-explorer';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Interactive API Reference',
  description:
    'Explore and test Barakah Suite OpenAPI 3.1 endpoints, webhooks, and schemas interactively.',
};

async function loadOpenApi(): Promise<OpenApiDoc | null> {
  try {
    const res = await fetch(`${process.env.API_URL ?? API_URL}/v1/openapi.json`, {
      next: { revalidate: 300 },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return null;
    return (await res.json()) as OpenApiDoc;
  } catch {
    return null;
  }
}

export default async function DevelopersReferencePage() {
  const initialDoc = await loadOpenApi();
  const publicSpecUrl = initialDoc?.servers?.[0]?.url
    ? `${initialDoc.servers[0].url.replace(/\/$/, '')}/openapi.json`
    : `${API_URL}/v1/openapi.json`;

  return (
    <>
      <PageHero
        kicker="API Reference"
        title="Interactive API Explorer"
        lead="Inspect endpoints, schemas, and webhooks — or authorize with your API key and test requests live."
      >
        <div className="dev-hero-actions">
          <Link className={buttonClass('light')} href="/developers">
            Back to Developer Guide
          </Link>
          <a
            className={buttonClass('accent')}
            href={publicSpecUrl}
            target="_blank"
            rel="noreferrer"
          >
            Download OpenAPI JSON
          </a>
          <AppLink className={buttonClass('light')} path="/settings/developer">
            Get an API key
          </AppLink>
        </div>
      </PageHero>

      <section className="section">
        <div className="wrap">
          <ApiExplorer initialDoc={initialDoc} specUrl={publicSpecUrl} />
        </div>
      </section>
    </>
  );
}
