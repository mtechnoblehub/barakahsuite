-- Accounting module v2.0, phase 17: Nigeria Tax Act 2025 & statutory compliance
-- Tax calendar & CIT/development levy filings (TX116-TX122), deferred tax schedules (AT65, TX119-TX120),
-- and NRS structured e-invoicing submissions with idempotent retries (AT53).

-- ------------------------------------------------------------------ tax filings & calendar
CREATE TABLE tax_filings (
  id                     UUID PRIMARY KEY,
  tenant_id              UUID NOT NULL REFERENCES tenants(id),
  number                 TEXT NOT NULL,
  tax_type               TEXT NOT NULL CHECK (tax_type IN (
                           'vat', 'wht', 'paye', 'cit', 'development_levy', 'other'
                         )),
  authority              TEXT NOT NULL DEFAULT 'NRS',
  period_label           TEXT NOT NULL,
  period_start           DATE NOT NULL,
  period_end             DATE NOT NULL,
  due_date               DATE NOT NULL,
  accounting_profit_kobo BIGINT,
  tax_adjustments_kobo   BIGINT NOT NULL DEFAULT 0,
  taxable_profit_kobo    BIGINT,
  rate_bp                INTEGER CHECK (rate_bp IS NULL OR (rate_bp >= 0 AND rate_bp <= 10000)),
  assessed_kobo          BIGINT NOT NULL DEFAULT 0 CHECK (assessed_kobo >= 0),
  status                 TEXT NOT NULL DEFAULT 'draft'
                         CHECK (status IN ('draft', 'accrued', 'filed', 'paid', 'amended')),
  filing_reference       TEXT,
  filed_at               TIMESTAMPTZ,
  accrual_entry_id       UUID,
  notes                  TEXT,
  created_by             UUID REFERENCES users(id),
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, number),
  FOREIGN KEY (tenant_id, accrual_entry_id) REFERENCES journal_entries (tenant_id, id)
);

CREATE INDEX tax_filings_tenant_idx ON tax_filings (tenant_id, tax_type, due_date DESC);

ALTER TABLE tax_filings ENABLE ROW LEVEL SECURITY;
ALTER TABLE tax_filings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tax_filings FOR ALL TO barakah_app
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY platform_read ON tax_filings FOR SELECT TO barakah_platform USING (true);
GRANT SELECT ON tax_filings TO barakah_platform;
GRANT SELECT, INSERT, UPDATE ON tax_filings TO barakah_app;

-- ------------------------------------------------------------------ deferred tax schedule (AT65)
CREATE TABLE deferred_tax_items (
  id                   UUID PRIMARY KEY,
  tenant_id            UUID NOT NULL REFERENCES tenants(id),
  as_of_date           DATE NOT NULL,
  title                TEXT NOT NULL,
  category             TEXT NOT NULL CHECK (category IN (
                         'ppe', 'receivables', 'provisions', 'leases', 'tax_losses', 'other'
                       )),
  basis_type           TEXT NOT NULL CHECK (basis_type IN ('asset', 'liability')),
  carrying_amount_kobo BIGINT NOT NULL,
  tax_base_kobo        BIGINT NOT NULL,
  temporary_diff_kobo  BIGINT NOT NULL,
  rate_bp              INTEGER NOT NULL CHECK (rate_bp > 0 AND rate_bp <= 10000),
  kind                 TEXT NOT NULL CHECK (kind IN ('asset', 'liability')),
  amount_kobo          BIGINT NOT NULL CHECK (amount_kobo >= 0),
  status               TEXT NOT NULL DEFAULT 'draft'
                       CHECK (status IN ('draft', 'posted', 'reversed')),
  entry_id             UUID,
  reversal_entry_id    UUID,
  reversal_reason      TEXT,
  notes                TEXT,
  created_by           UUID REFERENCES users(id),
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, entry_id) REFERENCES journal_entries (tenant_id, id),
  FOREIGN KEY (tenant_id, reversal_entry_id) REFERENCES journal_entries (tenant_id, id)
);

CREATE INDEX deferred_tax_items_tenant_idx ON deferred_tax_items (tenant_id, as_of_date DESC);

ALTER TABLE deferred_tax_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE deferred_tax_items FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON deferred_tax_items FOR ALL TO barakah_app
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY platform_read ON deferred_tax_items FOR SELECT TO barakah_platform USING (true);
GRANT SELECT ON deferred_tax_items TO barakah_platform;
GRANT SELECT, INSERT, UPDATE ON deferred_tax_items TO barakah_app;

-- ------------------------------------------------------------------ NRS structured e-invoicing (AT53)
CREATE TABLE fiscal_invoice_submissions (
  id                  UUID PRIMARY KEY,
  tenant_id           UUID NOT NULL REFERENCES tenants(id),
  source_type         TEXT NOT NULL CHECK (source_type IN ('sales_invoice', 'credit_note', 'debit_note')),
  source_id           UUID NOT NULL,
  source_number       TEXT NOT NULL,
  irn                 TEXT NOT NULL,
  access_point        TEXT NOT NULL DEFAULT 'nrs_sandbox',
  payload             JSONB NOT NULL,
  status              TEXT NOT NULL DEFAULT 'pending'
                      CHECK (status IN ('pending', 'accepted', 'rejected', 'cancelled')),
  attempt_count       SMALLINT NOT NULL DEFAULT 1 CHECK (attempt_count >= 1),
  authority_reference TEXT,
  rejection_reason    TEXT,
  submitted_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  accepted_at         TIMESTAMPTZ,
  created_by          UUID REFERENCES users(id),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, source_type, source_id),
  UNIQUE (tenant_id, irn)
);

CREATE INDEX fiscal_invoice_submissions_tenant_idx
  ON fiscal_invoice_submissions (tenant_id, status, submitted_at DESC);

ALTER TABLE fiscal_invoice_submissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE fiscal_invoice_submissions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON fiscal_invoice_submissions FOR ALL TO barakah_app
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY platform_read ON fiscal_invoice_submissions FOR SELECT TO barakah_platform USING (true);
GRANT SELECT ON fiscal_invoice_submissions TO barakah_platform;
GRANT SELECT, INSERT, UPDATE ON fiscal_invoice_submissions TO barakah_app;

-- Allow development_levy in tax_payments table if a CHECK constraint exists on tax column
DO $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN
    SELECT c.conname
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
     WHERE t.relname = 'tax_payments'
       AND c.contype = 'c'
       AND pg_get_constraintdef(c.oid) LIKE '%income_tax%'
  LOOP
    EXECUTE format('ALTER TABLE tax_payments DROP CONSTRAINT %I', r.conname);
  END LOOP;
END $$;

ALTER TABLE tax_payments
  ADD CONSTRAINT tax_payments_tax_check
    CHECK (tax IN ('vat', 'wht', 'paye', 'pension', 'nhf', 'income_tax', 'development_levy'));
