/**
 * JSON for a <script type="application/ld+json"> block. JSON.stringify alone leaves "</script>" and "<!--" intact,
 * so a blog title or FAQ answer containing them could close the tag and inject markup. Escaping <, > and & (and the
 * two line separators JavaScript treats as line ends) keeps the same data while making a break-out impossible.
 */
export function toJsonLd(data: unknown): string {
  return JSON.stringify(data)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}
