-- Tier 3B: Financing Instalment Schedules, Hardship/Restructuring, M01/M02 Memo Sync,
-- Takaful Operator (Tabarru' Risk Fund / Wakala / Surplus Sharing) & Islamic Unitized NAV

-- 1. Financing Contract Instalment Schedules & Hardship/Memo Link
ALTER TABLE financing_contracts
  ADD COLUMN IF NOT EXISTS hardship_status TEXT NOT NULL DEFAULT 'none'
    CHECK (hardship_status IN ('none', 'requested', 'approved_deferral', 'restructured')),
  ADD COLUMN IF NOT EXISTS hardship_reason TEXT,
  ADD COLUMN IF NOT EXISTS restructured_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS memo_record_id UUID;

CREATE TABLE IF NOT EXISTS financing_instalments (
  id              UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID        NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  contract_id     UUID        NOT NULL,
  instalment_no   INTEGER     NOT NULL CHECK (instalment_no >= 1),
  due_date        DATE        NOT NULL,
  principal_kobo  BIGINT      NOT NULL CHECK (principal_kobo >= 0),
  profit_kobo     BIGINT      NOT NULL DEFAULT 0 CHECK (profit_kobo >= 0),
  total_kobo      BIGINT      NOT NULL CHECK (total_kobo > 0),
  paid_kobo       BIGINT      NOT NULL DEFAULT 0 CHECK (paid_kobo >= 0),
  status          TEXT        NOT NULL DEFAULT 'pending' CHECK (status IN (
                    'pending', 'partially_paid', 'paid', 'overdue', 'deferred', 'restructured'
                  )),
  paid_date       DATE,
  notes           TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, contract_id) REFERENCES financing_contracts(tenant_id, id) ON DELETE CASCADE,
  UNIQUE (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS financing_instalments_contract_idx
  ON financing_instalments (tenant_id, contract_id, instalment_no);

ALTER TABLE financing_instalments ENABLE ROW LEVEL SECURITY;
ALTER TABLE financing_instalments FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON financing_instalments;
CREATE POLICY tenant_isolation ON financing_instalments FOR ALL TO barakah_app
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
DROP POLICY IF EXISTS platform_all ON financing_instalments;
CREATE POLICY platform_all ON financing_instalments FOR ALL TO barakah_platform
  USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE, DELETE ON financing_instalments TO barakah_app;
GRANT SELECT ON financing_instalments TO barakah_platform;

-- 2. Takaful Operator Perspective (AAOIFI FAS 43: Tabarru' Risk Fund, Wakala Fee, Qard Support, Surplus Sharing)
CREATE TABLE IF NOT EXISTS takaful_operator_funds (
  id                           UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id                    UUID        NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  code                         TEXT        NOT NULL,
  name                         TEXT        NOT NULL,
  model                        TEXT        NOT NULL DEFAULT 'wakala' CHECK (model IN ('wakala', 'mudarabah', 'hybrid')),
  wakala_fee_bp                INTEGER     NOT NULL DEFAULT 1500 CHECK (wakala_fee_bp BETWEEN 0 AND 5000),
  surplus_share_participant_bp INTEGER     NOT NULL DEFAULT 7000 CHECK (surplus_share_participant_bp BETWEEN 0 AND 10000),
  tabarru_balance_kobo         BIGINT      NOT NULL DEFAULT 0,
  wakala_fee_earned_kobo       BIGINT      NOT NULL DEFAULT 0,
  qard_support_kobo            BIGINT      NOT NULL DEFAULT 0 CHECK (qard_support_kobo >= 0),
  status                       TEXT        NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'closed')),
  created_by                   UUID        REFERENCES users(id),
  created_at                   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at                   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, code)
);

ALTER TABLE takaful_operator_funds ENABLE ROW LEVEL SECURITY;
ALTER TABLE takaful_operator_funds FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON takaful_operator_funds;
CREATE POLICY tenant_isolation ON takaful_operator_funds FOR ALL TO barakah_app
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
DROP POLICY IF EXISTS platform_all ON takaful_operator_funds;
CREATE POLICY platform_all ON takaful_operator_funds FOR ALL TO barakah_platform
  USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE ON takaful_operator_funds TO barakah_app;
GRANT SELECT ON takaful_operator_funds TO barakah_platform;

CREATE TABLE IF NOT EXISTS takaful_operator_transactions (
  id                UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         UUID        NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  fund_id           UUID        NOT NULL,
  txn_type          TEXT        NOT NULL CHECK (txn_type IN (
                      'contribution', 'claim_paid', 'qard_support', 'qard_repayment', 'surplus_distribution'
                    )),
  txn_date          DATE        NOT NULL,
  amount_kobo       BIGINT      NOT NULL CHECK (amount_kobo > 0),
  wakala_fee_kobo   BIGINT      NOT NULL DEFAULT 0,
  net_tabarru_kobo  BIGINT      NOT NULL DEFAULT 0,
  participant_share_kobo BIGINT NOT NULL DEFAULT 0,
  operator_share_kobo    BIGINT NOT NULL DEFAULT 0,
  counterparty      TEXT,
  description       TEXT        NOT NULL,
  created_by        UUID        REFERENCES users(id),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, fund_id) REFERENCES takaful_operator_funds(tenant_id, id) ON DELETE CASCADE,
  UNIQUE (tenant_id, id)
);

ALTER TABLE takaful_operator_transactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE takaful_operator_transactions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON takaful_operator_transactions;
CREATE POLICY tenant_isolation ON takaful_operator_transactions FOR ALL TO barakah_app
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
DROP POLICY IF EXISTS platform_all ON takaful_operator_transactions;
CREATE POLICY platform_all ON takaful_operator_transactions FOR ALL TO barakah_platform
  USING (true) WITH CHECK (true);
GRANT SELECT, INSERT ON takaful_operator_transactions TO barakah_app;
GRANT SELECT ON takaful_operator_transactions TO barakah_platform;

-- 3. Islamic Fund Manager Unitized NAV (AAOIFI FAS 14)
CREATE TABLE IF NOT EXISTS islamic_unit_funds (
  id                 UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          UUID        NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  code               TEXT        NOT NULL,
  name               TEXT        NOT NULL,
  currency           CHAR(3)     NOT NULL DEFAULT 'NGN',
  initial_nav_per_unit_kobo BIGINT NOT NULL DEFAULT 10000 CHECK (initial_nav_per_unit_kobo > 0),
  total_units_milli  BIGINT      NOT NULL DEFAULT 0 CHECK (total_units_milli >= 0),
  nav_kobo           BIGINT      NOT NULL DEFAULT 0 CHECK (nav_kobo >= 0),
  nav_per_unit_kobo  BIGINT      NOT NULL DEFAULT 10000 CHECK (nav_per_unit_kobo > 0),
  management_fee_bp  INTEGER     NOT NULL DEFAULT 150 CHECK (management_fee_bp BETWEEN 0 AND 1000),
  status             TEXT        NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'closed')),
  created_by         UUID        REFERENCES users(id),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, code)
);

ALTER TABLE islamic_unit_funds ENABLE ROW LEVEL SECURITY;
ALTER TABLE islamic_unit_funds FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON islamic_unit_funds;
CREATE POLICY tenant_isolation ON islamic_unit_funds FOR ALL TO barakah_app
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
DROP POLICY IF EXISTS platform_all ON islamic_unit_funds;
CREATE POLICY platform_all ON islamic_unit_funds FOR ALL TO barakah_platform
  USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE ON islamic_unit_funds TO barakah_app;
GRANT SELECT ON islamic_unit_funds TO barakah_platform;

CREATE TABLE IF NOT EXISTS islamic_unit_transactions (
  id                UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         UUID        NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  fund_id           UUID        NOT NULL,
  txn_type          TEXT        NOT NULL CHECK (txn_type IN (
                      'subscription', 'redemption', 'nav_valuation', 'dividend_distribution'
                    )),
  txn_date          DATE        NOT NULL,
  investor_name     TEXT,
  amount_kobo       BIGINT      NOT NULL CHECK (amount_kobo > 0),
  units_milli       BIGINT      NOT NULL DEFAULT 0,
  nav_per_unit_kobo BIGINT      NOT NULL CHECK (nav_per_unit_kobo > 0),
  notes             TEXT,
  created_by        UUID        REFERENCES users(id),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, fund_id) REFERENCES islamic_unit_funds(tenant_id, id) ON DELETE CASCADE,
  UNIQUE (tenant_id, id)
);

ALTER TABLE islamic_unit_transactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE islamic_unit_transactions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON islamic_unit_transactions;
CREATE POLICY tenant_isolation ON islamic_unit_transactions FOR ALL TO barakah_app
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
DROP POLICY IF EXISTS platform_all ON islamic_unit_transactions;
CREATE POLICY platform_all ON islamic_unit_transactions FOR ALL TO barakah_platform
  USING (true) WITH CHECK (true);
GRANT SELECT, INSERT ON islamic_unit_transactions TO barakah_app;
GRANT SELECT ON islamic_unit_transactions TO barakah_platform;
