import { describe, expect, it } from 'vitest';
import {
  type Acc,
  addMonths,
  balanceRows,
  classifyCash,
  lastYear,
  previousSpan,
  profitRows,
  type Row,
  splitSpan,
} from '../src/reports/statement-rows.js';
import { nextRun } from '../src/accounting/journal-templates.service.js';

const acc = (code: string, type: Acc['type'], subtype: string, ...net: bigint[]): Acc => ({
  id: code,
  code,
  name: code,
  type,
  subtype,
  net,
});
const of = (rows: Row[], key: string) => rows.find((r) => r.key === key)?.amounts;

describe('profit and loss layout', () => {
  const pl = profitRows(
    [
      acc('4101', 'income', 'revenue', -1000n, -500n),
      acc('4190', 'income', 'contra_revenue', 100n, 0n),
      acc('5101', 'expense', 'cogs', 400n, 500n),
      acc('6101', 'expense', 'payroll_cost', 200n, 50n),
      acc('6501', 'expense', 'depreciation', 50n, 0n),
      acc('4401', 'income', 'other_income', -30n, 0n),
      acc('6801', 'expense', 'finance_cost', 10n, 0n),
      acc('6901', 'expense', 'zakah_expense', 20n, 0n),
      acc('3101', 'equity', 'capital', -9999n, 0n),
    ],
    2,
  );
  it('runs from gross revenue to net profit in the order of the framework', () => {
    expect(of(pl.rows, 'grossRevenue')).toEqual([1000n, 500n]);
    expect(of(pl.rows, 'netRevenue')).toEqual([900n, 500n]);
    expect(of(pl.rows, 'grossProfit')).toEqual([500n, 0n]);
    expect(of(pl.rows, 'operatingProfit')).toEqual([250n, -50n]);
    expect(of(pl.rows, 'profitBeforeTax')).toEqual([270n, -50n]);
    expect(of(pl.rows, 'netProfit')).toEqual([250n, -50n]);
    expect(pl.measures.ebitda).toEqual([300n, -50n]);
    expect(pl.measures.grossMargin).toEqual(['55.6', '0.0']);
    expect(pl.measures.netMargin).toEqual(['27.8', '-10.0']);
  });
  it('gives no margin without revenue', () => {
    expect(profitRows([acc('6101', 'expense', 'operating', 5n)], 1).measures.netMargin).toEqual([
      null,
    ]);
  });
});

describe('balance sheet layout', () => {
  it('splits current from non-current, and an account may say otherwise', () => {
    const { rows, difference } = balanceRows(
      [
        acc('1103', 'asset', 'bank', 700n),
        acc('1505', 'asset', 'fixed_asset', 300n),
        acc('2301', 'liability', 'loan', -200n),
        { ...acc('2302', 'liability', 'loan', -100n), term: 'non_current' },
        acc('3101', 'equity', 'capital', -500n),
        acc('4101', 'income', 'revenue', -200n),
      ],
      [150n],
      1,
    );
    expect(of(rows, 'currentAssets')).toEqual([700n]);
    expect(of(rows, 'nonCurrentAssets')).toEqual([300n]);
    expect(of(rows, 'currentLiabilities')).toEqual([200n]);
    expect(of(rows, 'nonCurrentLiabilities')).toEqual([100n]);
    expect(of(rows, 'thisYear')).toEqual([150n]);
    expect(of(rows, 'earlierYears')).toEqual([50n]);
    expect(difference).toEqual([0n]);
  });
});

describe('what cash was for', () => {
  const c = (sourceType: string, type: Acc['type'], subtype: string, cashFlow: any = null) =>
    classifyCash({ sourceType, type, subtype, cashFlow });
  it('follows the transaction before the account', () => {
    expect(c('receipt', 'liability', 'current_liability').key).toBe('customers');
    expect(c('supplier_payment', 'liability', 'payable').key).toBe('suppliers');
    expect(c('supplier_payment', 'liability', 'payable', 'investing').section).toBe('investing');
    expect(c('asset_disposal', 'income', 'other_income').section).toBe('investing');
    expect(c('manual_journal', 'liability', 'loan').section).toBe('financing');
    expect(c('manual_journal', 'equity', 'capital').section).toBe('financing');
    expect(c('tax_payment', 'liability', 'payroll_tax').key).toBe('tax');
    expect(c('payroll_payment', 'liability', 'payroll').key).toBe('staff');
  });
});

describe('dates', () => {
  it('compares like with like', () => {
    expect(previousSpan({ from: '2026-03-01', to: '2026-03-31' })).toEqual({
      from: '2026-02-01',
      to: '2026-02-28',
    });
    expect(previousSpan({ from: '2026-01-01', to: '2026-12-31' })).toEqual({
      from: '2025-01-01',
      to: '2025-12-31',
    });
    expect(previousSpan({ from: '2026-03-10', to: '2026-03-12' })).toEqual({
      from: '2026-03-07',
      to: '2026-03-09',
    });
    expect(lastYear({ from: '2025-02-01', to: '2025-02-28' }).to).toBe('2024-02-29');
    expect(addMonths('2026-01-31', 1)).toBe('2026-02-28');
  });
  it('cuts a span into months and quarters', () => {
    expect(splitSpan({ from: '2026-01-15', to: '2026-03-02' }, 'month')).toEqual([
      { from: '2026-01-15', to: '2026-01-31' },
      { from: '2026-02-01', to: '2026-02-28' },
      { from: '2026-03-01', to: '2026-03-02' },
    ]);
    expect(splitSpan({ from: '2026-01-01', to: '2026-12-31' }, 'quarter')).toHaveLength(4);
  });
  it('a schedule on the 31st comes back to the 31st', () => {
    expect(nextRun('2026-01-31', 'monthly', '2026-01-31')).toBe('2026-02-28');
    expect(nextRun('2026-01-31', 'monthly', '2026-02-28')).toBe('2026-03-31');
    expect(nextRun('2026-01-15', 'quarterly', '2026-01-15')).toBe('2026-04-15');
  });
});
