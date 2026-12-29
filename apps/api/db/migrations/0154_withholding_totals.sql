-- Withheld tax and the rules on document totals.
--
-- 1. sales_invoices: 0152 and 0153 made an invoice's total net + VAT - withheld, but the rule from 0009 still said
--    total = net + VAT, so every invoice with withholding tax or withholding VAT was refused.
-- 2. credit_notes: a credit gives back the tax the customer withheld, in proportion to the sale it credits. Without
--    that an invoice with tax withheld could never be credited in full.

ALTER TABLE credit_notes
  ADD COLUMN IF NOT EXISTS wht_total          BIGINT NOT NULL DEFAULT 0 CHECK (wht_total >= 0),
  ADD COLUMN IF NOT EXISTS vat_withheld_total BIGINT NOT NULL DEFAULT 0 CHECK (vat_withheld_total >= 0);

-- The old rules were created without names, so they are found by what they say.
DO $$
DECLARE r RECORD;
BEGIN
  FOR r IN
    SELECT conrelid::regclass AS tbl, conname FROM pg_constraint
     WHERE conrelid IN ('sales_invoices'::regclass, 'credit_notes'::regclass) AND contype = 'c'
       AND pg_get_constraintdef(oid) LIKE '%total = (net_total + vat_total)%'
  LOOP
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', r.tbl, r.conname);
  END LOOP;
END $$;

ALTER TABLE sales_invoices ADD CONSTRAINT sales_invoices_total_adds_up
  CHECK (total = net_total + vat_total - wht_total - vat_withheld_total
     AND net_total = gross_total - discount_total);

ALTER TABLE credit_notes ADD CONSTRAINT credit_notes_total_adds_up
  CHECK (total = net_total + vat_total - wht_total - vat_withheld_total);
