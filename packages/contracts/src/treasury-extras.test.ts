import { describe, expect, it } from 'vitest';
import { groupJoinSchema } from './groups.js';
import { createArApOffsetSchema, createTransitTransferSchema } from './treasury-extras.js';

describe('phase 18 group & treasury contracts', () => {
  it('allows equity-method associates (20%-50%) and subsidiaries (>50%) in groupJoinSchema', () => {
    const code = 'a'.repeat(50);
    expect(groupJoinSchema.safeParse({ code, ownershipBp: 1500 }).success).toBe(false);
    expect(groupJoinSchema.safeParse({ code, ownershipBp: 3000 }).success).toBe(true);
    expect(groupJoinSchema.safeParse({ code, ownershipBp: 8000 }).success).toBe(true);
  });

  it('rejects same-bank transit transfer and requires agreementRef on AR/AP offset', () => {
    const id = '00000000-0000-4000-8000-000000000001';
    const id2 = '00000000-0000-4000-8000-000000000002';
    expect(
      createTransitTransferSchema.safeParse({
        sourceBankId: id,
        destinationBankId: id,
        date: '2026-12-30',
        amountKobo: '100000',
      }).success,
    ).toBe(false);
    expect(
      createTransitTransferSchema.safeParse({
        sourceBankId: id,
        destinationBankId: id2,
        date: '2026-12-30',
        amountKobo: '100000',
      }).success,
    ).toBe(true);

    expect(
      createArApOffsetSchema.safeParse({
        contactId: id,
        date: '2026-12-30',
        amountKobo: '50000',
        agreementRef: '',
      }).success,
    ).toBe(false);
    expect(
      createArApOffsetSchema.safeParse({
        contactId: id,
        date: '2026-12-30',
        amountKobo: '50000',
        agreementRef: 'SETOFF-2026-01',
      }).success,
    ).toBe(true);
  });
});
