import { translationProblems, untranslatedKeys } from '@barakah/contracts';
import { createTranslator } from 'next-intl';
import { describe, expect, it } from 'vitest';
import ar from './messages/ar.json';
import en from './messages/en.json';
import ha from './messages/ha.json';

const LANGS = { 'en-NG': en, 'ha-NG': ha, 'ar-NG-u-nu-arab': ar } as const;
const keys = (m: object, at = ''): string[] =>
  Object.entries(m).flatMap(([k, v]) =>
    typeof v === 'string' ? [at + k] : keys(v as object, `${at}${k}.`),
  );

describe('partner hub messages', () => {
  it.each([
    ['Hausa', ha],
    ['Arabic', ar],
  ])('%s matches the English keys, arguments and tags, and covers every message', (_, m) => {
    expect(translationProblems(en, m)).toEqual([]);
    expect(untranslatedKeys(en, m)).toEqual([]);
  });
  it.each(Object.entries(LANGS))('every %s message formats', (locale, messages) => {
    const errors: string[] = [];
    const t = createTranslator({ locale, messages, onError: (e) => errors.push(e.message) });
    const values = {
      count: 3,
      rank: 2,
      lga: 'Fagge',
      state: 'Kano',
      done: 1,
      total: 3,
      step: 1,
      pct: 0.8,
      name: 'Aisha',
      email: 'aisha@example.ng',
      amount: '₦1',
      date: '1 Jan',
      code: 'PRT-1',
      url: 'https://x',
      link: (c: string) => c,
      text: 'x',
      stage: 'x',
      tier: 'x',
      category: 'x',
      topic: 'x',
      version: '2',
      first: '10%',
      later: '5%',
      bank: 'x',
      last4: '1234',
      b: (c: string) => c,
      c: (c: string) => c,
      mail: (c: string) => c,
    };
    for (const key of keys(messages)) {
      if (t.has(key as never)) t.markup(key as never, values as never);
    }
    expect(errors).toEqual([]);
  });
});
