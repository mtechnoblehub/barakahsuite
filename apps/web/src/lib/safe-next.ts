const BASE = 'https://same-origin.invalid';

/**
 * A path inside this app, or null. Browsers drop tabs and line breaks from addresses and read "\" as "/", so
 * "/\t/evil.com" or "/\evil.com" would leave the site: anything with control characters, whitespace or a
 * backslash is refused, and what is left must still resolve to this origin.
 */
export function sameOriginPath(n: string | null | undefined): string | null {
  if (!n || n.length > 2000 || !n.startsWith('/') || /[\u0000- \u007f\\]/.test(n)) return null;
  try {
    const u = new URL(n, BASE);
    if (u.origin !== BASE) return null;
    return `${u.pathname}${u.search}${u.hash}`;
  } catch {
    return null;
  }
}

export function safeNext(n: string | null | undefined): string {
  return sameOriginPath(n) ?? '/dashboard';
}
