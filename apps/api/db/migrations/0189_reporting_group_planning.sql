-- Batch E of the accounting gaps: records behind the statements (going concern, shares, operations given up), companies
-- owned in part, what is promised against a budget, and a cash forecast by date.

CREATE TABLE going_concern_assessments (
  id           UUID PRIMARY KEY,
  tenant_id    UUID NOT NULL REFERENCES tenants(id),
  year_end     DATE NOT NULL,
  conclusion   TEXT NOT NULL CHECK (conclusion IN ('going_concern', 'material_uncertainty', 'not_going_concern')),
  covers_until DATE NOT NULL,
  basis        TEXT NOT NULL,
  plans        TEXT,
  indicators   JSONB NOT NULL,
  prepared_by  UUID REFERENCES users(id),
  approved_by  UUID REFERENCES users(id),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (covers_until > year_end)
);
CREATE INDEX going_concern_idx ON going_concern_assessments (tenant_id, year_end, created_at DESC);

-- A part of the business sold or being given up. Its result is shown apart from the day it is classified, for the
-- earlier periods shown beside it too.
CREATE TABLE discontinued_operations (
  id            UUID PRIMARY KEY,
  tenant_id     UUID NOT NULL REFERENCES tenants(id),
  name          TEXT NOT NULL,
  dimension     TEXT NOT NULL CHECK (dimension IN ('branch', 'department', 'project')),
  ref_id        UUID NOT NULL,
  classified_on DATE NOT NULL,
  reason        TEXT NOT NULL,
  ended_on      DATE,
  withdrawn_at  TIMESTAMPTZ,
  created_by    UUID REFERENCES users(id),
  approved_by   UUID REFERENCES users(id),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX discontinued_operations_one_idx ON discontinued_operations (tenant_id, dimension, ref_id)
  WHERE withdrawn_at IS NULL;

-- Ordinary shares: issued and bought back by number, given free or split by how many there are for each held before.
CREATE TABLE share_events (
  id          UUID PRIMARY KEY,
  tenant_id   UUID NOT NULL REFERENCES tenants(id),
  kind        TEXT NOT NULL CHECK (kind IN ('issue', 'buyback', 'bonus', 'split')),
  event_date  DATE NOT NULL,
  shares      BIGINT CHECK (shares > 0),
  ratio_new   INTEGER CHECK (ratio_new > 0),
  ratio_old   INTEGER CHECK (ratio_old > 0),
  note        TEXT,
  removed_at  TIMESTAMPTZ,
  created_by  UUID REFERENCES users(id),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((kind IN ('issue', 'buyback')) = (shares IS NOT NULL)),
  CHECK ((kind IN ('bonus', 'split')) = (ratio_new IS NOT NULL AND ratio_old IS NOT NULL))
);
CREATE INDEX share_events_idx ON share_events (tenant_id, event_date);
-- Options and convertibles: the extra shares there would be, and what profit would no longer have to pay.
CREATE TABLE potential_shares (
  id                   UUID PRIMARY KEY,
  tenant_id            UUID NOT NULL REFERENCES tenants(id),
  name                 TEXT NOT NULL,
  extra_shares         BIGINT NOT NULL CHECK (extra_shares > 0),
  yearly_earnings_kobo BIGINT NOT NULL DEFAULT 0 CHECK (yearly_earnings_kobo >= 0),
  from_date            DATE NOT NULL,
  to_date              DATE,
  removed_at           TIMESTAMPTZ,
  created_by           UUID REFERENCES users(id),
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (to_date >= from_date)
);

-- An associate counts from the day the stake was bought.
ALTER TABLE group_links ADD COLUMN owned_from DATE;

-- What a request is meant to be spent on, so it can be held against that budget line until it is paid.
ALTER TABLE requisitions ADD COLUMN account_id UUID,
  ADD CONSTRAINT requisitions_account_fk FOREIGN KEY (tenant_id, account_id) REFERENCES accounts (tenant_id, id);

-- Money expected that no document says yet, and the assumptions of each forecast.
CREATE TABLE cash_forecast_items (
  id          UUID PRIMARY KEY,
  tenant_id   UUID NOT NULL REFERENCES tenants(id),
  label       TEXT NOT NULL,
  direction   TEXT NOT NULL CHECK (direction IN ('in', 'out')),
  amount_kobo BIGINT NOT NULL CHECK (amount_kobo > 0),
  due_date    DATE NOT NULL,
  repeats     TEXT NOT NULL DEFAULT 'once' CHECK (repeats IN ('once', 'monthly')),
  until_date  DATE,
  removed_at  TIMESTAMPTZ,
  created_by  UUID REFERENCES users(id),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE cash_forecast_scenarios (
  id           UUID PRIMARY KEY,
  tenant_id    UUID NOT NULL REFERENCES tenants(id),
  name         TEXT NOT NULL,
  collect_bp   INTEGER NOT NULL CHECK (collect_bp BETWEEN 0 AND 10000),
  collect_late INTEGER NOT NULL CHECK (collect_late BETWEEN 0 AND 180),
  pay_late     INTEGER NOT NULL CHECK (pay_late BETWEEN 0 AND 180),
  costs_bp     INTEGER NOT NULL CHECK (costs_bp BETWEEN -10000 AND 20000),
  removed_at   TIMESTAMPTZ,
  created_by   UUID REFERENCES users(id),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX cash_forecast_scenarios_name_idx ON cash_forecast_scenarios (tenant_id, lower(name))
  WHERE removed_at IS NULL;

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['going_concern_assessments', 'discontinued_operations', 'share_events', 'potential_shares',
                           'cash_forecast_items', 'cash_forecast_scenarios']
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
