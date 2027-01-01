import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { leaseValue } from '@barakah/contracts';
import { gratuityEarned, leaveEarned } from '../src/payroll/employee-benefits.service.js';
import {
  accBalance,
  accountId,
  agrees,
  balance,
  company,
  type Co,
  member,
  P,
  stockItem,
  TODAY,
} from './framework-helpers.js';

// Phase 27: leases worked out from their payments, changed and ended early; stock written down; parts of an asset; and
// leave and gratuity earned by staff.

const errorCode = (r: { body: { error?: { code?: string }; code?: string } }) =>
  r.body.error?.code ?? r.body.code;
const reverse = (c: Co, entryId: string) =>
  P.post(c.token, `/accounting/journal-entries/${entryId}/reverse`, { reason: 'For the test' });

describe('leases', () => {
  const M = '/accounting/management/leases';
  async function lease(c: Co, over: object = {}) {
    const r = await P.post(c.token, M, {
      title: 'Shop on Zoo Road',
      lessorName: 'Alhaji Sani',
      commencementDate: TODAY,
      termMonths: 12,
      monthlyPaymentKobo: '10000000',
      annualRateBp: 1200,
      ...over,
    }).expect(201);
    return r.body as { id: string; initialEntryId: string };
  }
  const plan = async (c: Co, id: string) =>
    (await P.get(c.token, `${M}/${id}/schedule`).expect(200)).body;

  it('is worth its payments at the rate given, and shows how each is split', async () => {
    const c = await company('Lease');
    const value = leaseValue({
      paymentKobo: 10_000_000n,
      months: 12,
      annualRateBp: 1200,
      paidIn: 'arrears',
    });
    const l = await lease(c);
    expect(await balance(c, 'RIGHT_OF_USE')).toBe(value);
    const s = await plan(c, l.id);
    expect(s.planned).toHaveLength(12);
    expect(s.planned.at(-1).leftKobo).toBe('0');
    const [first] = s.planned;
    expect(first.costKobo).toBe(((value + 50n) / 100n).toString());
    await P.post(c.token, `${M}/${l.id}/payments`, {
      date: TODAY,
      principalKobo: first.principalKobo,
      costKobo: first.costKobo,
    }).expect(201);
    const next = await plan(c, l.id);
    expect(next.planned).toHaveLength(11);
    expect(next.planned[0]).toEqual(s.planned[1]);
    await P.post(c.token, M, {
      title: 'No value',
      lessorName: 'Nobody',
      commencementDate: TODAY,
      termMonths: 12,
      monthlyPaymentKobo: '10000000',
    }).expect(422);
    await agrees(c);
  });

  it('is measured again when it changes, and put back when the change is undone', async () => {
    const c = await company('Changed');
    const l = await lease(c);
    const before = await balance(c, 'RIGHT_OF_USE');
    const change = (body: object) =>
      P.post(c.token, `${M}/${l.id}/change`, {
        date: TODAY,
        monthsLeft: 24,
        monthlyPaymentKobo: '10000000',
        reason: 'Extended for a year',
        ...body,
      });
    const up = (await change({}).expect(201)).body;
    const value = leaseValue({
      paymentKobo: 10_000_000n,
      months: 24,
      annualRateBp: 1200,
      paidIn: 'arrears',
    });
    expect(await balance(c, 'RIGHT_OF_USE')).toBe(value);
    expect(up.carryingLiabilityKobo).toBe(value.toString());
    expect((await plan(c, l.id)).planned).toHaveLength(24);
    await agrees(c);

    await P.post(c.token, `${M}/${l.id}/depreciation`, { date: TODAY, amountKobo: '1000' }).expect(
      201,
    );
    await reverse(c, up.entryId).expect(409);
    const events = (await plan(c, l.id)).past;
    await reverse(c, events.at(-1).entryId).expect(201);
    await reverse(c, up.entryId).expect(201);
    expect(await balance(c, 'RIGHT_OF_USE')).toBe(before);
    expect((await plan(c, l.id)).planned).toHaveLength(12);
    await agrees(c);

    const down = await change({ monthsLeft: 6, valueKobo: '50000000' }).expect(201);
    expect(down.body.carryingLiabilityKobo).toBe('50000000');
    expect(await balance(c, 'RIGHT_OF_USE')).toBe(50_000_000n);
    await agrees(c);
  });

  it('ends early: nothing is left of it, and what is over is a gain or a loss', async () => {
    const c = await company('Ended');
    const l = await lease(c, { annualRateBp: undefined, initialValueKobo: '120000000' });
    await P.post(c.token, `${M}/${l.id}/depreciation`, {
      date: TODAY,
      amountKobo: '20000000',
    }).expect(201);
    const end = (
      await P.post(c.token, `${M}/${l.id}/end`, {
        date: TODAY,
        paymentKobo: '5000000',
        reason: 'We moved out',
      }).expect(201)
    ).body;
    expect(end.resultKobo).toBe('15000000');
    expect(await balance(c, 'RIGHT_OF_USE')).toBe(0n);
    expect(await accBalance(c, await accountId(c, `code = '1608'`))).toBe(0n);
    expect(await balance(c, 'ASSET_DISPOSAL_GAIN')).toBe(-15_000_000n);
    await agrees(c);
    expect(
      errorCode(
        await P.post(c.token, `${M}/${l.id}/payments`, { date: TODAY, principalKobo: '1' }),
      ),
    ).toBe('LEASE_ENDED');
    await reverse(c, end.entryId).expect(201);
    expect(await balance(c, 'RIGHT_OF_USE')).toBe(120_000_000n);
    expect((await plan(c, l.id)).planned).toHaveLength(12);
    await agrees(c);
  });
});

describe('stock worth less than it cost', () => {
  it('is written down, and taken back no further than it went down', async () => {
    const c = await company('Stock');
    const item = await stockItem(c, 'Old phones');
    const main = (await P.get(c.token, '/inventory/warehouses').expect(200)).body.warehouses[0].id;
    const capital = await accountId(c, `code = '3101'`);
    const add = (quantity: string) =>
      P.post(c.token, '/inventory/stock-entries', {
        contraAccountId: capital,
        kind: 'receipt',
        entryDate: TODAY,
        warehouseId: main,
        lines: [{ itemId: item, quantity, unitCost: '1000' }],
      });
    const got = await add('10');
    expect(got.status, JSON.stringify(got.body)).toBe(201);
    const review = (unitValueKobo: string) =>
      P.post(c.token, '/inventory/stock-value', {
        itemId: item,
        date: TODAY,
        unitValueKobo,
        reason: 'New model is out',
      });
    const [row] = (await P.get(c.token, '/inventory/stock-value').expect(200)).body.items;
    const unitCost = BigInt(row.costKobo) / 10n;
    expect(errorCode(await review(unitCost.toString()).expect(409))).toBe('NOTHING_TO_CHANGE');
    const down = (await review((unitCost / 2n).toString()).expect(201)).body;
    const half = unitCost * 10n - (unitCost / 2n) * 10n;
    expect(down.writtenDownKobo).toBe(half.toString());
    expect(await balance(c, 'INVENTORY_ALLOWANCE')).toBe(-half);
    expect(await balance(c, 'INVENTORY_WRITE_DOWN')).toBe(half);
    await agrees(c);
    const back = (await review((unitCost * 3n).toString()).expect(201)).body;
    expect(back.writtenDownKobo).toBe('0');
    expect(await balance(c, 'INVENTORY_WRITE_DOWN')).toBe(0n);
    await reverse(c, down.entryId).expect(409);
    await reverse(c, back.entryId).expect(201);
    await reverse(c, down.entryId).expect(201);
    expect(await balance(c, 'INVENTORY_ALLOWANCE')).toBe(0n);
    await P.post(await member(c, 'sales'), '/inventory/stock-value', {}).expect(403);
    await agrees(c);
  });
});

describe('parts of an asset', () => {
  it('split the cost, keep a life of their own, and join back', async () => {
    const c = await company('Parts');
    const cats = (await P.get(c.token, '/assets/categories').expect(200)).body.categories;
    const cat = cats.find((x: { code: string }) => x.code === 'BLDG');
    const a = (
      await P.post(c.token, '/assets', {
        code: 'BLD-1',
        name: 'Office block',
        categoryId: cat.id,
        purchaseDate: TODAY,
        purchaseCost: '24000000',
        residualValue: '0',
        usefulLifeMonths: 240,
        postCapitalisation: true,
      }).expect(201)
    ).body;
    const split = (body: object) =>
      P.post(c.token, `/assets/${a.id}/components`, {
        code: 'LIFT-1',
        name: 'Lift',
        cost: '6000000',
        monthsLeft: 60,
        ...body,
      });
    expect(errorCode(await split({ cost: '24000000' }).expect(422))).toBe('INVALID_COST');
    const whole = (await split({}).expect(201)).body;
    expect(whole.purchaseCost).toBe('18000000');
    expect(whole.components).toMatchObject([{ code: 'LIFT-1', purchaseCost: '6000000' }]);
    await agrees(c);
    expect(
      errorCode(
        await P.post(c.token, `/assets/${a.id}/dispose`, {
          mode: 'written_off',
          disposalDate: TODAY,
          reason: 'Burnt down',
        }).expect(409),
      ),
    ).toBe('HAS_PARTS');
    const part = whole.components[0].id;
    const joined = (await P.post(c.token, `/assets/${a.id}/components/${part}/join`).expect(200))
      .body;
    expect(joined).toMatchObject({ purchaseCost: '24000000', components: [] });

    const again = (await split({}).expect(201)).body.components[0].id;
    await P.post(c.token, '/assets/depreciation-runs', {
      periodYear: Number(TODAY.slice(0, 4)),
      periodMonth: Number(TODAY.slice(5, 7)),
    }).expect(200);
    const lift = (await P.get(c.token, `/assets/${again}`).expect(200)).body;
    expect(lift.accumulatedDepreciation).toBe('100000');
    expect(lift.parent.code).toBe('BLD-1');
    expect((await P.get(c.token, `/assets/${a.id}`)).body.accumulatedDepreciation).toBe('75000');
    await P.post(c.token, `/assets/${a.id}/components/${again}/join`).expect(409);
    await agrees(c);
  });
});

describe('leave and gratuity', () => {
  it('is earned by the day', () => {
    const l = { hired: '2020-01-01', asOf: '2027-12-31', daysPerYear: 20, used: 5 };
    expect(leaveEarned(l)).toBe(1500n);
    expect(leaveEarned({ ...l, used: 30 })).toBe(0n);
    expect(leaveEarned({ ...l, asOf: '2027-07-02', used: 0 })).toBe(1003n);
    const g = { hired: '2027-01-01', asOf: '2027-12-31', monthlyPay: 100_000n, bp: 10_000 };
    expect(gratuityEarned({ ...g, afterMonths: 0 })).toBe(100_000n);
    expect(gratuityEarned({ ...g, afterMonths: 13 })).toBe(0n);
  });

  it('is set aside, paid out and undone in order', async () => {
    const c = await company('Staff');
    const [emp, structure] = [randomUUID(), randomUUID()];
    const hired = `${Number(TODAY.slice(0, 4)) - 2}${TODAY.slice(4)}`;
    await P.asBusiness(c.id, async (tx) => {
      await tx.query(
        `INSERT INTO employees (id, tenant_id, staff_no, full_name, hire_date) VALUES ($1,$2,'S-1','Musa Bello',$3)`,
        [emp, c.id, hired],
      );
      await tx.query(
        `INSERT INTO salary_structures (id, tenant_id, name) VALUES ($1,$2,'Standard')`,
        [structure, c.id],
      );
      await tx.query(
        `INSERT INTO employee_salary_assignments (tenant_id, employee_id, structure_id, base_salary, effective_from) VALUES ($1,$2,$3,22000000,$4)`,
        [c.id, emp, structure, hired],
      );
    });
    const B = '/payroll/benefits';
    const run = () => P.post(c.token, `${B}/runs`, { asOf: TODAY });
    expect(errorCode(await run().expect(409))).toBe('POLICY_NOT_SET');
    await P.put(c.token, `${B}/policy`, {
      leaveTypeId: null,
      workingDaysPerMonth: 22,
      gratuityBp: 10_000,
      gratuityAfterMonths: 12,
    }).expect(200);
    const o = (await P.get(c.token, B).expect(200)).body;
    expect(BigInt(o.gratuityKobo)).toBeGreaterThanOrEqual(44_000_000n);
    const r = (await run().expect(201)).body;
    expect(r.changeKobo).toBe(o.gratuityKobo);
    expect(await balance(c, 'EMPLOYEE_BENEFIT_PAYABLE')).toBe(-BigInt(o.gratuityKobo));
    expect(errorCode(await run().expect(409))).toBe('NOTHING_TO_CHANGE');

    const pay = (amount: string) =>
      P.post(c.token, `${B}/payments`, {
        employeeId: emp,
        kind: 'gratuity',
        date: TODAY,
        amount,
        method: 'bank_transfer',
      });
    expect(errorCode(await pay('99000000').expect(409))).toBe('MORE_THAN_HELD');
    const paid = (await pay('4000000').expect(201)).body;
    const now = (await P.get(c.token, B).expect(200)).body;
    expect(now.changeKobo).toBe('0');
    await agrees(c);
    await reverse(c, r.entryId).expect(409);
    await reverse(c, paid.entryId).expect(201);
    await reverse(c, r.entryId).expect(201);
    expect(await balance(c, 'EMPLOYEE_BENEFIT_PAYABLE')).toBe(0n);
    await agrees(c);
  });
});
