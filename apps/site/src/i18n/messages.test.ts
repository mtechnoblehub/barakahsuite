import { translationProblems, untranslatedKeys } from '@barakah/contracts';
import { createTranslator } from 'next-intl';
import en from './messages/en.json';
import ha from './messages/ha.json';
import ar from './messages/ar.json';

const LANGS = { 'en-NG': en, 'ha-NG': ha, 'ar-NG-u-nu-arab': ar } as const;
const keys = (m: object, at = ''): string[] =>
  Object.entries(m).flatMap(([k, v]) =>
    typeof v === 'string' ? [at + k] : keys(v as object, `${at}${k}.`),
  );

describe('site messages', () => {
  it('Hausa matches the English keys, arguments and tags', () => {
    expect(translationProblems(en, ha)).toEqual([]);
  });
  it('Hausa covers every English message', () => {
    expect(untranslatedKeys(en, ha)).toEqual([]);
  });
  it('Arabic matches the English keys, arguments and tags', () => {
    expect(translationProblems(en, ar)).toEqual([]);
  });
  it('Arabic covers every English message', () => {
    expect(untranslatedKeys(en, ar)).toEqual([]);
  });
  it.each(Object.entries(LANGS))('every %s message formats', (locale, messages) => {
    const errors: string[] = [];
    const t = createTranslator({ locale, messages, onError: (e) => errors.push(e.message) });
    const values = {
      year: 2026,
      email: 'a@b.ng',
      amount: '₦1',
      count: 3,
      list: 'x',
      base: '/v1',
      version: 'v1',
      date: '1 Jan',
      category: 'Ethical Finance',
      query: 'zakah',
      shown: 9,
      total: 12,
      tag: 'payroll',
      rate: 1.25,
      pct: 20,
      price: '₦5,000,000',
      pension: '₦115,200',
      nhf: '₦36,000',
    };
    const tags = Object.fromEntries(
      ['em', 'b', 'code', 'link', 'mail', 'small'].map((n) => [n, (c: unknown) => c]),
    );
    for (const k of keys(messages)) {
      // rich text keys use tags; formatting them with t.rich checks both kinds
      (t.rich as (k: string, v: object) => unknown)(k, { ...values, ...tags });
    }
    expect(errors).toEqual([]);
  });
});
