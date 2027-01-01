-- Leases worked out from their payments, changed and ended early; stock written down to what it will sell for; assets
-- split into parts; and leave and gratuity staff have earned but not been given.

-- ------------------------------------------------------------------ leases
ALTER TABLE lease_contracts
  -- hundredths of a percent a year; left out when the value was given and not worked out
  ADD COLUMN annual_rate_bp  INTEGER CHECK (annual_rate_bp BETWEEN 0 AND 10000),
  ADD COLUMN paid_in         TEXT NOT NULL DEFAULT 'arrears' CHECK (paid_in IN ('arrears', 'advance')),
  -- what changes to the lease added to the asset, or took off
  ADD COLUMN rou_change_kobo BIGINT NOT NULL DEFAULT 0,
  -- the payments still planned start again at each change
  ADD COLUMN plan_no         SMALLINT NOT NULL DEFAULT 1,
  ADD COLUMN plan_from       DATE,
  ADD COLUMN plan_months     SMALLINT,
  ADD COLUMN ended_on        DATE;
ALTER TABLE lease_events
  ADD COLUMN plan_no     SMALLINT NOT NULL DEFAULT 1,
  -- how the lease stood before a change or an early end
  ADD COLUMN before      JSONB,
  -- what a change added to the amount owed, or took off
  ADD COLUMN change_kobo BIGINT NOT NULL DEFAULT 0;
DO $$
DECLARE r RECORD;
BEGIN
  FOR r IN
    SELECT c.conname FROM pg_constraint c
     WHERE c.conrelid = 'lease_events'::regclass AND c.contype = 'c' AND pg_get_constraintdef(c.oid) LIKE '%kind%'
  LOOP
    EXECUTE format('ALTER TABLE lease_events DROP CONSTRAINT %I', r.conname);
  END LOOP;
END $$;
ALTER TABLE lease_events ADD CONSTRAINT lease_events_kind_check
  CHECK (kind IN ('payment', 'depreciation', 'change', 'end'));

-- ------------------------------------------------------------------ stock worth less than it cost
CREATE TABLE stock_write_downs (
  id              UUID PRIMARY KEY,
  tenant_id       UUID NOT NULL REFERENCES tenants(id),
  number          TEXT NOT NULL,
  item_id         UUID NOT NULL,
  review_date     DATE NOT NULL,
  -- what one will bring in, after the cost of selling it
  unit_value_kobo BIGINT NOT NULL CHECK (unit_value_kobo >= 0),
  quantity_milli  BIGINT NOT NULL,
  cost_kobo       BIGINT NOT NULL,
  -- above zero: written down; below zero: an earlier write-down taken back
  change_kobo     BIGINT NOT NULL CHECK (change_kobo <> 0),
  reason          TEXT NOT NULL,
  entry_id        UUID NOT NULL,
  reversed_at     TIMESTAMPTZ,
  created_by      UUID REFERENCES users(id),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, number),
  FOREIGN KEY (tenant_id, item_id) REFERENCES items (tenant_id, id),
  FOREIGN KEY (tenant_id, entry_id) REFERENCES journal_entries (tenant_id, id)
);
CREATE INDEX stock_write_downs_item_idx ON stock_write_downs (tenant_id, item_id);

-- ------------------------------------------------------------------ parts of an asset with a life of their own
ALTER TABLE fixed_assets
  ADD COLUMN parent_id UUID,
  ADD CONSTRAINT fixed_assets_parent_fk FOREIGN KEY (tenant_id, parent_id) REFERENCES fixed_assets (tenant_id, id),
  ADD CONSTRAINT fixed_assets_not_own_part CHECK (parent_id IS NULL OR parent_id <> id);
CREATE INDEX fixed_assets_parent_idx ON fixed_assets (tenant_id, parent_id) WHERE parent_id IS NOT NULL;

-- ------------------------------------------------------------------ leave and gratuity earned
CREATE TABLE employee_benefit_policies (
  tenant_id              UUID PRIMARY KEY REFERENCES tenants(id),
  -- which leave is paid out when it is not taken; none when leave is not counted
  leave_type_id          UUID,
  working_days_per_month SMALLINT NOT NULL DEFAULT 22 CHECK (working_days_per_month BETWEEN 1 AND 31),
  -- hundredths of a percent of a month's pay, for each year of service
  gratuity_bp            INTEGER NOT NULL DEFAULT 0 CHECK (gratuity_bp BETWEEN 0 AND 60000),
  gratuity_after_months  SMALLINT NOT NULL DEFAULT 0 CHECK (gratuity_after_months BETWEEN 0 AND 600),
  updated_by             UUID REFERENCES users(id),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, leave_type_id) REFERENCES leave_types (tenant_id, id)
);
CREATE TABLE employee_benefit_runs (
  id            UUID PRIMARY KEY,
  tenant_id     UUID NOT NULL REFERENCES tenants(id),
  number        TEXT NOT NULL,
  as_of         DATE NOT NULL,
  leave_kobo    BIGINT NOT NULL CHECK (leave_kobo >= 0),
  gratuity_kobo BIGINT NOT NULL CHECK (gratuity_kobo >= 0),
  change_kobo   BIGINT NOT NULL CHECK (change_kobo <> 0),
  entry_id      UUID NOT NULL,
  reversed_at   TIMESTAMPTZ,
  created_by    UUID REFERENCES users(id),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, number),
  FOREIGN KEY (tenant_id, entry_id) REFERENCES journal_entries (tenant_id, id)
);
CREATE TABLE employee_benefit_lines (
  id            UUID PRIMARY KEY,
  tenant_id     UUID NOT NULL REFERENCES tenants(id),
  run_id        UUID NOT NULL,
  employee_id   UUID NOT NULL,
  leave_days    NUMERIC(7,2) NOT NULL,
  leave_kobo    BIGINT NOT NULL,
  gratuity_kobo BIGINT NOT NULL,
  FOREIGN KEY (tenant_id, run_id) REFERENCES employee_benefit_runs (tenant_id, id),
  FOREIGN KEY (tenant_id, employee_id) REFERENCES employees (tenant_id, id)
);
CREATE INDEX employee_benefit_lines_run_idx ON employee_benefit_lines (tenant_id, run_id);
CREATE TABLE employee_benefit_payments (
  id              UUID PRIMARY KEY,
  tenant_id       UUID NOT NULL REFERENCES tenants(id),
  number          TEXT NOT NULL,
  employee_id     UUID NOT NULL,
  kind            TEXT NOT NULL CHECK (kind IN ('leave', 'gratuity')),
  paid_date       DATE NOT NULL,
  amount          BIGINT NOT NULL CHECK (amount > 0),
  method          TEXT NOT NULL,
  bank_account_id UUID,
  entry_id        UUID NOT NULL,
  reversed_at     TIMESTAMPTZ,
  created_by      UUID REFERENCES users(id),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, number),
  FOREIGN KEY (tenant_id, employee_id) REFERENCES employees (tenant_id, id),
  FOREIGN KEY (tenant_id, entry_id) REFERENCES journal_entries (tenant_id, id)
);

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['stock_write_downs', 'employee_benefit_policies', 'employee_benefit_runs',
                           'employee_benefit_lines', 'employee_benefit_payments']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I FOR ALL TO barakah_app
      USING (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid)
      WITH CHECK (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid)', t);
    EXECUTE format('CREATE POLICY platform_read ON %I FOR SELECT TO barakah_platform USING (true)', t);
    EXECUTE format('GRANT SELECT ON %I TO barakah_platform', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO barakah_app', t);
  END LOOP;
END $$;
