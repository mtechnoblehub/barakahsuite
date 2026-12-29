-- Automated Withholding Tax (WHT) on sales invoices.
-- WHT is computed on the net (pre-VAT) line amount and reduces the customer's net payable total,
-- while posting the withheld credit automatically to WHT Receivable (asset) on invoice issue.

ALTER TABLE sales_invoice_lines
  ADD COLUMN IF NOT EXISTS wht_rate_bp INTEGER NOT NULL DEFAULT 0 CHECK (wht_rate_bp BETWEEN 0 AND 10000),
  ADD COLUMN IF NOT EXISTS wht_amount  BIGINT  NOT NULL DEFAULT 0 CHECK (wht_amount >= 0);

ALTER TABLE sales_invoices
  ADD COLUMN IF NOT EXISTS wht_total BIGINT NOT NULL DEFAULT 0 CHECK (wht_total >= 0);
