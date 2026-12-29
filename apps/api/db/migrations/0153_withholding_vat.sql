-- Withholding VAT (VAT withheld at source by customers such as MDAs, oil & gas, and designated agents).
-- Adds 'wht_vat' tax type to tax_rates and tracks withheld VAT on sales_invoices.

ALTER TABLE tax_rates DROP CONSTRAINT IF EXISTS tax_rates_tax_type_check;
ALTER TABLE tax_rates ADD CONSTRAINT tax_rates_tax_type_check
  CHECK (tax_type IN ('vat', 'wht', 'wht_vat', 'cit', 'edt', 'other'));

ALTER TABLE sales_invoices
  ADD COLUMN IF NOT EXISTS vat_withheld       BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS vat_withheld_total BIGINT  NOT NULL DEFAULT 0 CHECK (vat_withheld_total >= 0);
