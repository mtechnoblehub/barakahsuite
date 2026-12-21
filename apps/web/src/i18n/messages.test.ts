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

describe('app messages', () => {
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
      email: 'a@b.ng',
      amount: '₦1',
      count: 3,
      date: '1 Jan',
      name: 'Aisha',
      company: 'Kamfani',
      greeting: 'Hi',
      staff: 'Musa',
      time: '10:00',
      tier: 'GOLD',
      status: 'pending',
      digest: 'x1',
      reason: 'Why.',
      rank: 2,
      done: 1,
      org: 'Gidauniya',
      list: 'Zakah',
      donations: 2,
      donors: 5,
      approve: 1,
      approveAmount: '₦1',
      pay: 2,
      payAmount: '₦2',
      raised: '₦1',
      target: '₦9',
      total: 4,
      from: '1 Dec',
      to: '14 Dec',
      period: 'last month',
      in: '₦3',
      out: '₦2',
      step: 'Add a customer',
      remaining: '1,200',
      limit: '1,500',
      used: '300',
    };
    const tags = Object.fromEntries(
      ['b', 'strong', 'link', 'terms', 'privacy'].map((n) => [n, (c: unknown) => c]),
    );
    for (const k of keys(messages)) {
      // rich text keys use tags; formatting them with t.rich checks both kinds
      (t.rich as (k: string, v: object) => unknown)(k, { ...values, ...tags });
    }
    expect(errors).toEqual([]);
  });
});

describe("the shared components' words", () => {
  it("are the same in the app's English messages as in the components themselves", async () => {
    const { UI_TEXT_EN } = await import('@barakah/ui');
    expect(en.ui).toEqual(UI_TEXT_EN);
  });
});
