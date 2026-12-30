import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { type Co, company, invoice, member, P, TODAY } from './framework-helpers.js';

// Records from before phase 1 that the books missed. Today's code cannot make them, so they are put back as they were.
const gaps = async (c: Co) =>
  (await P.get(c.token, '/accounting/old-gaps').expect(200)).body as {
    total: number;
    gaps: Array<{ kind: string; reference: string; amount: string }>;
  };
const sql = (c: Co, text: string, values: unknown[] = []) =>
  P.asBusiness(c.id, async (tx) => (await tx.query(text, values)).rows);
const entries = async (c: Co) =>
  (await sql(c, `SELECT count(*)::int AS n FROM journal_entries`))[0].n as number;

async function returned(c: Co, trackStock: boolean) {
  const itemId = (
    await P.post(c.token, '/accounting/items', {
      name: `Rice ${randomUUID().slice(0, 6)}`,
      unitPrice: '500000',
      costPrice: '300000',
      taxRateBp: 0,
      trackStock,
    }).expect(201)
  ).body.id as string;
  if (trackStock)
    await sql(
      c,
      `UPDATE tenant_settings SET negative_stock_policy='allow'`, // sold before the stock is counted in
    );
  const line = { description: 'Rice', itemId, quantity: '2', unitPrice: '500000', taxRateBp: 0 };
  const inv = await invoice(c, { lines: [line] });
  const cn = (
    await P.post(c.token, '/accounting/credit-notes', {
      invoiceId: inv.id,
      issueDate: TODAY,
      reason: 'Returned',
      lines: [{ ...line, returned: true }],
    }).expect(201)
  ).body;
  const done = (await P.post(c.token, `/accounting/credit-notes/${cn.id}/issue`).expect(200)).body;
  return { inv, cn: done as { id: string; number: string } };
}
/** The credit note's entry as it used to be: the sale undone, the cost of the goods not. */
const forgetCost = (c: Co, creditId: string, invoiceId: string) =>
  sql(
    c,
    `UPDATE credit_notes SET entry_id = (SELECT entry_id FROM sales_invoices WHERE id=$2) WHERE id=$1`,
    [creditId, invoiceId],
  );

describe('old records the books missed', () => {
  it('lists goods returned without their cost, and nothing that is right', async () => {
    const c = await company('Old returns');
    const r = await returned(c, false);
    expect(await gaps(c)).toEqual({ gaps: [], total: 0 });
    await forgetCost(c, r.cn.id, r.inv.id);
    const before = await entries(c);
    expect((await gaps(c)).gaps).toEqual([
      expect.objectContaining({
        kind: 'returned_goods',
        reference: r.cn.number,
        amount: '600000',
      }),
    ]);
    // it only looks
    expect(await entries(c)).toBe(before);
    expect(await gaps(await company('Someone else'))).toEqual({ gaps: [], total: 0 });
    await P.get(await member(c, 'staff'), '/accounting/old-gaps').expect(403);
  });

  it('uses the stock record for goods that are counted', async () => {
    const c = await company('Counted returns');
    const r = await returned(c, true);
    expect((await gaps(c)).total).toBe(0);
    await forgetCost(c, r.cn.id, r.inv.id);
    const [m] = await sql(
      c,
      `SELECT SUM(value)::text AS v FROM stock_movements WHERE source_id=$1 AND kind='sale_return'`,
      [r.cn.id],
    );
    expect(m.v).not.toBe('0');
    expect((await gaps(c)).gaps.map((g) => g.amount)).toEqual([m.v]);
  });

  it('lists Islamic finance records saved without an entry, but not those left out on purpose', async () => {
    const c = await company('Old funds');
    await sql(
      c,
      `INSERT INTO purification_entries (id, tenant_id, direction, amount_kobo, entry_date, source_or_recipient, notes)
       VALUES ($1,$2,'inflow',5000,$3,'Bank interest','Old')`,
      [randomUUID(), c.id, TODAY],
    );
    await P.post(c.token, '/islamic/funds', {
      code: 'OLD',
      name: 'Old Sadaqah',
      fundType: 'sadaqah',
      purpose: 'For the test',
    }).expect(201);
    const [fund] = await sql(c, `SELECT id FROM islamic_funds LIMIT 1`);
    const give = (ref: string, method: string, amount: number) =>
      sql(
        c,
        `INSERT INTO islamic_donations (id, tenant_id, receipt_no, fund_id, amount_kobo, donation_date, method, donation_kind)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [
          randomUUID(),
          c.id,
          ref,
          fund.id,
          amount,
          TODAY,
          method,
          method === 'in_kind' ? 'other' : 'money',
        ],
      );
    await sql(c, `UPDATE islamic_funds SET posting='shared'`);
    await give('DON-1', 'bank_transfer', 7000);
    await give('DON-2', 'in_kind', 9000);
    expect((await gaps(c)).gaps.map((g) => [g.kind, g.reference, g.amount])).toEqual([
      ['donation', 'DON-1', '7000'],
      ['purification', 'Bank interest', '5000'],
    ]);
    // once a fund has its own accounts, everything it held has been brought in
    await sql(c, `UPDATE islamic_funds SET posting='dedicated'`);
    expect((await gaps(c)).gaps.map((g) => g.kind)).toEqual(['purification']);
  });

  it('lists an old loan until it is brought into the books, and then neither it nor its repayments', async () => {
    const c = await company('Old loans');
    const loan = randomUUID();
    const who = (
      await P.post(c.token, '/islamic/beneficiaries', { name: 'Musa', category: 'faqir' }).expect(
        201,
      )
    ).body.id as string;
    await sql(
      c,
      `INSERT INTO qard_hasan_loans (id, tenant_id, loan_no, principal_kobo, repaid_kobo, tenure_months, disbursed_date, first_due_date, purpose, beneficiary_id, employee_id)
       SELECT $1,$2,'QH-OLD',50000,10000,5,$3::date,$3::date,'Old',$4::uuid,NULL`,
      [loan, c.id, TODAY, who],
    );
    await sql(
      c,
      `INSERT INTO qard_hasan_repayments (tenant_id, loan_id, amount_kobo, paid_date, method) VALUES ($1,$2,10000,$3,'cash')`,
      [c.id, loan, TODAY],
    );
    expect((await gaps(c)).gaps).toEqual([
      expect.objectContaining({ kind: 'qard_loan', reference: 'QH-OLD', amount: '40000' }),
    ]);
    await P.post(c.token, `/islamic/qard-hasan/${loan}/into-books`, { date: TODAY }).expect(200);
    expect((await gaps(c)).total).toBe(0);
  });
});
