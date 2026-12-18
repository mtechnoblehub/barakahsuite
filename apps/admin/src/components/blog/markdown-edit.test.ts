import { describe, expect, it } from 'vitest';
import {
  continueList,
  insertBlock,
  insertLink,
  type TextEdit,
  toggleLinePrefix,
  wrapSelection,
} from './markdown-edit';

const run = (value: string, e: TextEdit) => ({
  value: value.slice(0, e.from) + e.insert + value.slice(e.to),
  sel: [e.selStart, e.selEnd],
});

describe('wrapSelection', () => {
  it('wraps the selection and keeps it selected', () => {
    const r = run('make this bold', wrapSelection('make this bold', 5, 9, '**', 'bold text'));
    expect(r.value).toBe('make **this** bold');
    expect(r.value.slice(r.sel[0], r.sel[1])).toBe('this');
  });

  it('unwraps when clicked again', () => {
    const v = 'make **this** bold';
    expect(run(v, wrapSelection(v, 7, 11, '**', 'x')).value).toBe('make this bold');
  });

  it('inserts a selected placeholder when nothing is selected', () => {
    const r = run('', wrapSelection('', 0, 0, '*', 'italic text'));
    expect(r.value).toBe('*italic text*');
    expect(r.value.slice(r.sel[0], r.sel[1])).toBe('italic text');
  });
});

describe('insertLink', () => {
  it('selects the URL to type over', () => {
    const r = run('see pricing', insertLink('see pricing', 4, 11));
    expect(r.value).toBe('see [pricing](https://)');
    expect(r.value.slice(r.sel[0], r.sel[1])).toBe('https://');
  });
});

describe('toggleLinePrefix', () => {
  it('turns lines into a numbered list and back', () => {
    const v = 'one\ntwo';
    const on = run(v, toggleLinePrefix(v, 0, v.length, 'number')).value;
    expect(on).toBe('1. one\n2. two');
    expect(run(on, toggleLinePrefix(on, 0, on.length, 'number')).value).toBe('one\ntwo');
  });

  it('swaps one heading level for another', () => {
    const v = '### Title';
    expect(run(v, toggleLinePrefix(v, 2, 2, 'h2')).value).toBe('## Title');
  });

  it('works on the line the caret is in', () => {
    const v = 'a\nb\nc';
    expect(run(v, toggleLinePrefix(v, 2, 2, 'quote')).value).toBe('a\n> b\nc');
  });
});

describe('insertBlock', () => {
  it('puts the block on its own, with blank lines around it', () => {
    const v = 'before after';
    expect(run(v, insertBlock(v, 6, 7, '---')).value).toBe('before\n\n---\n\nafter');
  });
});

describe('continueList', () => {
  it('starts the next item', () => {
    const v = '- one';
    expect(run(v, continueList(v, v.length)!).value).toBe('- one\n- ');
  });

  it('counts on a numbered list', () => {
    const v = '1. one';
    expect(run(v, continueList(v, v.length)!).value).toBe('1. one\n2. ');
  });

  it('ends the list on an empty item', () => {
    const v = '- one\n- ';
    expect(run(v, continueList(v, v.length)!).value).toBe('- one\n');
  });

  it('leaves ordinary lines alone', () => {
    expect(continueList('plain', 5)).toBeNull();
  });
});
