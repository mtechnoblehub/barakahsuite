import { describe, expect, it } from 'vitest';
import { readInventoryCsv } from '../src/inventory/inventory.import.js';

describe('readInventoryCsv group column', () => {
  const read = (group: string) =>
    readInventoryCsv(`Name,Sales Price,Category\nRice bag,1000,"${group}"\n`).rows[0]!;

  it('accepts a group of 2 to 120 characters', () => {
    expect(read('Fo').status).toBe('ok');
    expect(read('x'.repeat(120)).data?.groupName).toBe('x'.repeat(120));
  });

  it('rejects a group the database would refuse, instead of failing the import', () => {
    for (const g of ['A', 'x'.repeat(121)]) {
      const row = read(g);
      expect(row.status).toBe('invalid');
      expect(row.reason).toMatch(/2 to 120 characters/);
    }
  });

  it('leaves the group out when the cell is blank', () => {
    const row = read('  ');
    expect(row.status).toBe('ok');
    expect(row.data?.groupName).toBeUndefined();
  });
});
