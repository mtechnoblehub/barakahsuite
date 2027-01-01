import { describe, expect, it } from 'vitest';
import { defaultRolePermissions } from '@barakah/contracts';
import { SchedulesService } from '../src/accounting/schedules.service.js';
import { TaxCalendarService, taxReminder } from '../src/accounting/tax-calendar.service.js';
import { DbService } from '../src/db/db.service.js';
import {
  accBalance,
  accountId,
  agrees,
  balance,
  bill,
  company,
  type Co,
  invoice,
  member,
  P,
  postJournal,
  supplier,
  TODAY,
  YEAR,
} from './framework-helpers.js';

// Phase 25: schedules that post by themselves, are changed or ended early; petty cash counts; tax checks and reminders;
// the list of what could not be posted; and roles for an auditor and a Shariah reviewer.

const daysFrom = (n: number) =>
  new Date(Date.parse(TODAY) + n * 86_400_000).toISOString().slice(0, 10);
const errorCode = (r: { body: { error?: { code?: string }; code?: string } }) =>
  r.body.error?.code ?? r.body.code;

async function fund(c: Co) {
  const bank = await accountId(c, `code = '1103'`);
  const capital = await accountId(c, `code = '3101'`);
  await postJournal(c, {
    date: TODAY,
    memo: 'Owner capital',
    type: 'J26',
    lines: [
      { accountId: bank, debit: '100000000' },
      { accountId: capital, credit: '100000000' },
    ],
  });
  return bank;
}
async function prepaid(c: Co, over: object = {}) {
  const asset = await accountId(c, `code = '1401'`);
  const cost = await accountId(c, `code = '6201'`);
  const s = (
    await P.post(c.token, '/accounting/schedules', {
      kind: 'prepayment',
      title: 'Office rent',
      balanceAccountId: asset,
      recognitionAccountId: cost,
      totalKobo: '1200000',
      startDate: TODAY,
      periods: 12,
      postInitial: true,
      ...over,
    }).expect(201)
  ).body;
  return { s, asset, cost };
}

describe('schedules', () => {
  it('posts what is due by itself only where someone allowed it', async () => {
    const c = await company('Auto');
    await fund(c);
    const { s, cost } = await prepaid(c);
    const job = P.app.get(SchedulesService);
    expect((await job.postDueByItself(c.id)).posted).toBe(0);

    const clerk = await member(c, 'sales');
    await P.post(clerk, `/accounting/schedules/${s.id}/auto`, { allow: true }).expect(403);
    const on = await P.post(c.token, `/accounting/schedules/${s.id}/auto`, { allow: true });
    expect(on.body.postsItself).toBe(true);
    expect(await job.postDueByItself(c.id)).toEqual({ posted: 1, failed: 0 });
    expect(await job.postDueByItself(c.id)).toEqual({ posted: 0, failed: 0 });
    expect(await accBalance(c, cost)).toBe(100_000n);
    await agrees(c);
  });

  it('keeps what could not be posted until it is put right', async () => {
    const c = await company('Stuck');
    await fund(c);
    const { s, cost } = await prepaid(c, { postByItself: true });
    const shut = (on: boolean) =>
      P.asBusiness(c.id, (tx) =>
        tx.query(`UPDATE accounts SET is_active=$2 WHERE id=$1`, [cost, on]),
      );
    await shut(false);
    const job = P.app.get(SchedulesService);
    expect(await job.postDueByItself(c.id)).toEqual({ posted: 0, failed: 1 });
    expect(await job.postDueByItself(c.id)).toEqual({ posted: 0, failed: 1 });
    const list = async () =>
      (await P.get(c.token, '/accounting/posting-exceptions').expect(200)).body;
    const { exceptions, people } = await list();
    expect(exceptions).toHaveLength(1);
    expect(exceptions[0]).toMatchObject({
      source: 'schedule_line',
      status: 'open',
      tries: 2,
      amountKobo: '100000',
    });
    const x = exceptions[0].id;
    await P.post(c.token, `/accounting/posting-exceptions/${x}/assign`, {
      ownerId: people[0].id,
    }).expect(200);
    expect((await P.post(c.token, `/accounting/posting-exceptions/${x}/retry`)).status).not.toBe(
      200,
    );
    expect((await list()).exceptions[0]).toMatchObject({ tries: 3, ownerId: people[0].id });
    await shut(true);
    await P.post(c.token, `/accounting/posting-exceptions/${x}/retry`).expect(200);
    expect((await list()).exceptions[0].status).toBe('resolved');
    expect(await accBalance(c, cost)).toBe(100_000n);
    await P.post(c.token, `/accounting/posting-exceptions/${x}/dismiss`, {
      note: 'No longer needed',
    }).expect(409);
    expect(s.id).toBeTruthy();
  });

  it('ends early: money back, the rest is cost now, and the end can be undone', async () => {
    const c = await company('Ended');
    const bank = await fund(c);
    const { s, asset, cost } = await prepaid(c);
    await P.post(c.token, `/accounting/schedules/${s.id}/lines/${s.lines[0].id}/post`).expect(200);
    const before = await accBalance(c, bank);
    const cancel = (refundKobo: string) =>
      P.post(c.token, `/accounting/schedules/${s.id}/cancel`, {
        date: TODAY,
        reason: 'We moved out',
        refundKobo,
      });
    expect(errorCode(await cancel('1100001').expect(422))).toBe('MORE_THAN_LEFT');
    const done = (await cancel('800000').expect(200)).body;
    expect(done.status).toBe('cancelled');
    expect(done.lines.filter((l: { status: string }) => l.status === 'pending')).toEqual([]);
    expect(await accBalance(c, asset)).toBe(0n);
    expect(await accBalance(c, cost)).toBe(400_000n);
    expect((await accBalance(c, bank)) - before).toBe(800_000n);
    await cancel('0').expect(409);

    const entry = await P.asBusiness(
      c.id,
      async (tx) =>
        (await tx.query(`SELECT cancel_entry_id FROM accounting_schedules WHERE id=$1`, [s.id]))
          .rows[0].cancel_entry_id as string,
    );
    await P.post(c.token, `/accounting/journal-entries/${entry}/reverse`, {
      reason: 'Ended by mistake',
    }).expect(201);
    const back = (await P.get(c.token, '/accounting/schedules').expect(200)).body.schedules[0];
    expect(back.status).toBe('active');
    expect(back.lines.filter((l: { status: string }) => l.status === 'pending')).toHaveLength(11);
    expect(await accBalance(c, asset)).toBe(1_100_000n);
    await agrees(c);
  });

  it('spreads what is left over new months, a reversed period included', async () => {
    const c = await company('Changed');
    await fund(c);
    const { s, asset } = await prepaid(c, { startDate: daysFrom(-40), initialDate: TODAY });
    const line = `/accounting/schedules/${s.id}/lines/${s.lines[0].id}`;
    if (s.lines[0].dueDate.slice(0, 4) === YEAR) {
      await P.post(c.token, `${line}/post`).expect(200);
      await P.post(c.token, `${line}/reverse`, { reason: 'Wrong month' }).expect(200);
    }
    const change = (over: object) =>
      P.post(c.token, `/accounting/schedules/${s.id}/change`, {
        startDate: TODAY,
        periods: 5,
        reason: 'Shorter lease',
        ...over,
      });
    expect(errorCode(await change({ totalKobo: '900000' }).expect(409))).toBe('TOTAL_IS_PAID');
    const now = (await change({}).expect(200)).body;
    const pending = now.lines.filter((l: { status: string }) => l.status === 'pending');
    expect(pending.map((l: { amountKobo: string }) => l.amountKobo)).toEqual(
      Array(5).fill('240000'),
    );
    await P.post(c.token, '/accounting/schedules/run-due', { upTo: TODAY }).expect(200);
    expect(await accBalance(c, asset)).toBe(960_000n);
    await agrees(c);
  });
});

describe('petty cash counts', () => {
  it('posts a shortage as a cost and holds a surplus until it is explained', async () => {
    const c = await company('Petty');
    await fund(c);
    const f = (
      await P.post(c.token, '/accounting/petty-cash/funds', {
        name: 'Front desk',
        floatLimitKobo: '10000000',
      }).expect(201)
    ).body;
    await P.post(c.token, `/accounting/petty-cash/funds/${f.id}/vouchers`, {
      kind: 'fund',
      date: TODAY,
      description: 'First float',
      amountKobo: '5000000',
    }).expect(201);
    const count = (countedKobo: string, note?: string, token = c.token) =>
      P.post(token, `/accounting/petty-cash/funds/${f.id}/count`, {
        countedKobo,
        ...(note ? { note } : {}),
      });
    expect(errorCode(await count('4900000').expect(422))).toBe('NOTE_REQUIRED');
    await count('5000000').expect(201);
    await count('4900000', 'A receipt is missing').expect(201);
    expect(await balance(c, 'CASH_VARIANCE')).toBe(100_000n);
    await count('4950000', 'Found in the drawer').expect(201);
    expect(await balance(c, 'UNIDENTIFIED_RECEIPTS')).toBe(-50_000n);
    await agrees(c);

    const book = (await P.get(c.token, '/accounting/petty-cash').expect(200)).body;
    expect(book.counts.map((x: { differenceKobo: string }) => x.differenceKobo)).toEqual([
      '50000',
      '-100000',
      '0',
    ]);
    expect(book.funds[0].balanceKobo).toBe('4950000');
    const income = await accountId(
      c,
      `type = 'income' AND is_active AND NOT is_control AND subtype IS DISTINCT FROM 'header'`,
    );
    const path = `/accounting/petty-cash/counts/${book.counts[0].id}/surplus`;
    await P.post(c.token, path, { accountId: income, note: 'Small sale' }).expect(200);
    await P.post(c.token, path, { accountId: income, note: 'Small sale' }).expect(409);
    expect(await balance(c, 'UNIDENTIFIED_RECEIPTS')).toBe(0n);
    await agrees(c);

    // with someone else to ask, a difference waits for them
    const second = await member(c, 'accountant');
    const asked = (await count('4000000', 'Counted twice', second).expect(201)).body;
    expect(asked.requestId).toBeTruthy();
    expect(await balance(c, 'CASH_VARIANCE')).toBe(100_000n);
    expect(errorCode(await count('4000000', 'Again').expect(409))).toBe('COUNT_WAITING');
    await P.post(c.token, `/accounting/posting-requests/${asked.requestId}/decide`, {
      decision: 'approved',
    }).expect(200);
    expect(await balance(c, 'CASH_VARIANCE')).toBe(1_050_000n);
    await agrees(c);
  });
});

describe('taxes', () => {
  it('sets each tax account beside the documents behind it', async () => {
    const c = await company('Taxed');
    const bank = await fund(c);
    await invoice(c, {
      lines: [{ description: 'Goods', quantity: '1', unitPrice: '10000000', taxRateBp: 750 }],
    });
    await bill(c, await supplier(c), {
      accountId: await accountId(c, `code = '6201'`),
      unitPrice: '4000000',
      taxRateBp: 750,
    });
    await P.post(c.token, '/accounting/tax-payments', {
      tax: 'vat',
      date: TODAY,
      amount: '100000',
      credits: { VAT_INPUT: '300000' },
      method: 'bank_transfer',
    }).expect(201);
    const checks = async () =>
      Object.fromEntries(
        (await P.get(c.token, '/accounting/control-checks').expect(200)).body.checks.map(
          (x: { key: string }) => [x.key, x],
        ),
      );
    let k = await checks();
    expect(k.tax_vat).toMatchObject({ ledger: '350000', records: '350000', agrees: true });
    // a correction by journal is known, so it is not a difference
    await postJournal(c, {
      date: TODAY,
      memo: 'VAT correction',
      type: 'J01',
      lines: [
        {
          accountId: await accountId(
            c,
            `id = (SELECT account_id FROM account_mappings WHERE key='VAT_OUTPUT')`,
          ),
          debit: '50000',
        },
        { accountId: bank, credit: '50000' },
      ],
    });
    k = await checks();
    expect(k.tax_vat).toMatchObject({ ledger: '300000', agrees: true });
    // a record that no longer says what was posted is a difference
    await P.asBusiness(c.id, (tx) =>
      tx.query(`UPDATE tax_payments SET amount = amount + 100, settled = settled + 100`),
    );
    expect((await checks()).tax_vat).toMatchObject({ difference: '100', agrees: false });
  });

  it('reminds once at each stage, only while something is owed', async () => {
    expect([15, 14, 4, 3, 1, 0, -1, -7, -8].map(taxReminder)).toEqual([
      null,
      'due_14',
      'due_14',
      'due_3',
      'due_3',
      'due_today',
      'overdue',
      'overdue',
      null,
    ]);
    const c = await company('Reminded');
    await fund(c);
    const view = (await P.get(c.token, '/accounting/tax-calendar').expect(200)).body.taxes;
    expect(view.every((t: { isActive: boolean }) => !t.isActive)).toBe(true);
    await P.http
      .put('/accounting/tax-calendar')
      .set({ Authorization: `Bearer ${c.token}` })
      .send({ tax: 'vat', dueDay: Number(TODAY.slice(8)), monthsAfter: 0, isActive: true })
      .expect(200);
    const svc = P.app.get(TaxCalendarService);
    const remind = () =>
      P.app.get(DbService).forTenant(c.id, (tx) => svc.remindIn(tx, c.id, TODAY));
    expect(await remind()).toBe(0);
    await invoice(c, {
      lines: [{ description: 'Goods', quantity: '1', unitPrice: '1000000', taxRateBp: 750 }],
    });
    expect(await remind()).toBe(1);
    expect(await remind()).toBe(0);
    const told = await P.asBusiness(
      c.id,
      async (tx) =>
        (await tx.query(`SELECT title FROM notifications WHERE title LIKE '%VAT%'`)).rows,
    );
    expect(told).toHaveLength(1);
    expect(told[0].title).toBe(`Due today: VAT for ${TODAY.slice(0, 7)}`);
  });
});

describe('reviewer roles', () => {
  it('lets an auditor read the books and change nothing', async () => {
    const c = await company('Audited');
    const auditor = await member(c, 'auditor');
    for (const path of [
      '/accounting/journal-entries',
      '/accounting/schedules',
      '/accounting/control-checks',
    ])
      await P.get(auditor, path).expect(200);
    await P.post(auditor, '/accounting/contacts', { name: 'Someone' }).expect(403);
    await P.post(auditor, '/accounting/schedules/run-due', {}).expect(403);
    expect(
      defaultRolePermissions('auditor').filter(
        (p) => /:(create|edit|delete|approve)$/.test(p) && !p.startsWith('hr:self:'),
      ),
    ).toEqual([]);
  });
  it('lets a Shariah reviewer into the Islamic records only', async () => {
    const c = await company('Reviewed');
    const reviewer = await member(c, 'shariah_reviewer');
    await P.get(reviewer, '/accounting/journal-entries').expect(403);
    expect(
      defaultRolePermissions('shariah_reviewer').filter(
        (p) => !/^(islamic|hr:self|dashboard)/.test(p) || /islamic.*:(create|edit|delete)$/.test(p),
      ),
    ).toEqual([]);
  });
});
