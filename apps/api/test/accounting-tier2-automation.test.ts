import { describe, expect, it } from 'vitest';
import { company, P, TODAY } from './framework-helpers.js';

const SAMPLE_OFX = `OFXHEADER:100
DATA:OFXSGML
VERSION:102
SECURITY:NONE
ENCODING:USASCII
CHARSET:1252
COMPRESSION:NONE
OLDFILEUID:NONE
NEWFILEUID:NONE

<OFX>
<BANKMSGSRSV1>
<STMTTRNRS>
<STMTRS>
<CURDEF>NGN
<BANKTRANLIST>
<STMTTRN>
<TRNTYPE>CREDIT
<DTPOSTED>20270101120000
<TRNAMT>125000.50
<FITID>OFX-REF-001
<NAME>Acme Customer Ltd
<MEMO>Invoice INV-001 settlement
</STMTTRN>
<STMTTRN>
<TRNTYPE>DEBIT
<DTPOSTED>20270101153000
<TRNAMT>-45000.00
<FITID>OFX-REF-002
<NAME>Power Utility Co
<MEMO>January electricity
</STMTTRN>
</BANKTRANLIST>
</STMTRS>
</STMTTRNRS>
</BANKMSGSRSV1>
</OFX>`;

const SAMPLE_MT940 = `:20:STMT20270101
:25:0123456789
:28C:00001/001
:60F:C270101NGN500000,00
:61:2701010101C85000,25NTRFNONREF//MT-REF-101
:86:Customer Transfer
from Zenith Bank
:61:2701010101D12500,00NTRFNONREF//MT-REF-102
:86:Bank service charge
:62F:C270101NGN572500,25
-`;

describe('Tier 2 bank formats (OFX/MT940) and automation runner', () => {
  it('imports OFX/QFX and SWIFT MT940 statements with auto-detection and idempotent deduplication', async () => {
    const c = await company('T2-BankFmt');
    const banks = (await P.get(c.token, '/accounting/bank-accounts').expect(200)).body.bankAccounts;
    const bankId = banks[0].id as string;

    // 1. Import OFX statement
    const ofx1 = (
      await P.post(c.token, `/accounting/bank-accounts/${bankId}/statements`, {
        content: SAMPLE_OFX,
        fileName: 'gtbank-jan.ofx',
        format: 'auto',
      }).expect(201)
    ).body;
    expect(ofx1.format).toBe('ofx');
    expect(ofx1.added).toBe(2);
    expect(ofx1.skipped).toBe(0);

    // Re-importing the same OFX is idempotent (0 added, 2 skipped)
    const ofx2 = (
      await P.post(c.token, `/accounting/bank-accounts/${bankId}/statements`, {
        content: SAMPLE_OFX,
        fileName: 'gtbank-jan.ofx',
      }).expect(201)
    ).body;
    expect(ofx2.added).toBe(0);
    expect(ofx2.skipped).toBe(2);

    // 2. Import MT940 statement
    const mt1 = (
      await P.post(c.token, `/accounting/bank-accounts/${bankId}/statements`, {
        content: SAMPLE_MT940,
        fileName: 'access-jan.mt940',
        format: 'auto',
      }).expect(201)
    ).body;
    expect(mt1.format).toBe('mt940');
    expect(mt1.added).toBe(2);
    expect(mt1.skipped).toBe(0);

    // Verify all 4 lines are stored with accurate signed kobo amounts
    const lines = (
      await P.get(c.token, `/accounting/bank-accounts/${bankId}/statement-lines?limit=20`).expect(
        200,
      )
    ).body.lines as Array<{ amount: string; description: string; reference: string | null }>;
    expect(lines.length).toBe(4);
    expect(lines.some((l) => l.amount === '12500050' && l.reference === 'OFX-REF-001')).toBe(true);
    expect(lines.some((l) => l.amount === '-4500000' && l.reference === 'OFX-REF-002')).toBe(true);
    expect(
      lines.some((l) => l.amount === '8500025' && l.description.includes('Customer Transfer')),
    ).toBe(true);
    expect(lines.some((l) => l.amount === '-1250000')).toBe(true);
  });

  it('runs due recurring journals, recurring documents, schedules, and posting rules on demand', async () => {
    const c = await company('T2-Auto');

    const res = (await P.post(c.token, '/accounting/automation/run-due', {}).expect(200)).body;
    expect(res.asOf).toBe(TODAY);
    expect(res.postingRulesApplied).toBe(true);
    expect(res.recurringJournals).toMatchObject({ created: 0, posted: 0 });
    expect(res.recurringDocuments).toMatchObject({ created: 0, issued: 0 });
    expect(res.schedules).toMatchObject({ posted: 0, failed: 0 });
  });
});
