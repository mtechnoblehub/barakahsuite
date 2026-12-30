import { describe, expect, it } from 'vitest';
import {
  ACCOUNTING_FRAMEWORK_KEYS,
  ENTITY_PROFILE_KEYS,
  JOURNAL_TYPES,
  MEMORANDUM_REGISTER_CODES,
  companySettingsSchema,
  createMemorandumSchema,
  pettyCashFundSchema,
  pettyCashVoucherSchema,
} from './index.js';

describe('accounting v2.0 foundation contracts', () => {
  it('includes journal types J01 through J52', () => {
    expect(Object.keys(JOURNAL_TYPES)).toHaveLength(52);
    expect(JOURNAL_TYPES.J43).toContain('chargeback');
    expect(JOURNAL_TYPES.J52).toContain('Post-reporting-period');
  });

  it('includes all 9 memorandum registers M01-M09 and validates dates', () => {
    expect(MEMORANDUM_REGISTER_CODES).toEqual([
      'M01',
      'M02',
      'M03',
      'M04',
      'M05',
      'M06',
      'M07',
      'M08',
      'M09',
    ]);
    expect(
      createMemorandumSchema.safeParse({
        registerCode: 'M05',
        title: 'Post-dated cheque',
        recordDate: '2026-12-30',
        maturityDate: '2026-12-01',
        amountMinor: '10000',
      }).success,
    ).toBe(false);
    expect(
      createMemorandumSchema.safeParse({
        registerCode: 'M05',
        title: 'Post-dated cheque',
        recordDate: '2026-12-30',
        maturityDate: '2027-01-15',
        amountMinor: '10000',
      }).success,
    ).toBe(true);
  });

  it('enforces minimum 6-year tax retention and valid profiles/frameworks', () => {
    expect(ENTITY_PROFILE_KEYS).toHaveLength(9);
    expect(ACCOUNTING_FRAMEWORK_KEYS).toHaveLength(6);
    expect(companySettingsSchema.safeParse({ taxRetentionYears: 5 }).success).toBe(false);
    expect(
      companySettingsSchema.safeParse({
        entityProfile: 'waqf_zakah_admin',
        accountingFramework: 'aaoifi',
        taxRetentionYears: 6,
        legalHold: true,
        legalHoldReason: 'Statutory audit',
      }).success,
    ).toBe(true);
  });

  it('validates petty cash imprest limits and expense account requirement', () => {
    expect(
      pettyCashFundSchema.safeParse({
        name: 'Office Float',
        floatLimitKobo: '500000',
        singleVoucherLimitKobo: '600000',
      }).success,
    ).toBe(false);

    expect(
      pettyCashVoucherSchema.safeParse({
        kind: 'expense',
        date: '2026-12-30',
        description: 'Courier fee',
        amountKobo: '100000',
      }).success,
    ).toBe(false);

    expect(
      pettyCashVoucherSchema.safeParse({
        kind: 'replenish',
        date: '2026-12-30',
        description: 'Replenish float',
        amountKobo: '100000',
      }).success,
    ).toBe(true);
  });
});
