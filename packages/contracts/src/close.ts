import { z } from 'zod';
import { journalSchema } from './journal.js';

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');

/** What is checked before a period is locked (accounting framework, section 17). */
export const CLOSE_CHECK_STATUSES = ['ok', 'info', 'attention', 'blocked'] as const;
export type CloseCheckStatus = (typeof CLOSE_CHECK_STATUSES)[number];
export interface CloseCheck {
  key: string;
  label: string;
  status: CloseCheckStatus;
  detail: string;
  /** where in the app to deal with it */
  href?: string;
}

export const closePeriodSchema = z
  .object({
    /** required when closing with things left to attend to: why that is acceptable */
    note: z.string().trim().min(3).max(500).optional(),
    acceptIssues: z.boolean().optional(),
  })
  .strict();
export const reopenPeriodSchema = z
  .object({ reason: z.string().trim().min(3, 'Say why it is being reopened').max(500) })
  .strict();
export const closeYearSchema = z
  .object({ yearEnd: date, note: z.string().trim().min(3).max(500).optional() })
  .strict();
export const reopenYearSchema = z
  .object({
    yearEnd: date,
    reason: z.string().trim().min(3, 'Say why it is being reopened').max(500),
  })
  .strict();

export const TEMPLATE_FREQUENCIES = ['monthly', 'quarterly', 'yearly'] as const;
export type TemplateFrequency = (typeof TEMPLATE_FREQUENCIES)[number];
export const journalTemplateSchema = z
  .object({
    name: z.string().trim().min(2).max(120),
    memo: journalSchema.shape.memo,
    type: journalSchema.shape.type,
    lines: journalSchema.shape.lines,
    /** left out: a template used by hand */
    frequency: z.enum(TEMPLATE_FREQUENCIES).optional(),
    firstDate: date.optional(),
    endDate: date.optional(),
  })
  .strict()
  .refine((v) => Boolean(v.frequency) === Boolean(v.firstDate), {
    message: 'A schedule needs both how often and the first date',
    path: ['firstDate'],
  })
  .refine((v) => !v.endDate || (v.firstDate !== undefined && v.endDate >= v.firstDate), {
    message: 'The last date is before the first',
    path: ['endDate'],
  });

/** The parts of the notes a business writes itself; the figures beside them come from the books. */
export const STATEMENT_NOTES = {
  policies: 'Accounting policies',
  judgements: 'Judgements and estimates',
  restrictions: 'Restrictions on cash and assets',
  related_parties: 'Related parties',
  commitments: 'Commitments and contingencies',
  other: 'Other information',
} as const;
export type StatementNoteKey = keyof typeof STATEMENT_NOTES;
export const STATEMENT_NOTE_KEYS = Object.keys(STATEMENT_NOTES) as [
  StatementNoteKey,
  ...StatementNoteKey[],
];
export const statementNoteSchema = z.object({ body: z.string().trim().max(5000) }).strict();
