import { describe, expect, it } from 'vitest';
import { issueItemsSchema, recordDonationSchema } from './islamic.js';

const fundId = '11111111-1111-4111-8111-111111111111';
const itemId = '22222222-2222-4222-8222-222222222222';
const base = { fundId, donationDate: '2026-12-15' };

describe('recording a donation by what was given', () => {
  it('needs an amount and a method for money', () => {
    expect(recordDonationSchema.safeParse({ ...base, kind: 'money', method: 'pos' }).success).toBe(
      false,
    );
    expect(
      recordDonationSchema.safeParse({ ...base, kind: 'money', amountKobo: '500000' }).success,
    ).toBe(false);
    expect(
      recordDonationSchema.safeParse({
        ...base,
        kind: 'money',
        method: 'pos',
        amountKobo: '500000',
      }).success,
    ).toBe(true);
  });

  it('counts items without a price, existing or new', () => {
    expect(recordDonationSchema.safeParse({ ...base, kind: 'items' }).success).toBe(false);
    const ok = recordDonationSchema.safeParse({
      ...base,
      kind: 'items',
      items: [
        { itemId, quantity: '12' },
        { name: 'Rice', unit: 'bags', quantity: 2.5 },
      ],
    });
    expect(ok.success).toBe(true);
    expect(ok.success && ok.data.amountKobo).toBe('0');
    expect(ok.success && ok.data.items?.[1]?.quantity).toBe(2.5);
    expect(
      recordDonationSchema.safeParse({ ...base, kind: 'items', items: [{ quantity: 1 }] }).success,
    ).toBe(false);
    expect(
      recordDonationSchema.safeParse({ ...base, kind: 'items', items: [{ itemId, quantity: 0 }] })
        .success,
    ).toBe(false);
  });

  it('asks for a description of other help', () => {
    expect(recordDonationSchema.safeParse({ ...base, kind: 'other' }).success).toBe(false);
    expect(
      recordDonationSchema.safeParse({ ...base, kind: 'other', description: 'Use of the hall' })
        .success,
    ).toBe(true);
  });

  it('still takes the older method-only form', () => {
    expect(
      recordDonationSchema.safeParse({ ...base, method: 'in_kind', amountKobo: '100000' }).success,
    ).toBe(true);
    expect(
      recordDonationSchema.safeParse({ ...base, method: 'cash', amountKobo: '100000' }).success,
    ).toBe(true);
  });
});

describe('giving items out', () => {
  const issue = {
    issueDate: '2026-12-15',
    purpose: 'Ramadan food packs',
    lines: [{ itemId, quantity: 3 }],
  };

  it('to one person needs the beneficiary', () => {
    expect(issueItemsSchema.safeParse({ ...issue, recipientType: 'individual' }).success).toBe(
      false,
    );
    expect(
      issueItemsSchema.safeParse({ ...issue, recipientType: 'individual', beneficiaryId: itemId })
        .success,
    ).toBe(true);
  });

  it('to a group needs its name and size', () => {
    expect(
      issueItemsSchema.safeParse({ ...issue, recipientType: 'cluster', clusterName: 'Camp A' })
        .success,
    ).toBe(false);
    expect(
      issueItemsSchema.safeParse({
        ...issue,
        recipientType: 'cluster',
        clusterName: 'Camp A',
        clusterSize: 240,
      }).success,
    ).toBe(true);
  });
});
