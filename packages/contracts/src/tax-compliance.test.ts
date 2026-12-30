import { describe, expect, it } from 'vitest';
import {
  computeDeferredTax,
  computeTaxFromRateBp,
  computeTaxableProfit,
  recordFiscalResponseSchema,
} from './tax-compliance.js';

describe('Nigeria tax compliance contracts', () => {
  it('computes taxable profit and effective-dated tax cleanly', () => {
    const taxable = computeTaxableProfit(10_000_000n, 2_000_000n); // ₦100k + ₦20k disallowables
    expect(taxable).toBe(12_000_000n);
    expect(computeTaxFromRateBp(taxable, 3000)).toBe(3_600_000n); // 30%
    expect(computeTaxFromRateBp(taxable, 400)).toBe(480_000n); // 4% levy
    expect(computeTaxFromRateBp(-500_000n, 3000)).toBe(0n); // tax loss => 0
  });

  it('computes IAS 12 deferred tax liabilities and assets correctly', () => {
    // Asset: carrying ₦1,000,000 > tax base ₦600,000 => taxable diff ₦400,000 @ 30% = DTL ₦120,000
    const dtl = computeDeferredTax(100_000_000n, 60_000_000n, 3000, 'asset');
    expect(dtl).toEqual({
      temporaryDiffKobo: 40_000_000n,
      kind: 'liability',
      amountKobo: 12_000_000n,
    });

    // Liability (e.g. warranty provision): carrying ₦500,000 > tax base 0 => deductible diff => DTA ₦150,000
    const dta = computeDeferredTax(50_000_000n, 0n, 3000, 'liability');
    expect(dta).toEqual({
      temporaryDiffKobo: 50_000_000n,
      kind: 'asset',
      amountKobo: 15_000_000n,
    });
  });

  it('validates NRS e-invoice response requirements', () => {
    expect(recordFiscalResponseSchema.safeParse({ status: 'accepted' }).success).toBe(false);
    expect(
      recordFiscalResponseSchema.safeParse({ status: 'accepted', authorityReference: 'NRS-9912' })
        .success,
    ).toBe(true);
    expect(
      recordFiscalResponseSchema.safeParse({ status: 'rejected', rejectionReason: 'Invalid TIN' })
        .success,
    ).toBe(true);
  });
});
