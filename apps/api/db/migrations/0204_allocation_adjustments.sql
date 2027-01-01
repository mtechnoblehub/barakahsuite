-- Bad debts, retention and card disputes settle invoices and bills as an 'adjustment'. An earlier form of 0194 and 0195 left it
-- out of the allowed sources; this puts it back in a database that had already run them.
ALTER TABLE allocations DROP CONSTRAINT IF EXISTS allocations_source_type_check;
ALTER TABLE allocations ADD CONSTRAINT allocations_source_type_check
  CHECK (source_type IN ('receipt', 'credit_note', 'adjustment', 'ar_ap_offset', 'unidentified_receipt'));

ALTER TABLE payables_allocations DROP CONSTRAINT IF EXISTS payables_allocations_source_type_check;
ALTER TABLE payables_allocations ADD CONSTRAINT payables_allocations_source_type_check
  CHECK (source_type IN ('payment', 'credit_note', 'adjustment', 'ar_ap_offset'));
