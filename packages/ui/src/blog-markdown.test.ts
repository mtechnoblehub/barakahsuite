import { describe, expect, it } from 'vitest';
import {
  blogOutline,
  blogReadingMinutes,
  parseBlogInline,
  parseBlogMarkdown,
} from './blog-markdown';

describe('parseBlogInline', () => {
  it('reads bold, italic, code and links', () => {
    expect(parseBlogInline('a **b** *c* `d` [e](/features)')).toEqual([
      { text: 'a ' },
      { text: 'b', bold: true },
      { text: ' ' },
      { text: 'c', italic: true },
      { text: ' ' },
      { text: 'd', code: true },
      { text: ' ' },
      { text: 'e', href: '/features' },
    ]);
  });

  it('drops links that could run script or leave for another host by //', () => {
    expect(parseBlogInline('[x](javascript:alert(1))')[0]).toEqual({ text: 'x' });
    expect(parseBlogInline('[x](//evil.example)')[0]).toEqual({ text: 'x' });
  });

  it('leaves a lone asterisk alone', () => {
    expect(parseBlogInline('2 * 3 = 6')).toEqual([{ text: '2 * 3 = 6' }]);
  });
});

describe('parseBlogMarkdown', () => {
  it('parses each kind of block', () => {
    const md = [
      '# Top',
      '## Why it matters',
      'First line',
      'continues here.',
      '',
      '- one',
      '- two',
      '1. first',
      '2. second',
      '> A callout',
      '| A | B |',
      '| --- | --- |',
      '| 1 | 2 |',
      '![Chart](/public/blog/media/abc)',
      '```ts',
      'const a = 1;',
      '```',
      '---',
      '[[calculator:zakah]]',
    ].join('\n');
    expect(parseBlogMarkdown(md).map((b) => b.kind)).toEqual([
      'heading',
      'heading',
      'paragraph',
      'list',
      'list',
      'quote',
      'table',
      'image',
      'code',
      'divider',
      'calculator',
    ]);
  });

  it('makes a lone # a section heading, never a second h1', () => {
    const [h] = parseBlogMarkdown('# Title');
    expect(h).toMatchObject({ kind: 'heading', level: 2 });
  });

  it('gives repeated headings distinct anchors', () => {
    const outline = blogOutline(parseBlogMarkdown('## Steps\n\n## Steps'));
    expect(outline.map((h) => h.id)).toEqual(['steps', 'steps-2']);
  });

  it('skips images from hosts it cannot trust', () => {
    expect(parseBlogMarkdown('![x](data:image/svg+xml;base64,AAAA)')).toEqual([]);
  });

  it('ends a paragraph where a list starts', () => {
    const blocks = parseBlogMarkdown('Intro text\n- item');
    expect(blocks.map((b) => b.kind)).toEqual(['paragraph', 'list']);
  });
});

describe('blogReadingMinutes', () => {
  it('is at least one minute', () => {
    expect(blogReadingMinutes('short')).toBe(1);
    expect(blogReadingMinutes(Array(660).fill('word').join(' '))).toBe(3);
  });
});
