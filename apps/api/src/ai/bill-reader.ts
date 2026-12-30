import { z } from 'zod';

const text = z.string();
/** What a reader returns: only what is written on the document. Amounts are plain decimal text such as "1250.00". */
export const billReadingSchema = z.object({
  isBill: z.boolean().describe('false when the document is not a bill, invoice or receipt'),
  supplierName: text.describe('who issued the document; empty when not shown'),
  supplierRef: text.describe('the invoice or receipt number; empty when not shown'),
  billDate: text.describe('YYYY-MM-DD; empty when not shown'),
  dueDate: text.describe('YYYY-MM-DD; empty when not shown'),
  currency: text.describe('ISO code such as NGN or USD'),
  total: text.describe('the amount to pay, as printed; empty when not shown'),
  lines: z.array(
    z.object({
      description: text,
      quantity: text.describe('decimal, 1 when not shown'),
      unitPrice: text.describe('decimal, for one unit, before VAT and after any discount'),
      vatPercent: text.describe('decimal, 0 when no VAT is charged on the line'),
      accountCode: text.describe('the best matching code from the list given; empty when unsure'),
    }),
  ),
});
export type BillReading = z.infer<typeof billReadingSchema>;

export interface BillToRead {
  mime: string;
  content: Buffer;
  accounts: Array<{ code: string; name: string }>;
}

/** Reads a supplier's bill. It is given no way to look anything up or to change anything. */
export abstract class BillReader {
  abstract readonly model: string;
  /** null when the document could not be read */
  abstract read(doc: BillToRead): Promise<BillReading | null>;
}

/** The service is busy or cannot be reached: worth trying again. */
export class ReaderUnavailable extends Error {}

/**
 * For development and tests: it reads the JSON written after the first line of a "PDF", and otherwise
 * makes up a small bill.
 */
export class FakeBillReader extends BillReader {
  readonly model = 'fake';
  async read(doc: BillToRead): Promise<BillReading | null> {
    const body = doc.content.toString('utf8').split('\n').slice(1).join('\n').trim();
    if (body === 'busy') throw new ReaderUnavailable('busy');
    if (body === 'unreadable') return null;
    const base: BillReading = {
      isBill: true,
      supplierName: 'Sample Supplies Ltd',
      supplierRef: 'INV-001',
      billDate: '',
      dueDate: '',
      currency: 'NGN',
      total: '10750.00',
      lines: [
        {
          description: 'Printer paper',
          quantity: '2',
          unitPrice: '5000.00',
          vatPercent: '7.5',
          accountCode: doc.accounts[0]?.code ?? '',
        },
      ],
    };
    return body.startsWith('{') ? { ...base, ...(JSON.parse(body) as object) } : base;
  }
}
