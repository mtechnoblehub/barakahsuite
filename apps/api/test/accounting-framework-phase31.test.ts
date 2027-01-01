import { describe, expect, it } from 'vitest';
import { insertAccounts, insertMappings } from '../src/platform/provisioning/chart-setup.js';
import { CLASSIC_CHART, CLASSIC_MAPPINGS } from '../src/platform/provisioning/classic-chart.js';
import {
  agrees,
  type Co,
  company,
  P,
  postJournal,
  stockItem,
  TODAY,
  trial,
  YEAR,
} from './framework-helpers.js';

// A business still on its old chart uses the newer features without adding accounts first, and can move to the new
// chart afterwards with every balance as it was.

/** A business as it was before the framework: the classic chart, nothing else changed. */
async function classic(name: string): Promise<Co> {
  const c = await company(name);
  await P.asBusiness(c.id, async (tx) => {
    const t = tx as unknown as Parameters<typeof insertAccounts>[0];
    await tx.query(`DELETE FROM account_mappings`);
    await tx.query(`UPDATE accounts SET code = 'x' || code`);
    await insertAccounts(t, c.id, CLASSIC_CHART);
    await insertMappings(t, c.id, CLASSIC_MAPPINGS);
    await tx.query(
      `UPDATE bank_accounts SET ledger_account_id = (SELECT id FROM accounts WHERE code='1110')`,
    );
    await tx.query(`UPDATE accounts SET parent_id = NULL WHERE code LIKE 'x%'`);
    await tx.query(`DELETE FROM accounts WHERE code LIKE 'x%'`);
    await tx.query(`UPDATE tenant_settings SET chart_version = 'classic'`);
  });
  return c;
}
interface Acc {
  id: string;
  code: string;
  name: string;
  framework_code: string | null;
  net: string;
}
const accounts = (c: Co): Promise<Acc[]> =>
  P.asBusiness(
    c.id,
    async (tx) =>
      (
        await tx.query(
          `SELECT a.id, a.code, a.name, a.framework_code, COALESCE(SUM(l.debit - l.credit), 0)::text AS net
             FROM accounts a LEFT JOIN journal_lines l ON l.account_id = a.id GROUP BY a.id ORDER BY a.code`,
        )
      ).rows as Acc[],
  );
const coded = async (c: Co, code: string) => (await accounts(c)).find((a) => a.code === code)!;
const standing = async (c: Co, code: string) =>
  (await accounts(c)).filter((a) => a.framework_code === code);
const capital = async (c: Co) =>
  postJournal(c, {
    date: TODAY,
    memo: 'Capital',
    type: 'J26',
    lines: [
      { accountId: (await coded(c, '1110')).id, debit: '90000000' },
      { accountId: (await coded(c, '3100')).id, credit: '90000000' },
    ],
  });
const lease = (c: Co, title = 'Shop') =>
  P.post(c.token, '/accounting/management/leases', {
    title,
    lessorName: 'Landlord',
    commencementDate: TODAY,
    termMonths: 12,
    initialValueKobo: '1200000',
    monthlyPaymentKobo: '100000',
  });
const undo = async (c: Co, source: string) => {
  const id = await P.asBusiness(
    c.id,
    async (tx) =>
      (
        await tx.query(
          `SELECT id FROM journal_entries WHERE source_type = $1 ORDER BY entry_no DESC LIMIT 1`,
          [source],
        )
      ).rows[0].id as string,
  );
  const r = await P.post(c.token, `/accounting/journal-entries/${id}/reverse`, {
    reason: 'Entered by mistake',
  });
  expect(r.body).toMatchObject({ reversalEntryId: expect.any(String) });
};

describe('a business on its old chart', () => {
  it('records leases, valuations, projects, production, development and tax, then moves', async () => {
    const c = await classic('P31-All');
    await capital(c);

    await lease(c).expect(201);
    const leaseId = (await P.get(c.token, '/accounting/management').expect(200)).body.leases[0].id;
    const pay = () =>
      P.post(c.token, `/accounting/management/leases/${leaseId}/payments`, {
        date: TODAY,
        principalKobo: '100000',
        costKobo: '10000',
      });
    await pay().expect(201);

    const cats = (await P.get(c.token, '/assets/categories').expect(200)).body.categories;
    const made = (
      await P.post(c.token, '/assets', {
        code: 'FA-1',
        name: 'Van',
        categoryId: cats.find((x: { code: string }) => x.code === 'IT').id,
        purchaseDate: TODAY,
        purchaseCost: '3600000',
        residualValue: '0',
        usefulLifeMonths: 36,
        postCapitalisation: true,
      }).expect(201)
    ).body;
    const value = (kind: string, amountKobo: string) =>
      P.post(c.token, '/accounting/management/revaluations', {
        kind,
        assetId: made.asset?.id ?? made.id,
        date: TODAY,
        amountKobo,
        valuer: 'Valuer',
        basis: 'Market price',
      });
    await value('revaluation_up', '1400000').expect(201);
    await P.post(c.token, '/assets/depreciation-runs', {
      periodYear: Number(YEAR),
      periodMonth: Number(TODAY.slice(5, 7)),
    }).expect(200);
    await value('impairment', '800000').expect(201);
    await undo(c, 'asset_impairment');
    await value('impairment', '800000').expect(201);

    const project = (
      await P.post(c.token, '/accounting/management/cwip', {
        title: 'Store',
        targetAccountId: (await coded(c, '1600')).id,
      }).expect(201)
    ).body;
    await P.post(c.token, `/accounting/management/cwip/${project.id}/spend`, {
      date: TODAY,
      amountKobo: '500000',
      description: 'Blocks',
    }).expect(201);

    const [raw, pack] = [await stockItem(c, 'Dates'), await stockItem(c, 'Packs')];
    await P.post(c.token, '/inventory/stock-entries', {
      kind: 'opening',
      entryDate: TODAY,
      contraAccountId: (await coded(c, '3100')).id,
      lines: [{ itemId: raw, quantity: '100', unitCost: '50000' }],
    }).expect(201);
    const batch = (
      await P.post(c.token, '/accounting/v2-extras/production', {
        productItemId: pack,
        date: TODAY,
        materials: [{ itemId: raw, quantity: '60' }],
      }).expect(201)
    ).body;
    await P.post(c.token, `/accounting/v2-extras/production/${batch.id}/overhead`, {
      date: TODAY,
      amountKobo: '1000000',
      description: 'Labour',
    }).expect(201);
    await P.post(c.token, `/accounting/v2-extras/production/${batch.id}/complete`, {
      date: TODAY,
      abnormalWasteKobo: '500000',
      finishedQuantity: '110',
    }).expect(200);

    const dev = (
      await P.post(c.token, '/accounting/v2-extras/intangibles', {
        title: 'App',
        phase: 'development',
        criteriaMet: true,
        criteriaEvidence: 'Board paper on the plan',
        usefulLifeMonths: 36,
      }).expect(201)
    ).body;
    await P.post(c.token, `/accounting/v2-extras/intangibles/${dev.id}/spend`, {
      date: TODAY,
      amountKobo: '700000',
      description: 'Engineers',
    }).expect(201);

    for (const [taxType, rateBp] of [
      ['cit', 3000],
      ['development_levy', 400],
    ]) {
      const f = (
        await P.post(c.token, '/accounting/tax-compliance/filings', {
          taxType,
          periodLabel: `FY${YEAR}`,
          periodStart: `${YEAR}-01-01`,
          periodEnd: `${YEAR}-12-31`,
          dueDate: `${Number(YEAR) + 1}-06-30`,
          accountingProfitKobo: '10000000',
          taxAdjustmentsKobo: '2000000',
          rateBp,
        }).expect(201)
      ).body;
      await P.post(c.token, `/accounting/tax-compliance/filings/${f.id}/accrue`, {
        date: TODAY,
      }).expect(200);
    }
    await P.post(c.token, '/accounting/tax-compliance/deferred-tax', {
      asOfDate: TODAY,
      title: 'Equipment',
      category: 'ppe',
      basisType: 'asset',
      carryingAmountKobo: '100000000',
      taxBaseKobo: '60000000',
      rateBp: 3000,
      postToLedger: true,
    }).expect(201);

    const fund = (
      await P.post(c.token, '/accounting/petty-cash/funds', {
        name: 'Front desk',
        floatLimitKobo: '10000000',
      }).expect(201)
    ).body;
    await P.post(c.token, `/accounting/petty-cash/funds/${fund.id}/vouchers`, {
      kind: 'fund',
      date: TODAY,
      description: 'First float',
      amountKobo: '5000000',
    }).expect(201);
    await agrees(c);

    const before = await trial(c);
    const was = (await accounts(c)).filter((a) => a.framework_code);
    expect(was.length).toBeGreaterThan(8);
    expect(new Set(was.map((a) => a.framework_code)).size).toBe(was.length);

    await P.post(c.token, '/accounting/chart/framework-move').expect(200);
    expect(await trial(c)).toEqual(before);
    const now = await accounts(c);
    for (const a of was) expect(now.find((x) => x.id === a.id)!.code).toBe(a.framework_code);
    expect(now.every((a) => a.framework_code === null)).toBe(true);

    // what comes next goes to the same accounts
    const owed = now.find((a) => a.code === '2303')!;
    await pay().expect(201);
    const later = await accounts(c);
    expect(BigInt(later.find((a) => a.id === owed.id)!.net) - BigInt(owed.net)).toBe(100_000n);
    expect(later.length).toBe(now.length);
    await undo(c, 'lease_payment');
    await agrees(c);
  });

  it('makes each account once, also when two people are first at the same time', async () => {
    const c = await classic('P31-Twice');
    await capital(c);
    const both = await Promise.all([lease(c, 'Shop'), lease(c, 'Store')]);
    expect(both.map((r) => r.status)).toEqual([201, 201]);
    expect(await standing(c, '2303')).toHaveLength(1);
    expect((await standing(c, '2303'))[0]!.net).toBe('-2400000');
    await undo(c, 'lease_recognition');
    expect((await standing(c, '2303'))[0]!.net).toBe('-1200000');
    await agrees(c);
  });

  it('leaves an account of its own alone when the number is taken', async () => {
    const c = await classic('P31-Taken');
    await capital(c);
    const own = await P.asBusiness(
      c.id,
      async (tx) =>
        (
          await tx.query(
            `INSERT INTO accounts (id, tenant_id, code, name, type, subtype)
             VALUES (gen_random_uuid(), $1, '2303', 'Loan from Musa', 'liability', 'current_liability') RETURNING id`,
            [c.id],
          )
        ).rows[0].id as string,
    );
    await lease(c).expect(201);
    const [made] = await standing(c, '2303');
    expect(made!.net).toBe('-1200000');
    expect(made!.id).not.toBe(own);
    expect((await accounts(c)).find((a) => a.id === own)).toMatchObject({
      name: 'Loan from Musa',
      net: '0',
      framework_code: null,
    });
    await P.post(c.token, '/accounting/chart/framework-move').expect(200);
    const after = await accounts(c);
    expect(after.find((a) => a.id === made!.id)!.code).toBe('2303');
    expect(after.find((a) => a.id === own)!.name).toBe('Loan from Musa');
    await agrees(c);
  });

  it('uses the account someone added by hand', async () => {
    const c = await classic('P31-Hand');
    await capital(c);
    const name = await P.asBusiness(c.id, async (tx) => {
      const { DEFAULT_CHART } = await import('../src/platform/provisioning/default-chart.js');
      const def = DEFAULT_CHART.find((a) => a.code === '2303')!;
      await tx.query(
        `INSERT INTO accounts (id, tenant_id, code, name, type, subtype) VALUES (gen_random_uuid(), $1, '2303', $2, $3, $4)`,
        [c.id, def.name, def.type, def.subtype],
      );
      return def.name;
    });
    await lease(c).expect(201);
    expect((await accounts(c)).filter((a) => a.name === name)).toHaveLength(1);
    expect((await coded(c, '2303')).net).toBe('-1200000');
    await agrees(c);
  });

  it('has accounts for money on its way between banks and for investors’ money', async () => {
    const c = await classic('P31-Transit');
    await capital(c);
    await P.asBusiness(c.id, (tx) =>
      tx.query(
        `INSERT INTO accounts (id, tenant_id, code, name, type, subtype)
         VALUES (gen_random_uuid(), $1, '1107', 'Cash with Musa', 'asset', 'current_asset')`,
        [c.id],
      ),
    );
    const bank = async (name: string, accountNumber: string) =>
      (
        await P.post(c.token, '/accounting/bank-accounts', {
          name,
          bankName: name,
          accountNumber,
        }).expect(201)
      ).body;
    const [from, to] = [await bank('GTBank', '0123456789'), await bank('Jaiz', '9876543210')];
    const ledger = await P.asBusiness(
      c.id,
      async (tx) =>
        (
          await tx.query(`SELECT ledger_account_id AS id FROM bank_accounts WHERE id = $1`, [
            from.id,
          ])
        ).rows[0].id as string,
    );
    await postJournal(c, {
      date: TODAY,
      memo: 'Capital',
      type: 'J26',
      lines: [
        { accountId: ledger, debit: '5000000' },
        { accountId: (await coded(c, '3100')).id, credit: '5000000' },
      ],
    });
    await P.post(c.token, '/accounting/treasury/transit-transfers', {
      sourceBankId: from.id,
      destinationBankId: to.id,
      date: TODAY,
      amountKobo: '4000000',
      reference: 'TRF-001',
    }).expect(201);
    expect(await standing(c, '1107')).toMatchObject([{ code: '1107.01', net: '4000000' }]);
    expect((await coded(c, '1107')).net).toBe('0');

    await P.http
      .patch('/org/settings')
      .set({ Authorization: `Bearer ${c.token}` })
      .send({ entityProfile: 'regulated_fi', accountingFramework: 'aaoifi' })
      .expect(204);
    const investor = (
      await P.post(c.token, '/islamic/institutional/quasi-equity', {
        investorName: 'Endowment',
        mandate: 'unrestricted',
        profitShareBp: 7000,
        shariahRef: 'SB-01',
      }).expect(201)
    ).body;
    await P.post(c.token, `/islamic/institutional/quasi-equity/${investor.id}/movements`, {
      kind: 'subscription',
      date: TODAY,
      amountKobo: '50000000',
    }).expect(201);
    expect(await standing(c, '3601')).toMatchObject([{ net: '-50000000' }]);
    await agrees(c);

    const before = await trial(c);
    await P.post(c.token, '/accounting/chart/framework-move').expect(200);
    expect(await trial(c)).toEqual(before);
    expect((await coded(c, '1107')).net).toBe('4000000');
    expect((await coded(c, '3601')).net).toBe('-50000000');
    await agrees(c);
  });
});
