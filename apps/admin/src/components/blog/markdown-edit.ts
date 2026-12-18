/**
 * Toolbar and shortcut edits for the article's Markdown. Each one works out what text replaces which
 * range and what to select afterwards; `applyEdit` then types it into the textarea the way the browser
 * would, so the edit lands in the native undo history (Cmd/Ctrl+Z undoes a toolbar click too).
 */

export interface TextEdit {
  /** range of the current value to replace */
  from: number;
  to: number;
  insert: string;
  /** selection afterwards, in the new value */
  selStart: number;
  selEnd: number;
}

/** Bold, italic, code, …: wrap the selection, or unwrap it when it is already wrapped. */
export function wrapSelection(
  value: string,
  start: number,
  end: number,
  mark: string,
  placeholder: string,
): TextEdit {
  const selected = value.slice(start, end);
  const before = value.slice(Math.max(0, start - mark.length), start);
  const after = value.slice(end, end + mark.length);
  if (selected && before === mark && after === mark) {
    return {
      from: start - mark.length,
      to: end + mark.length,
      insert: selected,
      selStart: start - mark.length,
      selEnd: end - mark.length,
    };
  }
  if (selected.length > 2 * mark.length && selected.startsWith(mark) && selected.endsWith(mark)) {
    const inner = selected.slice(mark.length, -mark.length);
    return { from: start, to: end, insert: inner, selStart: start, selEnd: start + inner.length };
  }
  const text = selected || placeholder;
  return {
    from: start,
    to: end,
    insert: `${mark}${text}${mark}`,
    selStart: start + mark.length,
    selEnd: start + mark.length + text.length,
  };
}

/** A link around the selection; the URL is selected so it can be typed straight over. */
export function insertLink(value: string, start: number, end: number, url = 'https://'): TextEdit {
  const label = value.slice(start, end) || 'link text';
  const insert = `[${label}](${url})`;
  const urlStart = start + label.length + 3;
  return { from: start, to: end, insert, selStart: urlStart, selEnd: urlStart + url.length };
}

function lineRange(value: string, start: number, end: number) {
  const from = value.lastIndexOf('\n', start - 1) + 1;
  const nl = value.indexOf('\n', end > start && value[end - 1] === '\n' ? end - 1 : end);
  const to = nl === -1 ? value.length : nl;
  return { from, to };
}

const BLOCK_PREFIX = /^(#{1,6}\s+|>\s?|[-*]\s+|\d+[.)]\s+)/;

/**
 * Headings, quotes and lists: set the prefix on every selected line. When every line already has
 * this kind of prefix, it is taken off instead, so a second click undoes the first.
 */
export function toggleLinePrefix(
  value: string,
  start: number,
  end: number,
  kind: 'h2' | 'h3' | 'quote' | 'bullet' | 'number',
): TextEdit {
  const { from, to } = lineRange(value, start, end);
  const lines = value.slice(from, to).split('\n');
  const want = (i: number) =>
    kind === 'h2'
      ? '## '
      : kind === 'h3'
        ? '### '
        : kind === 'quote'
          ? '> '
          : kind === 'bullet'
            ? '- '
            : `${i + 1}. `;
  const has = (l: string, i: number) =>
    kind === 'number' ? /^\d+[.)]\s+/.test(l) : l.startsWith(want(i));
  const content = lines.filter((l) => l.trim());
  const remove = content.length > 0 && lines.every((l, i) => !l.trim() || has(l, i));
  let n = 0;
  const out = lines.map((l) => {
    if (!l.trim()) return l;
    const bare = l.replace(BLOCK_PREFIX, '');
    return remove ? bare : `${want(n++)}${bare}`;
  });
  const insert = out.join('\n');
  return { from, to, insert, selStart: from, selEnd: from + insert.length };
}

/**
 * A block of its own (table, image, divider, calculator, code): on its own lines with a blank line
 * either side. `select` picks the part of the block to select afterwards.
 */
export function insertBlock(
  value: string,
  start: number,
  end: number,
  block: string,
  select?: { offset: number; length: number },
): TextEdit {
  const before = value.slice(0, start);
  const after = value.slice(end);
  const lead =
    before.length === 0 ? '' : before.endsWith('\n\n') ? '' : before.endsWith('\n') ? '\n' : '\n\n';
  const trail = after.startsWith('\n\n') ? '' : after.startsWith('\n') ? '\n' : '\n\n';
  const insert = `${lead}${block}${trail}`;
  const blockStart = start + lead.length;
  const selStart = select ? blockStart + select.offset : blockStart + block.length + trail.length;
  const selEnd = select ? selStart + select.length : selStart;
  return { from: start, to: end, insert, selStart, selEnd };
}

/**
 * Enter at the end of a list item continues the list; Enter on an empty item ends it. Returns null
 * when Enter should do what it always does.
 */
export function continueList(value: string, caret: number): TextEdit | null {
  const lineStart = value.lastIndexOf('\n', caret - 1) + 1;
  const line = value.slice(lineStart, caret);
  const m = /^(\s*)([-*]|\d+[.)]|>)\s+(.*)$/.exec(line);
  if (!m) return null;
  const [, indent, marker, rest] = m;
  if (!rest!.trim()) {
    // an empty item: end the list, leaving a blank line
    return { from: lineStart, to: caret, insert: '', selStart: lineStart, selEnd: lineStart };
  }
  const nextMarker = /^\d+/.test(marker!)
    ? `${Number.parseInt(marker!, 10) + 1}${marker!.slice(-1)}`
    : marker!;
  const insert = `\n${indent}${nextMarker} `;
  return {
    from: caret,
    to: caret,
    insert,
    selStart: caret + insert.length,
    selEnd: caret + insert.length,
  };
}

export function applyEdit(el: HTMLTextAreaElement, edit: TextEdit) {
  el.focus();
  el.setSelectionRange(edit.from, edit.to);
  // insertText keeps the browser's undo stack; setRangeText is the fallback where it is not supported
  const typed =
    typeof document.execCommand === 'function' &&
    document.execCommand('insertText', false, edit.insert);
  if (!typed) {
    el.setRangeText(edit.insert, edit.from, edit.to, 'end');
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }
  el.setSelectionRange(edit.selStart, edit.selEnd);
}
