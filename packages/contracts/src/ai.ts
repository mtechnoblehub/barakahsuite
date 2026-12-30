import { z } from 'zod';

/** A photo or PDF of a supplier's bill, to be read by AI. */
export const aiReadSchema = z
  .object({ name: z.string().min(1).max(200), dataBase64: z.string().min(4).max(14_000_000) })
  .strict();

/** What was read, to fill in the bill form. Nothing is saved until a person saves the bill. */
export interface AiBillDraft {
  readingId: string;
  fileName: string;
  supplier: { name: string; contactId: string | null };
  supplierRef: string;
  billDate: string | null;
  dueDate: string | null;
  currency: string;
  lines: Array<{
    description: string;
    quantity: string;
    /** in the currency's smallest unit, before VAT */
    unitPrice: string;
    taxRateBp: number;
    accountId: string | null;
  }>;
  /** what the person has to look at */
  warnings: string[];
}
export interface AiStatus {
  /** the service has been set up for this installation */
  available: boolean;
  enabled: boolean;
  used: number;
  limit: number;
}
