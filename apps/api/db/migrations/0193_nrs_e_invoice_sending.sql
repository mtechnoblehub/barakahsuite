-- Sending e-invoices to NRS through an access point provider.

-- What NRS gave the business when it enrolled, and the product code used for lines without one of their own.
CREATE TABLE einvoice_settings (
  tenant_id    UUID PRIMARY KEY REFERENCES tenants(id),
  business_id  UUID NOT NULL,
  service_id   TEXT NOT NULL CHECK (service_id ~ '^[A-Z0-9]{4,12}$'),
  city         TEXT NOT NULL,
  product_code TEXT NOT NULL,
  updated_by   UUID REFERENCES users(id),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE einvoice_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE einvoice_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON einvoice_settings FOR ALL TO barakah_app
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY platform_read ON einvoice_settings FOR SELECT TO barakah_platform USING (true);
GRANT SELECT ON einvoice_settings TO barakah_platform;
GRANT SELECT, INSERT, UPDATE ON einvoice_settings TO barakah_app;

-- the HS code of goods, or the ISIC code of a service
ALTER TABLE items ADD COLUMN nrs_code TEXT;

ALTER TABLE fiscal_invoice_submissions
  ADD COLUMN next_attempt_at TIMESTAMPTZ,           -- set while it waits to be sent
  ADD COLUMN send_tries      SMALLINT NOT NULL DEFAULT 0,
  ADD COLUMN maybe_sent      BOOLEAN NOT NULL DEFAULT false, -- a try ended without an answer, so NRS may have it
  ADD COLUMN last_error      TEXT,
  ADD COLUMN qr_code         TEXT;                  -- as NRS returned it; printed on the invoice
CREATE INDEX fiscal_invoice_submissions_due_idx ON fiscal_invoice_submissions (next_attempt_at)
  WHERE next_attempt_at IS NOT NULL;
CREATE POLICY worker_scan ON fiscal_invoice_submissions FOR SELECT TO barakah_worker USING (true);
GRANT SELECT ON fiscal_invoice_submissions TO barakah_worker;
