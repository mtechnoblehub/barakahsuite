import { FOUNDATION_NAV, NAV, type NavItem } from './nav';
import { APP_PAGES } from './offline-routes.generated';

const ITEMS = [...NAV, ...FOUNDATION_NAV].filter((e): e is NavItem => !('group' in e));
const VENDOR_ONLY = [
  '/vendor',
  '/settings/kyc',
  '/settings/company',
  '/support',
  '/profile',
  '/notifications',
  '/offline',
];
const covers = (match: string, path: string) => path === match || path.startsWith(`${match}/`);

/**
 * The pages offline mode keeps on this device ahead of time: every page with a fixed address in a part of the
 * app this person's menu shows. A page belongs to the menu entries with the longest address that covers it, and
 * is kept when one of those is shown, by the same module and permission rules as the menu. A page no menu entry
 * covers (profile, notifications) is open to everyone signed in, so it is kept too.
 */
export function pagesForOffline(
  can: (p: string) => boolean,
  hasModule: (m: string) => boolean,
  vendorOnly = false,
): string[] {
  // a standalone vendor reaches the vendor portal only (its menu in app-shell.tsx)
  if (vendorOnly)
    return APP_PAGES.filter((path) => VENDOR_ONLY.some((match) => covers(match, path)));
  const shown = (i: NavItem) => hasModule(i.module) && (i.permission === '' || can(i.permission));
  return APP_PAGES.filter((path) => {
    const owners = ITEMS.filter((i) => covers(i.match, path));
    if (owners.length === 0) return true;
    const longest = Math.max(...owners.map((i) => i.match.length));
    return owners.filter((i) => i.match.length === longest).some(shown);
  });
}
