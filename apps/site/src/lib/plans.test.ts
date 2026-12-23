import { createTranslator } from 'next-intl';
import { describe, expect, it } from 'vitest';
import en from '@/i18n/messages/en.json';
import ha from '@/i18n/messages/ha.json';
import { loadPlans, MODULES_SHOWN, planPoints, type PricingT } from './plans';

const tEn = createTranslator({
  locale: 'en-NG',
  messages: en,
  namespace: 'pricing',
}) as unknown as PricingT;
const tHa = createTranslator({
  locale: 'ha-NG',
  messages: ha,
  namespace: 'pricing',
}) as unknown as PricingT;

describe('plan bullet points', () => {
  it('say what the plan really includes', () => {
    expect(
      planPoints({ userLimit: 1, modules: ['dashboard', 'accounting', 'hr'], features: {} }, tEn),
    ).toEqual({ users: 'Up to 1 user', modules: ['Accounting', 'HR'], extras: [] });
    expect(
      planPoints(
        {
          userLimit: null,
          modules: ['accounting'],
          features: { multi_currency: true, api_access: true },
        },
        tEn,
      ),
    ).toEqual({
      users: 'Unlimited users',
      modules: ['Accounting'],
      extras: ['Multi-currency', 'API access'],
    });
  });
  it('name every module of a long list, so "and N more" can open the rest', () => {
    const modules = ['accounting', 'hr', 'payroll', 'inventory', 'islamic', 'crm', 'assets'];
    const p = planPoints({ userLimit: 5, modules, features: {} }, tEn);
    expect(p.modules).toEqual([
      'Accounting',
      'HR',
      'Payroll',
      'Inventory',
      'Financing, giving and zakah',
      'CRM',
      'Fixed assets',
    ]);
    expect(p.modules.length - MODULES_SHOWN).toBe(2);
    expect(tEn('points.andMore', { count: 2 })).toBe('and 2 more');
    expect(tHa('points.andMore', { count: 2 })).toBe('da ƙarin 2');
  });
  it('speak Hausa, and keep a module the page has no name for', () => {
    expect(
      planPoints({ userLimit: 3, modules: ['accounting', 'new_thing'], features: {} }, tHa),
    ).toEqual({
      users: 'Har zuwa masu amfani 3',
      modules: ['Lissafin kuɗi', 'new_thing'],
      extras: [],
    });
  });
});

describe('loading the live plans', () => {
  it('gives null, not a guess, when the API cannot be reached', async () => {
    process.env.API_URL = 'http://127.0.0.1:1';
    expect(await loadPlans()).toBeNull();
    delete process.env.API_URL;
  });
});
