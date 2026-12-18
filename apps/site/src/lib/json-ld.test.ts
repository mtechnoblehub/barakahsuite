import { describe, expect, it } from 'vitest';
import { toJsonLd } from './json-ld';

describe('toJsonLd', () => {
  it('cannot close the script tag and keeps the same data', () => {
    const data = { name: '</script><script>alert(1)</script><!-- & \u2028' };
    const out = toJsonLd(data);
    expect(out).not.toMatch(/<|>|&/);
    expect(JSON.parse(out)).toEqual(data);
  });
});
