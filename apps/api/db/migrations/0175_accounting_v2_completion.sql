-- Accounting module v2.0, phase 22: Final v2.0 completion
-- Report snapshots & prior-period restatements (AT69), Manufacturing/WIP batches (AT60, TX083-TX086),
-- Intangible development vs research schedule (AT63, TX098-TX100), and Group acquisitions/goodwill (IFRS 3).

-- ------------------------------------------------------------------ report snapshots & restatements (AT69)
CREATE TABLE report_snapshots (
  id                  UUID PRIMARY KEY,
  tenant_id           UUID NOT NULL REFERENCES tenants(id),
  number              TEXT NOT NULL,
  statement_type      TEXT NOT NULL CHECK (statement_type IN ('profit_and_loss', 'balance_sheet', 'cash_flow', 'oci', 'trial_balance')),
  period_label        TEXT NOT NULL,
  from_date           DATE,
  as_of_date          DATE NOT NULL,
  accounting_framework TEXT NOT NULL,
  version             SMALLINT NOT NULL DEFAULT 1 CHECK (version >= 1),
  restates_id         UUID,
  restatement_reason  TEXT,
  payload             JSONB NOT NULL,
  status              TEXT NOT NULL DEFAULT 'signed_off' CHECK (status IN ('signed_off', 'restated')),
  signed_off_by       UUID REFERENCES users(id),
  signed_off_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, number),
  FOREIGN KEY (tenant_id, restates_id) REFERENCES report_snapshots (tenant_id, id),
  UNIQUE (tenant_id, id)
);

-- ------------------------------------------------------------------ manufacturing / WIP batches (AT60, TX083-TX086)
CREATE TABLE production_batches (
  id                  UUID PRIMARY KEY,
  tenant_id           UUID NOT NULL REFERENCES tenants(id),
  number              TEXT NOT NULL,
  product_name        TEXT NOT NULL,
  start_date          DATE NOT NULL,
  completed_date      DATE,
  raw_materials_kobo  BIGINT NOT NULL DEFAULT 0 CHECK (raw_materials_kobo >= 0),
  overhead_kobo       BIGINT NOT NULL DEFAULT 0 CHECK (overhead_kobo >= 0),
  finished_goods_kobo BIGINT NOT NULL DEFAULT 0 CHECK (finished_goods_kobo >= 0),
  abnormal_waste_kobo BIGINT NOT NULL DEFAULT 0 CHECK (abnormal_waste_kobo >= 0),
  status              TEXT NOT NULL DEFAULT 'in_progress' CHECK (status IN ('in_progress', 'completed')),
  notes               TEXT,
  created_by          UUID REFERENCES users(id),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, number)
);

-- ------------------------------------------------------------------ intangible R&D schedule (AT63, TX098-TX100)
CREATE TABLE intangible_projects (
  id                 UUID PRIMARY KEY,
  tenant_id          UUID NOT NULL REFERENCES tenants(id),
  number             TEXT NOT NULL,
  title              TEXT NOT NULL,
  phase              TEXT NOT NULL CHECK (phase IN ('research', 'development', 'in_use')),
  criteria_met       BOOLEAN NOT NULL DEFAULT false,
  criteria_evidence  TEXT,
  useful_life_months SMALLINT CHECK (useful_life_months IS NULL OR (useful_life_months >= 1 AND useful_life_months <= 240)),
  expensed_kobo      BIGINT NOT NULL DEFAULT 0 CHECK (expensed_kobo >= 0),
  capitalised_kobo   BIGINT NOT NULL DEFAULT 0 CHECK (capitalised_kobo >= 0),
  amortised_kobo     BIGINT NOT NULL DEFAULT 0 CHECK (amortised_kobo >= 0),
  created_by         UUID REFERENCES users(id),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, number)
);

-- ------------------------------------------------------------------ group business combinations & goodwill (IFRS 3)
CREATE TABLE group_acquisitions (
  id                     UUID PRIMARY KEY,
  tenant_id              UUID NOT NULL REFERENCES tenants(id),
  number                 TEXT NOT NULL,
  subsidiary_name        TEXT NOT NULL,
  acquisition_date       DATE NOT NULL,
  ownership_bp           INTEGER NOT NULL CHECK (ownership_bp BETWEEN 5001 AND 10000),
  consideration_kobo     BIGINT NOT NULL CHECK (consideration_kobo >= 0),
  nci_kobo               BIGINT NOT NULL DEFAULT 0 CHECK (nci_kobo >= 0),
  net_assets_fv_kobo     BIGINT NOT NULL,
  goodwill_kobo          BIGINT NOT NULL DEFAULT 0 CHECK (goodwill_kobo >= 0),
  bargain_purchase_kobo  BIGINT NOT NULL DEFAULT 0 CHECK (bargain_purchase_kobo >= 0),
  notes                  TEXT,
  created_by             UUID REFERENCES users(id),
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, number)
);

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'report_snapshots',
    'production_batches',
    'intangible_projects',
    'group_acquisitions'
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
