-- Accounting module v2.0, phase 20: Institutional Islamic Finance (AAOIFI FAS 45, FAS 46, FAS 47)
-- Quasi-equity investment accounts (AT85, TX201-TX202), Investment pools, inter-pool transfers & PER/IRR reserves
-- (AT84, TX204-TX205), and Off-balance-sheet AUM custody register (AT86, TX203).

-- ------------------------------------------------------------------ investment pools (FAS 47, AT84)
CREATE TABLE investment_pools (
  id                   UUID PRIMARY KEY,
  tenant_id            UUID NOT NULL REFERENCES tenants(id),
  number               TEXT NOT NULL,
  name                 TEXT NOT NULL,
  mandate              TEXT NOT NULL CHECK (mandate IN ('unrestricted', 'restricted')),
  asset_account_id     UUID NOT NULL,
  carrying_kobo        BIGINT NOT NULL DEFAULT 0 CHECK (carrying_kobo >= 0),
  per_balance_kobo     BIGINT NOT NULL DEFAULT 0 CHECK (per_balance_kobo >= 0),
  irr_balance_kobo     BIGINT NOT NULL DEFAULT 0 CHECK (irr_balance_kobo >= 0),
  shariah_approval_ref TEXT NOT NULL,
  status               TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'closed')),
  notes                TEXT,
  created_by           UUID REFERENCES users(id),
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, number),
  FOREIGN KEY (tenant_id, asset_account_id) REFERENCES accounts (tenant_id, id)
);

CREATE TABLE investment_pool_transfers (
  id                  UUID PRIMARY KEY,
  tenant_id           UUID NOT NULL REFERENCES tenants(id),
  number              TEXT NOT NULL,
  source_pool_id      UUID NOT NULL,
  destination_pool_id UUID NOT NULL,
  transfer_date       DATE NOT NULL,
  amount_kobo         BIGINT NOT NULL CHECK (amount_kobo > 0),
  valuation_basis     TEXT NOT NULL,
  entry_id            UUID NOT NULL,
  created_by          UUID REFERENCES users(id),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (source_pool_id <> destination_pool_id),
  UNIQUE (tenant_id, number),
  FOREIGN KEY (tenant_id, source_pool_id) REFERENCES investment_pools (tenant_id, id),
  FOREIGN KEY (tenant_id, destination_pool_id) REFERENCES investment_pools (tenant_id, id),
  FOREIGN KEY (tenant_id, entry_id) REFERENCES journal_entries (tenant_id, id)
);

CREATE TABLE investment_pool_reserves (
  id                UUID PRIMARY KEY,
  tenant_id         UUID NOT NULL REFERENCES tenants(id),
  pool_id           UUID NOT NULL,
  reserve_type      TEXT NOT NULL CHECK (reserve_type IN ('per', 'irr')),
  allocation_date   DATE NOT NULL,
  amount_kobo       BIGINT NOT NULL CHECK (amount_kobo > 0),
  source_account_id UUID NOT NULL,
  beneficiary_note  TEXT NOT NULL,
  shariah_ref       TEXT NOT NULL,
  entry_id          UUID NOT NULL,
  created_by        UUID REFERENCES users(id),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, pool_id) REFERENCES investment_pools (tenant_id, id),
  FOREIGN KEY (tenant_id, source_account_id) REFERENCES accounts (tenant_id, id),
  FOREIGN KEY (tenant_id, entry_id) REFERENCES journal_entries (tenant_id, id)
);

-- ------------------------------------------------------------------ quasi-equity accounts (FAS 45, AT85)
CREATE TABLE quasi_equity_accounts (
  id              UUID PRIMARY KEY,
  tenant_id       UUID NOT NULL REFERENCES tenants(id),
  number          TEXT NOT NULL,
  investor_name   TEXT NOT NULL,
  pool_id         UUID,
  mandate         TEXT NOT NULL CHECK (mandate IN ('unrestricted', 'restricted')),
  profit_share_bp INTEGER NOT NULL CHECK (profit_share_bp BETWEEN 1 AND 10000),
  balance_kobo    BIGINT NOT NULL DEFAULT 0 CHECK (balance_kobo >= 0),
  shariah_ref     TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'redeemed')),
  created_by      UUID REFERENCES users(id),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, number),
  FOREIGN KEY (tenant_id, pool_id) REFERENCES investment_pools (tenant_id, id)
);

CREATE TABLE quasi_equity_movements (
  id            UUID PRIMARY KEY,
  tenant_id     UUID NOT NULL REFERENCES tenants(id),
  account_id    UUID NOT NULL,
  kind          TEXT NOT NULL CHECK (kind IN ('subscription', 'redemption')),
  movement_date DATE NOT NULL,
  amount_kobo   BIGINT NOT NULL CHECK (amount_kobo > 0),
  entry_id      UUID NOT NULL,
  notes         TEXT,
  created_by    UUID REFERENCES users(id),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, account_id) REFERENCES quasi_equity_accounts (tenant_id, id),
  FOREIGN KEY (tenant_id, entry_id) REFERENCES journal_entries (tenant_id, id)
);

-- ------------------------------------------------------------------ off-balance-sheet AUM custody (FAS 46, AT86)
CREATE TABLE aum_custody_holdings (
  id                UUID PRIMARY KEY,
  tenant_id         UUID NOT NULL REFERENCES tenants(id),
  number            TEXT NOT NULL,
  client_name       TEXT NOT NULL,
  custodian_name    TEXT NOT NULL,
  asset_description TEXT NOT NULL,
  mandate           TEXT NOT NULL,
  units             NUMERIC(20, 6) NOT NULL CHECK (units >= 0),
  valuation_kobo    BIGINT NOT NULL CHECK (valuation_kobo >= 0),
  valuation_date    DATE NOT NULL,
  earned_fees_kobo  BIGINT NOT NULL DEFAULT 0 CHECK (earned_fees_kobo >= 0),
  status            TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'closed')),
  notes             TEXT,
  created_by        UUID REFERENCES users(id),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, number)
);

-- RLS & GRANTs for all 6 tables
DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'investment_pools',
    'investment_pool_transfers',
    'investment_pool_reserves',
    'quasi_equity_accounts',
    'quasi_equity_movements',
    'aum_custody_holdings'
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
