-- Accounting module v2.0, phase 19: analytical cost allocation profiles (AT74),
-- IFRS 16 lease schedules (AT64, TX101-TX103), Capital WIP & commissioning (AT62, TX091-TX092),
-- and PPE revaluation & impairment (AT98, TX094-TX095).

-- ------------------------------------------------------------------ cost allocation profiles & runs (AT74)
CREATE TABLE cost_allocation_profiles (
  id                UUID PRIMARY KEY,
  tenant_id         UUID NOT NULL REFERENCES tenants(id),
  name              TEXT NOT NULL,
  driver            TEXT NOT NULL CHECK (driver IN ('units', 'hours', 'floor_area', 'revenue', 'headcount', 'fixed_bp')),
  source_account_id UUID NOT NULL,
  targets           JSONB NOT NULL, -- [{ departmentId, label, weightBp }] summing to 10000
  is_active         BOOLEAN NOT NULL DEFAULT true,
  created_by        UUID REFERENCES users(id),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, source_account_id) REFERENCES accounts (tenant_id, id)
);

CREATE TABLE cost_allocation_runs (
  id           UUID PRIMARY KEY,
  tenant_id    UUID NOT NULL REFERENCES tenants(id),
  profile_id   UUID NOT NULL,
  number       TEXT NOT NULL,
  run_date     DATE NOT NULL,
  amount_kobo  BIGINT NOT NULL CHECK (amount_kobo > 0),
  breakdown    JSONB NOT NULL,
  entry_id     UUID NOT NULL,
  notes        TEXT,
  created_by   UUID REFERENCES users(id),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, number),
  FOREIGN KEY (tenant_id, profile_id) REFERENCES cost_allocation_profiles (tenant_id, id),
  FOREIGN KEY (tenant_id, entry_id) REFERENCES journal_entries (tenant_id, id)
);

-- ------------------------------------------------------------------ IFRS 16 lease schedules (AT64, TX101-TX103)
CREATE TABLE lease_contracts (
  id                       UUID PRIMARY KEY,
  tenant_id                UUID NOT NULL REFERENCES tenants(id),
  number                   TEXT NOT NULL,
  title                    TEXT NOT NULL,
  lessor_name              TEXT NOT NULL,
  commencement_date        DATE NOT NULL,
  term_months              SMALLINT NOT NULL CHECK (term_months >= 1 AND term_months <= 360),
  rou_asset_account_id     UUID NOT NULL,
  rou_accum_dep_account_id UUID NOT NULL,
  liability_account_id     UUID NOT NULL,
  cost_account_id          UUID NOT NULL,
  initial_value_kobo       BIGINT NOT NULL CHECK (initial_value_kobo > 0),
  carrying_liability_kobo  BIGINT NOT NULL CHECK (carrying_liability_kobo >= 0),
  accum_rou_dep_kobo       BIGINT NOT NULL DEFAULT 0 CHECK (accum_rou_dep_kobo >= 0),
  monthly_payment_kobo     BIGINT NOT NULL CHECK (monthly_payment_kobo > 0),
  status                   TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'completed', 'terminated')),
  initial_entry_id         UUID NOT NULL,
  notes                    TEXT,
  created_by               UUID REFERENCES users(id),
  created_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, number),
  FOREIGN KEY (tenant_id, rou_asset_account_id) REFERENCES accounts (tenant_id, id),
  FOREIGN KEY (tenant_id, rou_accum_dep_account_id) REFERENCES accounts (tenant_id, id),
  FOREIGN KEY (tenant_id, liability_account_id) REFERENCES accounts (tenant_id, id),
  FOREIGN KEY (tenant_id, cost_account_id) REFERENCES accounts (tenant_id, id),
  FOREIGN KEY (tenant_id, initial_entry_id) REFERENCES journal_entries (tenant_id, id)
);

CREATE TABLE lease_events (
  id             UUID PRIMARY KEY,
  tenant_id      UUID NOT NULL REFERENCES tenants(id),
  lease_id       UUID NOT NULL,
  kind           TEXT NOT NULL CHECK (kind IN ('payment', 'depreciation')),
  event_date     DATE NOT NULL,
  principal_kobo BIGINT NOT NULL DEFAULT 0 CHECK (principal_kobo >= 0),
  cost_kobo      BIGINT NOT NULL DEFAULT 0 CHECK (cost_kobo >= 0),
  entry_id       UUID NOT NULL,
  notes          TEXT,
  created_by     UUID REFERENCES users(id),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, lease_id) REFERENCES lease_contracts (tenant_id, id),
  FOREIGN KEY (tenant_id, entry_id) REFERENCES journal_entries (tenant_id, id)
);

-- ------------------------------------------------------------------ Capital Work in Progress (AT62, TX091-TX092)
CREATE TABLE capital_wip_projects (
  id                  UUID PRIMARY KEY,
  tenant_id           UUID NOT NULL REFERENCES tenants(id),
  number              TEXT NOT NULL,
  title               TEXT NOT NULL,
  cwip_account_id     UUID NOT NULL,
  target_account_id   UUID NOT NULL,
  budget_kobo         BIGINT CHECK (budget_kobo IS NULL OR budget_kobo > 0),
  accumulated_kobo    BIGINT NOT NULL DEFAULT 0 CHECK (accumulated_kobo >= 0),
  status              TEXT NOT NULL DEFAULT 'in_progress' CHECK (status IN ('in_progress', 'commissioned', 'cancelled')),
  commissioned_date   DATE,
  commission_entry_id UUID,
  notes               TEXT,
  created_by          UUID REFERENCES users(id),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, number),
  FOREIGN KEY (tenant_id, cwip_account_id) REFERENCES accounts (tenant_id, id),
  FOREIGN KEY (tenant_id, target_account_id) REFERENCES accounts (tenant_id, id),
  FOREIGN KEY (tenant_id, commission_entry_id) REFERENCES journal_entries (tenant_id, id)
);

-- ------------------------------------------------------------------ PPE Revaluation & Impairment (AT98, TX094-TX095)
CREATE TABLE asset_revaluations (
  id               UUID PRIMARY KEY,
  tenant_id        UUID NOT NULL REFERENCES tenants(id),
  number           TEXT NOT NULL,
  kind             TEXT NOT NULL CHECK (kind IN ('revaluation_up', 'impairment')),
  asset_account_id UUID NOT NULL,
  valuation_date   DATE NOT NULL,
  amount_kobo      BIGINT NOT NULL CHECK (amount_kobo > 0),
  valuer           TEXT NOT NULL,
  basis            TEXT NOT NULL,
  entry_id         UUID NOT NULL,
  created_by       UUID REFERENCES users(id),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, number),
  FOREIGN KEY (tenant_id, asset_account_id) REFERENCES accounts (tenant_id, id),
  FOREIGN KEY (tenant_id, entry_id) REFERENCES journal_entries (tenant_id, id)
);

-- RLS & GRANTs for all 6 tables
DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'cost_allocation_profiles',
    'cost_allocation_runs',
    'lease_contracts',
    'lease_events',
    'capital_wip_projects',
    'asset_revaluations'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY platform_read ON %I FOR SELECT TO barakah_platform USING (true)', t);
    EXECUTE format('GRANT SELECT ON %I TO barakah_platform', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO barakah_app', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I FOR ALL TO barakah_app
      USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
      WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)$p$, t);
  END LOOP;
END $$;
