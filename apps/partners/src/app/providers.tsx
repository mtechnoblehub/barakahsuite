'use client';

import { ToastProvider, UiTextProvider } from '@barakah/ui';
import { useMessages } from 'next-intl';
import type { ReactNode } from 'react';
import { PartnerSessionProvider } from '@/lib/session';

export function Providers({ children }: { children: ReactNode }) {
  // the shared components' own words (status badges, Close, Show/Hide...) in the page's language
  const ui = useMessages().ui;
  return (
    <UiTextProvider value={ui}>
      <ToastProvider>
        <PartnerSessionProvider>{children}</PartnerSessionProvider>
      </ToastProvider>
    </UiTextProvider>
  );
}
