import { describe, expect, it } from 'vitest';
import { NIGERIA_STATES, isLgaOf, lgasOf, locationSchema } from './locations.js';

describe('Nigeria states and LGAs', () => {
  it('has the 36 states and the FCT, with 774 LGAs', () => {
    expect(NIGERIA_STATES).toHaveLength(37);
    expect(NIGERIA_STATES.reduce((n, s) => n + s.lgas.length, 0)).toBe(774);
  });

  it('has no repeated state code, state name, or LGA within a state', () => {
    expect(new Set(NIGERIA_STATES.map((s) => s.code)).size).toBe(37);
    expect(new Set(NIGERIA_STATES.map((s) => s.name)).size).toBe(37);
    for (const s of NIGERIA_STATES) expect(new Set(s.lgas).size).toBe(s.lgas.length);
  });

  it('matches an LGA only within its own state', () => {
    expect(isLgaOf('Lagos', 'Ikeja')).toBe(true);
    expect(isLgaOf('Kano', 'Ikeja')).toBe(false);
    expect(lgasOf('Nowhere')).toEqual([]);
    // the same name in two states is two different places
    expect(isLgaOf('Lagos', 'Surulere') && isLgaOf('Oyo', 'Surulere')).toBe(true);
  });

  it('accepts a matching pair and refuses a mismatched one', () => {
    expect(locationSchema.safeParse({ state: 'Kano', lga: 'Fagge' }).success).toBe(true);
    const bad = locationSchema.safeParse({ state: 'Kano', lga: 'Ikeja' });
    expect(bad.success).toBe(false);
    expect(bad.error?.issues[0]?.path).toEqual(['lga']);
    expect(locationSchema.safeParse({ state: 'Atlantis', lga: 'Ikeja' }).success).toBe(false);
  });
});
