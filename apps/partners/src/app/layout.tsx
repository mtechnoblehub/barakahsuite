import '@barakah/ui/styles.css';
import './partners.css';
import { htmlLangAttrs } from '@barakah/contracts';
import { ThemeScript } from '@barakah/ui';
import type { Metadata, Viewport } from 'next';
import { NextIntlClientProvider } from 'next-intl';
import { getLocale, getTranslations } from 'next-intl/server';
import { headers } from 'next/headers';
import { I18nBridge } from '@/i18n/bridge';
import type { ReactNode } from 'react';
import { Providers } from './providers';

export const dynamic = 'force-dynamic';

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations('meta');
  return {
    title: { default: t('title'), template: `%s · ${t('title')}` },
    description: t('description'),
    icons: {
      icon: [
        { url: '/favicon.ico', sizes: '48x48' },
        { url: '/favicon.svg', type: 'image/svg+xml' },
      ],
    },
  };
}

export const viewport: Viewport = { width: 'device-width', initialScale: 1, themeColor: '#107050' };

export default async function RootLayout({ children }: { children: ReactNode }) {
  const nonce = (await headers()).get('x-nonce') ?? undefined;
  const locale = await getLocale();
  const t = await getTranslations('meta');
  return (
    <html {...htmlLangAttrs(locale)} data-app="partners" suppressHydrationWarning>
      <head>
        <ThemeScript nonce={nonce} />
      </head>
      <body>
        <NextIntlClientProvider>
          <I18nBridge />
          <a className="visually-hidden" href="#main">
            {t('skip')}
          </a>
          <Providers>{children}</Providers>
        </NextIntlClientProvider>
      </body>
    </html>
  );
}
