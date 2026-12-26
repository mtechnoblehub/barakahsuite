import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { clearSourceMapCache, resolveStack } from '../src/monitoring/source-maps.js';

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'maps-'));
  const at = join(dir, 'web', 'static', 'chunks', 'app', '(app)', 'accounting', 'quick-sale');
  await mkdir(at, { recursive: true });
  // generated line 1, column 0 comes from line 163, column 8 of the page, in a function called "submit"
  await writeFile(
    join(at, 'page-1a2b.js.map'),
    JSON.stringify({
      version: 3,
      file: 'page-1a2b.js',
      sources: ['webpack://_N_E/./src/app/(app)/accounting/quick-sale/page.tsx'],
      names: ['submit'],
      mappings: 'AAkKQA',
    }),
  );
  clearSourceMapCache();
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('reading production browser errors', () => {
  it('turns a compressed frame into the source file and line', async () => {
    const stack = [
      'SyntaxError: Unexpected end of JSON input',
      '    at https://app.barakahsuite.com/_next/static/chunks/app/(app)/accounting/quick-sale/page-1a2b.js:1:1',
    ].join('\n');
    const out = await resolveStack(stack, 'web', dir);
    expect(out).toContain('src/app/(app)/accounting/quick-sale/page.tsx:163:9 (submit)');
    expect(out).not.toContain('page-1a2b.js');
  });

  it('leaves a frame it has no map for, and refuses a path that climbs out of the folder', async () => {
    const other = '    at https://app.barakahsuite.com/_next/static/chunks/unknown-9f.js:1:500';
    expect(await resolveStack(other, 'web', dir)).toBe(other);
    const sneaky = '    at https://app.barakahsuite.com/_next/static/../../etc/passwd.js:1:1';
    expect(await resolveStack(sneaky, 'web', dir)).toBe(sneaky);
    const extension = '    at chrome-extension://abc/content.js:10:5';
    expect(await resolveStack(extension, 'web', dir)).toBe(extension);
  });
});
