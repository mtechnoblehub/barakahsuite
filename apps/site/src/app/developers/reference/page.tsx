import { buttonClass } from '@barakah/ui';
import type { Metadata } from 'next';
import Link from 'next/link';
import { AppLink } from '@/components/app-link';
import { PageHero } from '@/components/page-hero';
import { API_URL } from '@/lib/config';
import { ApiExplorer } from './api-explorer';

export const metadata: Metadata = {
  title: 'Interactive API Reference',
  description:
    'Explore and test Barakah Suite OpenAPI 3.1 endpoints, webhooks, and schemas interactively.',
};

export default function DevelopersReferencePage() {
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
            href={`${API_URL}/v1/openapi.json`}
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
          <ApiExplorer />
        </div>
      </section>
    </>
  );
}
