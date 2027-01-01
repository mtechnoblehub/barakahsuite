-- Wave 4: Multicurrency, Schedules, Management & Tax Depth
-- 1) Entity functional currency setting
-- 2) Deferred Tax OCI / Equity recognition destination (IAS 12)
-- 3) WHT Credit Certificate Register (1222)
-- 4) VAT Exempt vs Zero-Rated classification on tax_rates
-- 5) Intangible asset disposal columns

ALTER TABLE tenant_settings
  ADD COLUMN IF NOT EXISTS functional_currency TEXT NOT NULL DEFAULT 'NGN';

ALTER TABLE deferred_tax_items
  ADD COLUMN IF NOT EXISTS recognition_destination TEXT NOT NULL DEFAULT 'pnl'
    CHECK (recognition_destination IN ('pnl', 'oci', 'equity'));

ALTER TABLE tax_rates
  ADD COLUMN IF NOT EXISTS tax_category TEXT NOT NULL DEFAULT 'standard'
    CHECK (tax_category IN ('standard', 'zero_rated', 'exempt'));

ALTER TABLE intangible_projects
  ADD COLUMN IF NOT EXISTS disposed_at DATE,
  ADD COLUMN IF NOT EXISTS disposal_proceeds_kobo BIGINT,
  ADD COLUMN IF NOT EXISTS disposal_entry_id UUID;

CREATE TABLE IF NOT EXISTS wht_certificates (
  id                UUID PRIMARY KEY,
  tenant_id         UUID NOT NULL REFERENCES tenants(id),
  certificate_no    TEXT NOT NULL,
  issued_date       DATE NOT NULL,
  tax_authority     TEXT NOT NULL DEFAULT 'FIRS / NRS',
  contact_id        UUID,
  amount_kobo       BIGINT NOT NULL CHECK (amount_kobo > 0),
  status            TEXT NOT NULL DEFAULT 'available' CHECK (status IN ('available', 'applied')),
  applied_filing_id UUID,
  notes             TEXT,
  created_by        UUID REFERENCES users(id),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, certificate_no),
  FOREIGN KEY (tenant_id, contact_id) REFERENCES contacts (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS wht_certificates_tenant_idx
  ON wht_certificates (tenant_id, status, issued_date DESC);

ALTER TABLE wht_certificates ENABLE ROW LEVEL SECURITY;
ALTER TABLE wht_certificates FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON wht_certificates;
CREATE POLICY tenant_isolation ON wht_certificates FOR ALL TO barakah_app
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

GRANT SELECT, INSERT, UPDATE ON wht_certificates TO barakah_app;
