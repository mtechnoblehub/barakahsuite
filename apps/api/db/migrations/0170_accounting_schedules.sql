-- Accounting module v2.0, phase 16: automated accounting schedules (prepayments, deferred revenue,
-- accruals, deferred grants) and provisions/warranties with roll-forwards (AT55-AT58, TX051-TX058, TX068-TX072, TX080-TX082).

-- ------------------------------------------------------------------ accounting schedules
CREATE TABLE accounting_schedules (
  id                     UUID PRIMARY KEY,
  tenant_id              UUID NOT NULL REFERENCES tenants(id),
  number                 TEXT NOT NULL,
  kind                   TEXT NOT NULL CHECK (kind IN (
                           'prepayment',
                           'deferred_revenue',
                           'accrued_expense',
                           'accrued_income',
                           'deferred_grant'
                         )),
  title                  TEXT NOT NULL,
  contact_id             UUID,
  balance_account_id     UUID NOT NULL,
  recognition_account_id UUID NOT NULL,
  total_kobo             BIGINT NOT NULL CHECK (total_kobo > 0),
  recognised_kobo        BIGINT NOT NULL DEFAULT 0 CHECK (recognised_kobo >= 0),
  start_date             DATE NOT NULL,
  end_date               DATE NOT NULL,
  periods                SMALLINT NOT NULL CHECK (periods >= 1 AND periods <= 120),
  status                 TEXT NOT NULL DEFAULT 'active'
                         CHECK (status IN ('active', 'completed', 'cancelled')),
  initial_entry_id       UUID,
  notes                  TEXT,
  created_by             UUID REFERENCES users(id),
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, number),
  FOREIGN KEY (tenant_id, contact_id) REFERENCES contacts (tenant_id, id),
  FOREIGN KEY (tenant_id, balance_account_id) REFERENCES accounts (tenant_id, id),
  FOREIGN KEY (tenant_id, recognition_account_id) REFERENCES accounts (tenant_id, id),
  FOREIGN KEY (tenant_id, initial_entry_id) REFERENCES journal_entries (tenant_id, id)
);

CREATE INDEX accounting_schedules_tenant_idx
  ON accounting_schedules (tenant_id, kind, status, start_date DESC);

ALTER TABLE accounting_schedules ENABLE ROW LEVEL SECURITY;
ALTER TABLE accounting_schedules FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON accounting_schedules FOR ALL TO barakah_app
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY platform_read ON accounting_schedules FOR SELECT TO barakah_platform USING (true);
GRANT SELECT ON accounting_schedules TO barakah_platform;
GRANT SELECT, INSERT, UPDATE ON accounting_schedules TO barakah_app;

CREATE TABLE accounting_schedule_lines (
  id                UUID PRIMARY KEY,
  tenant_id         UUID NOT NULL REFERENCES tenants(id),
  schedule_id       UUID NOT NULL,
  period_index      SMALLINT NOT NULL CHECK (period_index >= 1),
  due_date          DATE NOT NULL,
  amount_kobo       BIGINT NOT NULL CHECK (amount_kobo > 0),
  status            TEXT NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending', 'posted', 'reversed', 'cancelled')),
  entry_id          UUID,
  reversal_entry_id UUID,
  reversal_reason   TEXT,
  posted_at         TIMESTAMPTZ,
  posted_by         UUID REFERENCES users(id),
  UNIQUE (tenant_id, schedule_id, period_index),
  FOREIGN KEY (tenant_id, schedule_id) REFERENCES accounting_schedules (tenant_id, id),
  FOREIGN KEY (tenant_id, entry_id) REFERENCES journal_entries (tenant_id, id),
  FOREIGN KEY (tenant_id, reversal_entry_id) REFERENCES journal_entries (tenant_id, id)
);

CREATE INDEX accounting_schedule_lines_due_idx
  ON accounting_schedule_lines (tenant_id, status, due_date);

ALTER TABLE accounting_schedule_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE accounting_schedule_lines FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON accounting_schedule_lines FOR ALL TO barakah_app
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY platform_read ON accounting_schedule_lines FOR SELECT TO barakah_platform USING (true);
GRANT SELECT ON accounting_schedule_lines TO barakah_platform;
GRANT SELECT, INSERT, UPDATE ON accounting_schedule_lines TO barakah_app;

-- ------------------------------------------------------------------ provisions & warranties (AT58)
CREATE TABLE accounting_provisions (
  id                   UUID PRIMARY KEY,
  tenant_id            UUID NOT NULL REFERENCES tenants(id),
  number               TEXT NOT NULL,
  kind                 TEXT NOT NULL CHECK (kind IN ('general', 'warranty', 'litigation', 'employee_benefit')),
  title                TEXT NOT NULL,
  provision_account_id UUID NOT NULL,
  expense_account_id   UUID NOT NULL,
  initial_kobo         BIGINT NOT NULL CHECK (initial_kobo > 0),
  carrying_kobo        BIGINT NOT NULL CHECK (carrying_kobo >= 0),
  recognition_date     DATE NOT NULL,
  status               TEXT NOT NULL DEFAULT 'open'
                       CHECK (status IN ('open', 'settled', 'released')),
  notes                TEXT,
  created_by           UUID REFERENCES users(id),
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, number),
  FOREIGN KEY (tenant_id, provision_account_id) REFERENCES accounts (tenant_id, id),
  FOREIGN KEY (tenant_id, expense_account_id) REFERENCES accounts (tenant_id, id)
);

CREATE INDEX accounting_provisions_tenant_idx
  ON accounting_provisions (tenant_id, kind, status, recognition_date DESC);

ALTER TABLE accounting_provisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE accounting_provisions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON accounting_provisions FOR ALL TO barakah_app
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY platform_read ON accounting_provisions FOR SELECT TO barakah_platform USING (true);
GRANT SELECT ON accounting_provisions TO barakah_platform;
GRANT SELECT, INSERT, UPDATE ON accounting_provisions TO barakah_app;

CREATE TABLE accounting_provision_movements (
  id                UUID PRIMARY KEY,
  tenant_id         UUID NOT NULL REFERENCES tenants(id),
  provision_id      UUID NOT NULL,
  kind              TEXT NOT NULL CHECK (kind IN ('recognise', 'increase', 'utilise', 'release')),
  movement_date     DATE NOT NULL,
  amount_kobo       BIGINT NOT NULL CHECK (amount_kobo > 0),
  offset_account_id UUID NOT NULL,
  description       TEXT NOT NULL,
  entry_id          UUID NOT NULL,
  created_by        UUID REFERENCES users(id),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, provision_id) REFERENCES accounting_provisions (tenant_id, id),
  FOREIGN KEY (tenant_id, offset_account_id) REFERENCES accounts (tenant_id, id),
  FOREIGN KEY (tenant_id, entry_id) REFERENCES journal_entries (tenant_id, id)
);

CREATE INDEX accounting_provision_movements_prov_idx
  ON accounting_provision_movements (tenant_id, provision_id, movement_date DESC, created_at DESC);

ALTER TABLE accounting_provision_movements ENABLE ROW LEVEL SECURITY;
ALTER TABLE accounting_provision_movements FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON accounting_provision_movements FOR ALL TO barakah_app
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY platform_read ON accounting_provision_movements FOR SELECT TO barakah_platform USING (true);
GRANT SELECT ON accounting_provision_movements TO barakah_platform;
GRANT SELECT, INSERT ON accounting_provision_movements TO barakah_app;
