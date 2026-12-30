import { describe, expect, it } from 'vitest';
import {
  createAumHoldingSchema,
  poolTransferSchema,
  quasiEquityMovementSchema,
} from './institutional-islamic.js';

describe('institutional Islamic AAOIFI contracts', () => {
  it('rejects self-transfers between the same investment pool', () => {
    const id = '00000000-0000-4000-8000-000000000001';
    expect(
      poolTransferSchema.safeParse({
        sourcePoolId: id,
        destinationPoolId: id,
        date: '2026-12-30',
        amountKobo: '1000000',
        valuationBasis: 'Fair value at transfer date',
      }).success,
    ).toBe(false);
  });

  it('validates quasi-equity movements and off-balance-sheet AUM holdings', () => {
    expect(
      quasiEquityMovementSchema.safeParse({
        kind: 'subscription',
        date: '2026-12-30',
        amountKobo: '50000000',
      }).success,
    ).toBe(true);

    expect(
      createAumHoldingSchema.safeParse({
        clientName: 'Northern Waqf Trust',
        custodianName: 'Stanbic Nominees',
        assetDescription: 'FGN Sovereign Sukuk 2033',
        mandate: 'Wakala custody',
        units: 1000,
        valuationKobo: '100000000',
        valuationDate: '2026-12-30',
      }).success,
    ).toBe(true);
  });
});
