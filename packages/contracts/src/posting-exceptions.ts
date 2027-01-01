import { z } from 'zod';

/** What the system tried to post by itself and could not. */
export const EXCEPTION_SOURCES = {
  schedule_line: { label: 'Schedule', href: '/accounting/schedules' },
  journal_template: { label: 'Recurring journal', href: '/accounting/recurring' },
  recurring_document: {
    label: 'Recurring invoice or bill',
    href: '/accounting/recurring-invoices',
  },
  virtual_account_payment: { label: 'Virtual account payment', href: '/banking' },
} as const;
export type ExceptionSource = keyof typeof EXCEPTION_SOURCES;

export const assignExceptionSchema = z.object({ ownerId: z.string().uuid().nullable() }).strict();
export const dismissExceptionSchema = z
  .object({ note: z.string().trim().min(3).max(300) })
  .strict();
