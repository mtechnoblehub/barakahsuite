import { describe, expect, it } from 'vitest';
import { DEFAULT_CHART, DEFAULT_MAPPINGS } from '../src/platform/provisioning/default-chart.js';
import {
  accBalance,
  accountId,
  agrees,
  type Co,
  company,
  P,
  postJournal,
  TODAY,
} from './framework-helpers.js';

// Accounting module v2.0, phase 15: J43-J52, entity profile & 6-year retention/legal hold (AT54),
// off-ledger memorandum registers M01-M09 (AT45), petty cash imprest (TX043-TX045), and Appendix A8 COA.

const entryCount = (c: Co) =>
  P.asBusiness(
    c.id,
    async (tx) => (await tx.query(`SELECT count(*)::int AS n FROM journal_entries`)).rows[0].n,
  );

describe('accounting module v2.0 foundation (phase 15)', () => {
  it('supports extended journal types J43-J52 and provisions Appendix A8 accounts', async () => {
    const c = await company('V2-Journals');
    const bank = await accountId(c, `code = '1103'`);
    const exp = await accountId(c, `code = '6610'`); // Warranty expense (Appendix A8)
    const prov = await accountId(c, `code = '2610'`); // Warranty provision (Appendix A8)

    // Verify Appendix A8 accounts & inactive AAOIFI quasi-equity account
    const counts = await P.asBusiness(c.id, async (tx) => {
      const total = (await tx.query(`SELECT count(*)::int AS n FROM accounts`)).rows[0].n;
      const quasi = (await tx.query(`SELECT is_active FROM accounts WHERE code = '3601'`)).rows[0];
      const mappings = (await tx.query(`SELECT count(*)::int AS n FROM account_mappings`)).rows[0]
        .n;
      return { total, quasiActive: quasi?.is_active, mappings };
    });
    expect(counts.total).toBe(DEFAULT_CHART.length);
    expect(counts.quasiActive).toBe(false);
    expect(counts.mappings).toBe(Object.keys(DEFAULT_MAPPINGS).length);

    // Post a J44 (Provision recognition) manual journal
    const posted = await postJournal(c, {
      date: TODAY,
      memo: 'Recognise product warranty provision',
      type: 'J44',
      lines: [
        { accountId: exp, debit: '250000' },
        { accountId: prov, credit: '250000' },
      ],
    });
    expect(posted.entryId).toBeTruthy();

    const storedType = await P.asBusiness(
      c.id,
      async (tx) =>
        (await tx.query(`SELECT journal_type FROM journal_entries WHERE id = $1`, [posted.entryId]))
          .rows[0].journal_type,
    );
    expect(storedType).toBe('J44');
    expect(await accBalance(c, exp)).toBe(250_000n);
    expect(await accBalance(c, prov)).toBe(-250_000n);
    expect(bank).toBeTruthy();
    await agrees(c);
  });

  it('enforces entity profile, accounting framework, 6-year tax retention and legal hold (AT54)', async () => {
    const c = await company('V2-Profile');
    const initial = (await P.get(c.token, '/org/settings').expect(200)).body;
    expect(initial.entityProfile).toBe('limited_company');
    expect(initial.accountingFramework).toBe('ifrs_sme_2027');
    expect(initial.taxRetentionYears).toBe(6);
    expect(initial.legalHold).toBe(false);

    // Cannot set retention below 6 years (Nigeria Tax Administration Act 2025 s.31)
    await P.http
      .patch('/org/settings')
      .set({ Authorization: `Bearer ${c.token}` })
      .send({ taxRetentionYears: 4 })
      .expect(422);

    // Cannot place legal hold without a reason
    const missingReason = await P.http
      .patch('/org/settings')
      .set({ Authorization: `Bearer ${c.token}` })
      .send({ legalHold: true })
      .expect(422);
    expect(missingReason.body.code).toBe('LEGAL_HOLD_REASON_REQUIRED');

    // Valid update
    await P.http
      .patch('/org/settings')
      .set({ Authorization: `Bearer ${c.token}` })
      .send({
        entityProfile: 'waqf_zakah_admin',
        accountingFramework: 'aaoifi',
        taxRetentionYears: 10,
        legalHold: true,
        legalHoldReason: '2025 NRS statutory audit in progress',
      })
      .expect(204);

    const updated = (await P.get(c.token, '/org/settings').expect(200)).body;
    expect(updated.entityProfile).toBe('waqf_zakah_admin');
    expect(updated.accountingFramework).toBe('aaoifi');
    expect(updated.taxRetentionYears).toBe(10);
    expect(updated.legalHold).toBe(true);
    expect(updated.legalHoldReason).toBe('2025 NRS statutory audit in progress');
  });

  it('tracks off-ledger memorandum registers M01-M09 without posting to the GL (AT45)', async () => {
    const c = await company('V2-Memo');
    const other = await company('V2-Memo-Other');
    const entriesBefore = await entryCount(c);

    // Record a post-dated customer cheque in M05 (AT45: no cash recognised merely on pending instrument)
    const pdc = (
      await P.post(c.token, '/accounting/memorandum', {
        registerCode: 'M05',
        title: 'Post-dated cheque #7781 from Kano Foods',
        counterparty: 'Kano Foods Ltd',
        recordDate: TODAY,
        maturityDate: TODAY,
        currency: 'NGN',
        amountMinor: '50000000',
        notes: 'Held in safe pending maturity date',
      }).expect(201)
    ).body;
    expect(pdc.registerCode).toBe('M05');
    expect(pdc.status).toBe('open');

    // Record off-balance-sheet AUM in M02
    await P.post(c.token, '/accounting/memorandum', {
      registerCode: 'M02',
      title: 'Third-party custodial Sukuk portfolio',
      recordDate: TODAY,
      currency: 'NGN',
      amountMinor: '100000000',
    }).expect(201);

    // Zero journal entries created!
    expect(await entryCount(c)).toBe(entriesBefore);

    // Summary reflects open counts
    const list = (await P.get(c.token, '/accounting/memorandum').expect(200)).body;
    const m05 = list.registers.find((r: { code: string }) => r.code === 'M05');
    expect(m05.openCount).toBe(1);
    expect(m05.openNgnMinor).toBe('50000000');

    // Tenant isolation: other company cannot access or close
    await P.post(other.token, `/accounting/memorandum/${pdc.id}/status`, {
      status: 'cleared',
      reason: 'Cross-tenant attempt',
    }).expect(404);

    // Close as cleared
    const closed = (
      await P.post(c.token, `/accounting/memorandum/${pdc.id}/status`, {
        status: 'cleared',
        reason: 'Cheque cleared and receipt posted separately',
      }).expect(200)
    ).body;
    expect(closed.status).toBe('cleared');

    // Cannot close twice
    const again = await P.post(c.token, `/accounting/memorandum/${pdc.id}/status`, {
      status: 'cancelled',
      reason: 'Duplicate close attempt',
    }).expect(409);
    expect(again.body.code).toBe('MEMORANDUM_ALREADY_CLOSED');
  });

  it('enforces petty cash imprest float, voucher limits and non-duplicating replenishment (TX043-TX045)', async () => {
    const c = await company('V2-PettyCash');
    const bank = await accountId(c, `code = '1103'`);
    const petty = await accountId(c, `code = '1102'`);
    const capital = await accountId(c, `code = '3101'`);
    const supplies = await accountId(c, `code = '6205'`);

    // Seed bank with ₦200,000 owner capital
    await postJournal(c, {
      date: TODAY,
      memo: 'Owner capital injection',
      type: 'J26',
      lines: [
        { accountId: bank, debit: '20000000' },
        { accountId: capital, credit: '20000000' },
      ],
    });

    // Create petty cash fund: ₦50,000 float limit, ₦15,000 single voucher limit
    const fund = (
      await P.post(c.token, '/accounting/petty-cash/funds', {
        name: 'Abuja Office Petty Cash',
        floatLimitKobo: '5000000',
        singleVoucherLimitKobo: '1500000',
      }).expect(201)
    ).body;
    expect(fund.balanceKobo).toBe('0');

    // TX043: Fund initial float ₦50,000
    await P.post(c.token, `/accounting/petty-cash/funds/${fund.id}/vouchers`, {
      kind: 'fund',
      date: TODAY,
      description: 'Initial imprest float',
      amountKobo: '5000000',
    }).expect(201);
    expect(await accBalance(c, petty)).toBe(5_000_000n);
    expect(await accBalance(c, bank)).toBe(15_000_000n);

    // Reject single voucher exceeding ₦15,000 limit
    const tooBig = await P.post(c.token, `/accounting/petty-cash/funds/${fund.id}/vouchers`, {
      kind: 'expense',
      date: TODAY,
      description: 'Oversized purchase',
      amountKobo: '2000000',
      expenseAccountId: supplies,
    }).expect(422);
    expect(tooBig.body.code).toBe('EXCEEDS_VOUCHER_LIMIT');

    // TX044: Post ₦12,000 office supplies expense
    const expVoucher = (
      await P.post(c.token, `/accounting/petty-cash/funds/${fund.id}/vouchers`, {
        kind: 'expense',
        date: TODAY,
        payee: 'Stationery Mart',
        description: 'A4 paper and toner',
        amountKobo: '1200000',
        expenseAccountId: supplies,
      }).expect(201)
    ).body;
    expect(await accBalance(c, petty)).toBe(3_800_000n);
    expect(await accBalance(c, supplies)).toBe(1_200_000n);

    // Reject over-replenishment (₦15,000 would exceed ₦50,000 float)
    const overRep = await P.post(c.token, `/accounting/petty-cash/funds/${fund.id}/vouchers`, {
      kind: 'replenish',
      date: TODAY,
      description: 'Excess replenishment',
      amountKobo: '1500000',
    }).expect(409);
    expect(overRep.body.code).toBe('EXCEEDS_FLOAT_LIMIT');

    // TX045: Replenish ₦12,000 back to ₦50,000 float; expense stays ₦12,000 (no duplicate expense!)
    await P.post(c.token, `/accounting/petty-cash/funds/${fund.id}/vouchers`, {
      kind: 'replenish',
      date: TODAY,
      description: 'Imprest replenishment',
      amountKobo: '1200000',
    }).expect(201);
    expect(await accBalance(c, petty)).toBe(5_000_000n);
    expect(await accBalance(c, supplies)).toBe(1_200_000n);
    expect(await accBalance(c, bank)).toBe(13_800_000n);

    // Reversal works cleanly
    await P.post(c.token, `/accounting/petty-cash/vouchers/${expVoucher.id}/reverse`, {
      reason: 'Posted to wrong fund',
    }).expect(200);
    expect(await accBalance(c, supplies)).toBe(0n);
    await agrees(c);
  });
});
