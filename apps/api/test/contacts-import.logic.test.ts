import { describe, expect, it } from 'vitest';
import { readContactsCsv } from '../src/accounting/contacts.import.js';

describe('reading a customer spreadsheet', () => {
  it('imports customers who have no e-mail, whether the cell is blank or says so', () => {
    const csv = [
      'Name,Phone,Email',
      'Ade Stores,0803 123 4567,',
      'Bola Ventures,0803 000 0001,N/A',
      'Chika Foods,0803 000 0002,nil',
      'Dayo & Sons,0803 000 0003,-',
      'Emeka Traders,0803 000 0004,No email',
      'Funke Fabrics,0803 000 0005,none',
      'Garba Grains,0803 000 0006,n/a',
    ].join('\n');
    const { rows } = readContactsCsv(csv);
    expect(rows.map((r) => [r.name, r.status, r.data?.email])).toEqual([
      ['Ade Stores', 'ok', undefined],
      ['Bola Ventures', 'ok', undefined],
      ['Chika Foods', 'ok', undefined],
      ['Dayo & Sons', 'ok', undefined],
      ['Emeka Traders', 'ok', undefined],
      ['Funke Fabrics', 'ok', undefined],
      ['Garba Grains', 'ok', undefined],
    ]);
  });

  it('imports customers with neither e-mail nor phone, and filler in other optional columns', () => {
    const { rows } = readContactsCsv('Name,Phone,Email,Address,TIN\nHauwa Kitchen,nil,nil,N/A,-\n');
    expect(rows[0]).toMatchObject({
      status: 'ok',
      data: { name: 'Hauwa Kitchen', phone: undefined, email: undefined, address: undefined },
    });
  });

  it('does not treat several customers without e-mail as duplicates of each other', () => {
    const { rows } = readContactsCsv('Name,Email\nA One,N/A\nB Two,N/A\nC Three,\n');
    expect(rows.map((r) => r.status)).toEqual(['ok', 'ok', 'ok']);
  });

  it('still refuses an e-mail address that is really written wrong', () => {
    const { rows } = readContactsCsv('Name,Email\nIfe Stores,ife@example\n');
    expect(rows[0]).toMatchObject({ status: 'invalid', reason: 'The e-mail address is not valid' });
  });

  it('keeps a real e-mail and a payment term of 0 days', () => {
    const { rows } = readContactsCsv('Name,Email,Terms\nJide Ltd,Jide@Example.ng,0\n');
    expect(rows[0]?.data).toMatchObject({ email: 'jide@example.ng', paymentTermsDays: 0 });
  });
});
