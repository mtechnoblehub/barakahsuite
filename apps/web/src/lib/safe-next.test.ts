import { describe, expect, it } from 'vitest';
import { safeNext, sameOriginPath } from './safe-next';

describe('safeNext', () => {
  it.each([
    '/\t/evil.com',
    '/\n/evil.com',
    '/\r/evil.com',
    '/ /evil.com',
    '/\\evil.com',
    '/\\/evil.com',
    '//evil.com',
    'https://evil.com',
    'javascript:alert(1)',
    '',
  ])('refuses %j', (n) => {
    expect(safeNext(n)).toBe('/dashboard');
    expect(sameOriginPath(n)).toBeNull();
  });

  it.each([
    ['/dashboard', '/dashboard'],
    ['/invoices/123?tab=lines#top', '/invoices/123?tab=lines#top'],
    ['/a/b/../c', '/a/c'],
  ])('keeps in-app path %j', (n, want) => {
    expect(sameOriginPath(n)).toBe(want);
  });
});
