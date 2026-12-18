/**
 * Blog articles are written by staff in a small Markdown dialect and shown on the public site and in
 * the admin editor's preview. Both render from the blocks parsed here, so the preview is the article.
 * Nothing becomes HTML: a link can only go where a link is allowed to go, an image can only come from
 * the web or the blog's own media store.
 *
 *   ## Heading   ### Subheading   #### Minor heading
 *   - item / * item              a bulleted list (consecutive lines)
 *   1. item                      a numbered list
 *   > text                       a callout (consecutive lines)
 *   | a | b |                    a table (header row, separator row, body rows)
 *   ![alt](https://… or /public/blog/media/…)   an image, alt doubles as caption
 *   ```lang … ```                a code block
 *   ---                          a divider
 *   [[calculator:zakah|murabaha|payroll]]       an interactive calculator
 *   **bold**  *italic*  `code`  [label](https://… or /path)   inside text
 */

export type BlogInline = {
  text: string;
  bold?: boolean;
  italic?: boolean;
  code?: boolean;
  href?: string;
};

export type BlogCalculatorKind = 'zakah' | 'murabaha' | 'payroll';

export type BlogBlock =
  | { kind: 'heading'; level: 2 | 3 | 4; id: string; text: BlogInline[]; plain: string }
  | { kind: 'paragraph'; text: BlogInline[] }
  | { kind: 'list'; ordered: boolean; items: BlogInline[][] }
  | { kind: 'quote'; text: BlogInline[] }
  | { kind: 'table'; head: BlogInline[][]; rows: BlogInline[][][] }
  | { kind: 'image'; src: string; alt: string }
  | { kind: 'code'; lang: string; code: string }
  | { kind: 'divider' }
  | { kind: 'calculator'; calculator: BlogCalculatorKind };

export interface BlogHeadingRef {
  id: string;
  text: string;
  level: 2 | 3;
}

const SAFE_HREF = /^(https?:\/\/|mailto:|\/(?!\/))/i;
const SAFE_IMG = /^(https?:\/\/|\/public\/blog\/media\/)/i;

/** The anchor a heading gets. Kept as it was first published so shared #links keep working. */
export function blogHeadingId(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/[*_`]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 64) || 'section'
  );
}

export function parseBlogInline(src: string): BlogInline[] {
  const out: BlogInline[] = [];
  const re =
    /\*\*(.+?)\*\*|`([^`]+)`|\[([^\]]+)\]\(([^)\s]+)\)|(?<![\w*])\*(?!\s)([^*]+?)\*(?!\w)/g;
  let at = 0;
  for (const m of src.matchAll(re)) {
    if (m.index! > at) out.push({ text: src.slice(at, m.index) });
    if (m[1] !== undefined) out.push({ text: m[1], bold: true });
    else if (m[2] !== undefined) out.push({ text: m[2], code: true });
    else if (m[3] !== undefined) {
      if (SAFE_HREF.test(m[4]!)) out.push({ text: m[3], href: m[4]! });
      else out.push({ text: m[3] }); // an unsafe link keeps its words and loses the link
    } else if (m[5] !== undefined) out.push({ text: m[5], italic: true });
    at = m.index! + m[0].length;
  }
  if (at < src.length) out.push({ text: src.slice(at) });
  return out;
}

const plainOf = (text: string) =>
  parseBlogInline(text)
    .map((t) => t.text)
    .join('');

const isList = (l: string) => /^[-*]\s+/.test(l);
const isOrdered = (l: string) => /^\d+[.)]\s+/.test(l);
const isTableRow = (l: string) => l.startsWith('|');
const isDivider = (l: string) => /^(-{3,}|\*{3,}|_{3,})$/.test(l);
const CALC = /^\[\[calculator:(zakah|murabaha|payroll)\]\]$/i;
const IMG = /^!\[([^\]]*)\]\(([^)\s]+)\)$/;

function startsBlock(line: string): boolean {
  return (
    /^#{1,4}\s+/.test(line) ||
    line.startsWith('> ') ||
    line === '>' ||
    isList(line) ||
    isOrdered(line) ||
    isTableRow(line) ||
    isDivider(line) ||
    line.startsWith('```') ||
    CALC.test(line) ||
    IMG.test(line)
  );
}

function parseRow(row: string): string[] {
  return row
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim());
}

export function parseBlogMarkdown(md: string): BlogBlock[] {
  const blocks: BlogBlock[] = [];
  const lines = md.replace(/\r\n?/g, '\n').split('\n');
  const usedIds = new Map<string, number>();
  const uniqueId = (base: string) => {
    const n = usedIds.get(base) ?? 0;
    usedIds.set(base, n + 1);
    return n === 0 ? base : `${base}-${n + 1}`;
  };
  let i = 0;

  while (i < lines.length) {
    const raw = lines[i]!;
    const line = raw.trim();
    if (!line) {
      i++;
      continue;
    }

    if (line.startsWith('```')) {
      const lang = line.slice(3).trim();
      const body: string[] = [];
      i++;
      while (i < lines.length && !lines[i]!.trim().startsWith('```')) {
        body.push(lines[i]!);
        i++;
      }
      i++; // the closing fence, if there is one
      blocks.push({ kind: 'code', lang, code: body.join('\n') });
      continue;
    }

    const calc = CALC.exec(line);
    if (calc) {
      blocks.push({ kind: 'calculator', calculator: calc[1]!.toLowerCase() as BlogCalculatorKind });
      i++;
      continue;
    }

    const img = IMG.exec(line);
    if (img) {
      if (SAFE_IMG.test(img[2]!)) blocks.push({ kind: 'image', alt: img[1]!.trim(), src: img[2]! });
      i++;
      continue;
    }

    const heading = /^(#{1,4})\s+(.+)$/.exec(line);
    if (heading) {
      const level = Math.max(2, heading[1]!.length) as 2 | 3 | 4; // a page has one h1: the title
      const text = heading[2]!.trim();
      const plain = plainOf(text);
      blocks.push({
        kind: 'heading',
        level,
        id: uniqueId(blogHeadingId(plain)),
        text: parseBlogInline(text),
        plain,
      });
      i++;
      continue;
    }

    if (isDivider(line)) {
      blocks.push({ kind: 'divider' });
      i++;
      continue;
    }

    if (line.startsWith('> ') || line === '>') {
      const quote: string[] = [];
      while (i < lines.length && /^>(\s|$)/.test(lines[i]!.trim())) {
        quote.push(lines[i]!.trim().replace(/^>\s?/, ''));
        i++;
      }
      blocks.push({ kind: 'quote', text: parseBlogInline(quote.join(' ').trim()) });
      continue;
    }

    if (isTableRow(line) && lines[i + 1]?.trim().startsWith('|')) {
      const rows: string[] = [];
      while (i < lines.length && isTableRow(lines[i]!.trim())) {
        rows.push(lines[i]!.trim());
        i++;
      }
      const sep = rows[1] && /^\|?[\s:|-]+\|?$/.test(rows[1]) ? 1 : 0;
      blocks.push({
        kind: 'table',
        head: parseRow(rows[0]!).map(parseBlogInline),
        rows: rows.slice(1 + sep).map((r) => parseRow(r).map(parseBlogInline)),
      });
      continue;
    }

    if (isList(line) || isOrdered(line)) {
      const ordered = isOrdered(line);
      const test = ordered ? isOrdered : isList;
      const items: BlogInline[][] = [];
      while (i < lines.length && test(lines[i]!.trim())) {
        items.push(parseBlogInline(lines[i]!.trim().replace(/^([-*]|\d+[.)])\s+/, '')));
        i++;
      }
      blocks.push({ kind: 'list', ordered, items });
      continue;
    }

    const para: string[] = [];
    while (
      i < lines.length &&
      lines[i]!.trim() &&
      (para.length === 0 || !startsBlock(lines[i]!.trim()))
    ) {
      para.push(lines[i]!.trim());
      i++;
    }
    blocks.push({ kind: 'paragraph', text: parseBlogInline(para.join(' ')) });
  }

  return blocks;
}

/** The article's outline: its ## and ### headings, for a table of contents. */
export function blogOutline(blocks: BlogBlock[]): BlogHeadingRef[] {
  return blocks.flatMap((b) =>
    b.kind === 'heading' && b.level <= 3
      ? [{ id: b.id, text: b.plain, level: b.level as 2 | 3 }]
      : [],
  );
}

export function blogWordCount(md: string): number {
  return md
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\[\[calculator:[a-z]+\]\]/gi, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/[#>*_`|[\]()-]/g, ' ')
    .split(/\s+/)
    .filter(Boolean).length;
}

/** Minutes to read at 220 words a minute, never less than one. */
export function blogReadingMinutes(md: string): number {
  return Math.max(1, Math.round(blogWordCount(md) / 220));
}
