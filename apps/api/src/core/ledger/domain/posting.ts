import type { JournalType } from '@barakah/contracts';
import { DomainError } from '../../../common/domain-error.js';

export interface PostingLine {
  accountKey?: string;
  accountCode?: string;
  debit?: bigint;
  credit?: bigint;
  contactId?: string;
  projectId?: string;
  fundId?: string;
  branchId?: string;
  departmentId?: string;
  /** the foreign amount this naira one was worked out from */
  fx?: { currency: string; amount: bigint; rate: string };
  memo?: string;
  /** what the money was for, when the account on this line does not say: paying a supplier for equipment */
  cashFlow?: 'operating' | 'investing' | 'financing';
}

export interface PostingRequest {
  entryDate: string; // YYYY-MM-DD
  sourceType: string;
  sourceId: string;
  branchId?: string;
  currency: string;
  memo?: string;
  postedBy?: string;
  /** J01 to J42; left out, it follows from the source (and from cash or bank) */
  journalType?: JournalType;
  lines: PostingLine[];
}

export interface NormalLine extends PostingLine {
  debit: bigint;
  credit: bigint;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const err = (code: string, msg: string, status = 422) => new DomainError(code, status, msg);

export function validatePosting(req: PostingRequest): NormalLine[] {
  if (!DATE.test(req.entryDate) || Number.isNaN(Date.parse(req.entryDate)))
    throw err('INVALID_DATE', 'Entry date must be a real date (YYYY-MM-DD)');
  if (!/^[A-Z]{3}$/.test(req.currency))
    throw err('INVALID_CURRENCY', 'Currency must be a 3-letter code');
  if (!req.sourceType.trim()) throw err('INVALID_SOURCE', 'A posting needs a source type');
  if (req.lines.length < 2) throw err('TOO_FEW_LINES', 'An entry needs at least two lines');

  let debits = 0n;
  let credits = 0n;
  const lines = req.lines.map((l, i): NormalLine => {
    const debit = l.debit ?? 0n;
    const credit = l.credit ?? 0n;
    if (debit < 0n || credit < 0n)
      throw err('INVALID_AMOUNT', `Line ${i + 1}: amounts cannot be negative`);
    if ((debit === 0n) === (credit === 0n))
      throw err('INVALID_AMOUNT', `Line ${i + 1}: use exactly one of debit or credit, above zero`);
    if (Boolean(l.accountKey) === Boolean(l.accountCode))
      throw err('INVALID_ACCOUNT', `Line ${i + 1}: give either accountKey or accountCode`);
    debits += debit;
    credits += credit;
    return { ...l, debit, credit };
  });
  if (debits !== credits)
    throw err('UNBALANCED_ENTRY', `Debits (${debits}) must equal credits (${credits})`);
  return lines;
}

const MONEY_IN = new Set(['receipt']);
const MONEY_OUT = new Set(['supplier_payment', 'requisition', 'expense', 'expense_reimbursement']);

/** What the source alone does not say: whether money moved through cash or a bank. Null leaves it to the source. */
export function journalTypeOf(req: PostingRequest): JournalType | null {
  if (req.journalType) return req.journalType;
  const cash = (side: 'debit' | 'credit') =>
    req.lines.some((l) => l.accountKey === 'CASH' && (l[side] ?? 0n) > 0n);
  if (MONEY_IN.has(req.sourceType) && cash('debit')) return 'J07';
  if (MONEY_OUT.has(req.sourceType) && cash('credit')) return 'J08';
  // an expense a member of staff paid for is owed, not paid
  if (req.sourceType === 'expense' && req.lines.some((l) => l.accountKey === 'EMP_PAYABLE'))
    return 'J19';
  return null;
}

export function mirrorLines<T extends { debit: bigint; credit: bigint }>(lines: T[]): T[] {
  return lines.map((l) => ({ ...l, debit: l.credit, credit: l.debit }));
}
