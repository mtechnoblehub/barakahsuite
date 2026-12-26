import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { originalPositionFor, TraceMap } from '@jridgewell/trace-mapping';

/**
 * Turns a browser stack trace from the compressed production code ("chunks/abc.js:1:48213") into the source file and
 * line it came from ("src/app/(app)/accounting/quick-sale/page.tsx:163:9"). The web apps keep their source maps in
 * a private folder the API reads (never served to visitors): <dir>/<app>/static/<path>.map, matching
 * /_next/static/<path> in the stack. A frame that cannot be mapped (an older release, a browser extension) is left
 * as it was.
 */
const cache = new Map<string, TraceMap | null>();
const CACHE_MAX = 40;

// /_next/static/chunks/app/(app)/page-1a2b.js:1:48213  (the path may hold brackets and parentheses from route groups)
const FRAME = /(https?:\/\/[^\s"'<>]+?\/_next\/static\/([^\s"'<>:]+?\.js)):(\d+):(\d+)/g;
const SAFE = /^[\w\-./[\]()@%~]+$/;

async function mapFor(dir: string, app: string, rel: string): Promise<TraceMap | null> {
  const key = `${app}/${rel}`;
  if (cache.has(key)) return cache.get(key)!;
  let map: TraceMap | null = null;
  try {
    map = new TraceMap(await readFile(join(dir, app, 'static', `${rel}.map`), 'utf8'));
  } catch {
    map = null; // no map for it: an older release, or not one of ours
  }
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value!);
  cache.set(key, map);
  return map;
}

/** "webpack://_N_E/./src/app/page.tsx" -> "src/app/page.tsx" */
const cleanSource = (s: string) =>
  s
    .replace(/^webpack:\/\/[^/]*\//, '')
    .replace(/^(\.\/)+/, '')
    .replace(/\?.*$/, '');

export async function resolveStack(
  stack: string,
  app: 'web' | 'admin',
  dir: string,
): Promise<string> {
  const frames = [...stack.matchAll(FRAME)];
  if (!frames.length) return stack;
  let out = stack;
  for (const f of frames) {
    const [whole, , rel, line, column] = f;
    if (!rel || !SAFE.test(rel) || rel.includes('..')) continue;
    const map = await mapFor(dir, app, rel);
    if (!map) continue;
    const pos = originalPositionFor(map, { line: Number(line), column: Number(column) - 1 });
    if (!pos.source || pos.line == null) continue;
    out = out.replace(
      whole!,
      `${cleanSource(pos.source)}:${pos.line}:${(pos.column ?? 0) + 1}${pos.name ? ` (${pos.name})` : ''}`,
    );
  }
  return out;
}

/** For tests: forget the maps read so far. */
export function clearSourceMapCache(): void {
  cache.clear();
}
