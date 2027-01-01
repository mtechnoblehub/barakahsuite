-- Tier 3C: Advanced IFRS/IAS Depth (IAS 40 Investment Property FVPL, IAS 19 Actuarial Schedules, IAS 29 Hyperinflationary Indices)

-- 1. IAS 40 Investment Property (Fair Value Through P&L Model)
CREATE TABLE IF NOT EXISTS investment_properties (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID        NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  code                TEXT        NOT NULL,
  name                TEXT        NOT NULL,
  location            TEXT,
  acquisition_date    DATE        NOT NULL,
  cost_kobo           BIGINT      NOT NULL CHECK (cost_kobo > 0),
  fair_value_kobo     BIGINT      NOT NULL CHECK (fair_value_kobo >= 0),
  last_valuation_date DATE,
  valuation_model     TEXT        NOT NULL DEFAULT 'fair_value' CHECK (valuation_model IN ('fair_value', 'cost')),
  status              TEXT        NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disposed')),
  notes               TEXT,
  created_by          UUID        REFERENCES users(id),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, code)
);

ALTER TABLE investment_properties ENABLE ROW LEVEL SECURITY;
ALTER TABLE investment_properties FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON investment_properties;
CREATE POLICY tenant_isolation ON investment_properties FOR ALL TO barakah_app
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
DROP POLICY IF EXISTS platform_all ON investment_properties;
CREATE POLICY platform_all ON investment_properties FOR ALL TO barakah_platform
  USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE ON investment_properties TO barakah_app;
GRANT SELECT ON investment_properties TO barakah_platform;

CREATE TABLE IF NOT EXISTS investment_property_valuations (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID        NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  property_id         UUID        NOT NULL,
  valuation_date      DATE        NOT NULL,
  previous_value_kobo BIGINT      NOT NULL,
  new_fair_value_kobo BIGINT      NOT NULL CHECK (new_fair_value_kobo >= 0),
  gain_or_loss_kobo   BIGINT      NOT NULL,
  valuer_name         TEXT        NOT NULL,
  basis               TEXT        NOT NULL,
  entry_id            UUID,
  created_by          UUID        REFERENCES users(id),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, property_id) REFERENCES investment_properties(tenant_id, id) ON DELETE CASCADE,
  UNIQUE (tenant_id, id)
);

ALTER TABLE investment_property_valuations ENABLE ROW LEVEL SECURITY;
ALTER TABLE investment_property_valuations FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON investment_property_valuations;
CREATE POLICY tenant_isolation ON investment_property_valuations FOR ALL TO barakah_app
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
DROP POLICY IF EXISTS platform_all ON investment_property_valuations;
CREATE POLICY platform_all ON investment_property_valuations FOR ALL TO barakah_platform
  USING (true) WITH CHECK (true);
GRANT SELECT, INSERT ON investment_property_valuations TO barakah_app;
GRANT SELECT ON investment_property_valuations TO barakah_platform;

-- 2. IAS 19 Defined Benefit / Gratuity Actuarial Schedules
CREATE TABLE IF NOT EXISTS ias19_actuarial_schedules (
  id                               UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id                        UUID        NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  plan_name                        TEXT        NOT NULL,
  valuation_date                   DATE        NOT NULL,
  opening_obligation_kobo          BIGINT      NOT NULL CHECK (opening_obligation_kobo >= 0),
  current_service_cost_kobo        BIGINT      NOT NULL CHECK (current_service_cost_kobo >= 0),
  net_finance_cost_kobo            BIGINT      NOT NULL CHECK (net_finance_cost_kobo >= 0),
  benefits_paid_kobo               BIGINT      NOT NULL DEFAULT 0 CHECK (benefits_paid_kobo >= 0),
  actuarial_remeasurement_oci_kobo BIGINT      NOT NULL DEFAULT 0,
  closing_obligation_kobo          BIGINT      NOT NULL CHECK (closing_obligation_kobo >= 0),
  discount_rate_bp                 INTEGER     NOT NULL CHECK (discount_rate_bp BETWEEN 0 AND 5000),
  salary_growth_bp                 INTEGER     NOT NULL DEFAULT 0 CHECK (salary_growth_bp BETWEEN 0 AND 5000),
  actuary_name                     TEXT        NOT NULL,
  entry_id                         UUID,
  created_by                       UUID        REFERENCES users(id),
  created_at                       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)
);

ALTER TABLE ias19_actuarial_schedules ENABLE ROW LEVEL SECURITY;
ALTER TABLE ias19_actuarial_schedules FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON ias19_actuarial_schedules;
CREATE POLICY tenant_isolation ON ias19_actuarial_schedules FOR ALL TO barakah_app
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
DROP POLICY IF EXISTS platform_all ON ias19_actuarial_schedules;
CREATE POLICY platform_all ON ias19_actuarial_schedules FOR ALL TO barakah_platform
  USING (true) WITH CHECK (true);
GRANT SELECT, INSERT ON ias19_actuarial_schedules TO barakah_app;
GRANT SELECT ON ias19_actuarial_schedules TO barakah_platform;

-- 3. IAS 29 Hyperinflationary Restatement Price Indices
CREATE TABLE IF NOT EXISTS ias29_price_indices (
  id           UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    UUID          NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  period_month TEXT          NOT NULL CHECK (period_month ~ '^\d{4}-\d{2}$'),
  cpi_index    NUMERIC(14,4) NOT NULL CHECK (cpi_index > 0),
  source       TEXT          NOT NULL DEFAULT 'NBS CPI',
  created_by   UUID          REFERENCES users(id),
  created_at   TIMESTAMPTZ   NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, period_month)
);

ALTER TABLE ias29_price_indices ENABLE ROW LEVEL SECURITY;
ALTER TABLE ias29_price_indices FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON ias29_price_indices;
CREATE POLICY tenant_isolation ON ias29_price_indices FOR ALL TO barakah_app
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
DROP POLICY IF EXISTS platform_all ON ias29_price_indices;
CREATE POLICY platform_all ON ias29_price_indices FOR ALL TO barakah_platform
  USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE ON ias29_price_indices TO barakah_app;
GRANT SELECT ON ias29_price_indices TO barakah_platform;
