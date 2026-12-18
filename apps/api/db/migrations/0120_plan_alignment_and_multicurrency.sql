-- 0120_plan_alignment_and_multicurrency.sql
-- 1) Aligns plan modules and feature flags so Growth Basic inherits CRM, Enterprise Basic
--    retains API access, and Multi-currency is accurately scoped to Enterprise Standard/Premium.
-- 2) Adds tenant-scoped currency_rates table (RLS policy named tenant_isolation) and
--    currency/exchange_rate columns on sales_invoices and bills for Enterprise multi-currency.

UPDATE plans
   SET modules = ARRAY['dashboard','reports','org','billing','accounting','hr','payroll','inventory','islamic','crm','assets','projects','documents'],
       description = 'Starter Standard modules plus assets, projects and documents'
 WHERE key = 'growth-basic';

UPDATE plans
   SET features = jsonb_set(COALESCE(features, '{}'::jsonb), '{multi_currency}', 'false'::jsonb, true)
 WHERE key = 'starter-premium';

UPDATE plans
   SET features = jsonb_set(COALESCE(features, '{}'::jsonb), '{multi_currency}', 'true'::jsonb, true)
 WHERE key IN ('growth-standard', 'growth-premium', 'enterprise-basic', 'enterprise-standard', 'enterprise-premium');

UPDATE plans
   SET features = jsonb_set(COALESCE(features, '{}'::jsonb), '{api_access}', 'true'::jsonb, true)
 WHERE key = 'enterprise-basic';

CREATE TABLE IF NOT EXISTS currency_rates (
  id             UUID           PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      UUID           NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  currency_code  CHAR(3)        NOT NULL CHECK (currency_code ~ '^[A-Z]{3}$'),
  rate_to_ngn    NUMERIC(18, 6) NOT NULL CHECK (rate_to_ngn > 0),
  effective_date DATE           NOT NULL DEFAULT CURRENT_DATE,
  notes          TEXT,
  updated_by     UUID           REFERENCES users(id) ON DELETE SET NULL,
  created_at     TIMESTAMPTZ    NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ    NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, currency_code, effective_date)
);

CREATE INDEX IF NOT EXISTS currency_rates_tenant_code_idx
  ON currency_rates (tenant_id, currency_code, effective_date DESC);

ALTER TABLE currency_rates ENABLE ROW LEVEL SECURITY;
ALTER TABLE currency_rates FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON currency_rates;
CREATE POLICY tenant_isolation ON currency_rates
  FOR ALL TO barakah_app, barakah_worker
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

DROP POLICY IF EXISTS currency_rates_platform ON currency_rates;
CREATE POLICY currency_rates_platform ON currency_rates
  FOR SELECT TO barakah_platform
  USING (true);

GRANT SELECT, INSERT, UPDATE, DELETE ON currency_rates TO barakah_app;
GRANT SELECT ON currency_rates TO barakah_worker, barakah_platform;

ALTER TABLE sales_invoices
  ADD COLUMN IF NOT EXISTS currency      CHAR(3)        NOT NULL DEFAULT 'NGN',
  ADD COLUMN IF NOT EXISTS exchange_rate NUMERIC(18, 6) NOT NULL DEFAULT 1 CHECK (exchange_rate > 0);

ALTER TABLE bills
  ADD COLUMN IF NOT EXISTS currency      CHAR(3)        NOT NULL DEFAULT 'NGN',
  ADD COLUMN IF NOT EXISTS exchange_rate NUMERIC(18, 6) NOT NULL DEFAULT 1 CHECK (exchange_rate > 0);
