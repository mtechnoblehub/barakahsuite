import '@barakah/ui/styles.css';
import { htmlLangAttrs } from '@barakah/contracts';
import './site.css';
import type { Metadata, Viewport } from 'next';
import { ThemeScript } from '@barakah/ui';
import { NextIntlClientProvider } from 'next-intl';
import { getLocale, getTranslations } from 'next-intl/server';
import { headers } from 'next/headers';
import type { ReactNode } from 'react';
import { SiteFooter } from '@/components/site-footer';
import { SiteHeader } from '@/components/site-header';
import { SITE_URL } from '@/lib/config';

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations('meta');
  const locale = await getLocale();
  return {
    metadataBase: new URL(SITE_URL || 'http://localhost:3002'),
    title: {
      default: t('title'),
      template: '%s · Barakah Suite',
    },
    description: t('description'),
    icons: {
      icon: [
        { url: '/favicon.ico?v=2', sizes: '48x48' },
        { url: '/favicon.svg?v=2', type: 'image/svg+xml' },
      ],
      apple: '/apple-touch-icon.png?v=2',
    },
    openGraph: {
      siteName: 'Barakah Suite',
      type: 'website',
      locale: locale.replace('-', '_'),
      images: [{ url: '/opengraph-image?v=2', width: 1200, height: 630, alt: 'Barakah Suite' }],
    },
    twitter: { card: 'summary_large_image', images: ['/opengraph-image?v=2'] },
  };
}
export const viewport: Viewport = { width: 'device-width', initialScale: 1, themeColor: '#107050' };

export default async function RootLayout({ children }: { children: ReactNode }) {
  // the theme script must carry this request's nonce, or the content-security-policy would block it
  const nonce = (await headers()).get('x-nonce') ?? undefined;
  const locale = await getLocale();
  const t = await getTranslations('meta');
  return (
    <html {...htmlLangAttrs(locale)} suppressHydrationWarning>
      <head>
        <ThemeScript nonce={nonce} />
      </head>
      <body>
        <NextIntlClientProvider>
          <a className="visually-hidden" href="#main">
            {t('skip')}
          </a>
          <SiteHeader />
          <main id="main">{children}</main>
          <SiteFooter />
        </NextIntlClientProvider>
      </body>
    </html>
  );
}
