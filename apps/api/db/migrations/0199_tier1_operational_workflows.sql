-- Tier 1 Operational Workflows:
-- 1) Invoice & Bill dispute flags
-- 2) Non-posting Sales Quotes & Proforma Invoices (PRD v2 §20 / TX206)

ALTER TABLE sales_invoices
  ADD COLUMN IF NOT EXISTS disputed BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS dispute_reason TEXT,
  ADD COLUMN IF NOT EXISTS disputed_at TIMESTAMPTZ;

ALTER TABLE bills
  ADD COLUMN IF NOT EXISTS disputed BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS dispute_reason TEXT,
  ADD COLUMN IF NOT EXISTS disputed_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS sales_quotes (
  id                   UUID PRIMARY KEY,
  tenant_id            UUID NOT NULL REFERENCES tenants(id),
  number               TEXT NOT NULL,
  kind                 TEXT NOT NULL DEFAULT 'quote' CHECK (kind IN ('quote', 'proforma')),
  contact_id           UUID NOT NULL,
  issue_date           DATE NOT NULL,
  valid_until          DATE NOT NULL,
  currency             TEXT NOT NULL DEFAULT 'NGN',
  lines                JSONB NOT NULL DEFAULT '[]'::jsonb,
  subtotal_kobo        BIGINT NOT NULL DEFAULT 0,
  tax_kobo             BIGINT NOT NULL DEFAULT 0,
  total_kobo           BIGINT NOT NULL DEFAULT 0,
  notes                TEXT,
  status               TEXT NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'sent', 'accepted', 'converted', 'cancelled')),
  converted_invoice_id UUID,
  created_by           UUID REFERENCES users(id),
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, number),
  FOREIGN KEY (tenant_id, contact_id) REFERENCES contacts (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS sales_quotes_tenant_idx
  ON sales_quotes (tenant_id, status, issue_date DESC);

ALTER TABLE sales_quotes ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales_quotes FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON sales_quotes;
CREATE POLICY tenant_isolation ON sales_quotes FOR ALL TO barakah_app
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

GRANT SELECT, INSERT, UPDATE ON sales_quotes TO barakah_app;
