// @vitest-environment node
import { describe, expect, it } from 'vitest';
// @ts-expect-error a plain script, without types
import { appPages, render } from '../../scripts/offline-routes.mjs';
import { pagesForOffline } from './offline-pages';
import { APP_PAGES } from './offline-routes.generated';

describe('pages kept for offline mode', () => {
  it('lists every page with a fixed address (run `pnpm offline-routes` when this fails)', () => {
    expect([...APP_PAGES]).toEqual(appPages());
    expect(typeof render(APP_PAGES)).toBe('string');
  });

  it('keeps the parts of the app this person can open, and the pages open to everyone', () => {
    const can = (p: string) => p.startsWith('accounting:');
    const pages = pagesForOffline(can, (m) => m === 'accounting' || m === 'dashboard');
    expect(pages).toContain('/dashboard');
    expect(pages).toContain('/accounting/quick-sale');
    expect(pages).toContain('/accounting/invoices');
    expect(pages).toContain('/profile');
    expect(pages).toContain('/offline');
    expect(pages.some((p) => p.startsWith('/hr'))).toBe(false);
    expect(pages.some((p) => p.startsWith('/payroll'))).toBe(false);
    expect(pages.some((p) => p.startsWith('/settings/users'))).toBe(false);
  });

  it('keeps a module out when the person lacks its permission, even on a plan that has it', () => {
    const pages = pagesForOffline(
      () => false,
      () => true,
    );
    expect(pages.some((p) => p.startsWith('/accounting/invoices'))).toBe(false);
    expect(pages).toContain('/dashboard');
  });

  it('keeps a standalone vendor to the vendor portal', () => {
    const pages = pagesForOffline(
      () => true,
      () => true,
      true,
    );
    expect(pages).toContain('/vendor');
    expect(pages.some((p) => p.startsWith('/accounting'))).toBe(false);
  });
});
