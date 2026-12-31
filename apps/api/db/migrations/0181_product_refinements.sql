-- Product refinements:
-- 1. Admin-controlled feature toggles on tenant_settings (till_count_enabled, cooperative_enabled)
-- 2. External (non-system) invoice-linked commission expenses
-- 3. Marketplace integrations (Jumia, Jiji, etc.) linked to Invoice, Inventory & Receipt
-- 4. Barakah Suite Cooperative membership & Savings (including Ajo collection)

ALTER TABLE tenant_settings
  ADD COLUMN IF NOT EXISTS till_count_enabled  BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS cooperative_enabled BOOLEAN NOT NULL DEFAULT false;

GRANT UPDATE (till_count_enabled, cooperative_enabled, updated_at) ON tenant_settings TO barakah_platform;

CREATE POLICY platform_update_tenant_settings ON tenant_settings
  FOR UPDATE TO barakah_platform
  USING (true) WITH CHECK (true);

-- External (non-system) commission payouts attached to a specific sales invoice
CREATE TABLE external_commissions (
  id                 UUID PRIMARY KEY,
  tenant_id          UUID NOT NULL REFERENCES tenants(id),
  number             TEXT NOT NULL,
  payee_name         TEXT NOT NULL,
  payee_phone        TEXT,
  invoice_id         UUID NOT NULL,
  amount_kobo        BIGINT NOT NULL CHECK (amount_kobo > 0),
  payment_date       DATE NOT NULL,
  method             TEXT NOT NULL,
  bank_account_id    UUID,
  notes              TEXT,
  entry_id           UUID,
  created_by         UUID REFERENCES users(id),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, number),
  FOREIGN KEY (tenant_id, invoice_id) REFERENCES sales_invoices (tenant_id, id)
);

-- External marketplace integrations (Jumia, Jiji, Konga, Shopify, WooCommerce)
CREATE TABLE marketplace_integrations (
  id              UUID PRIMARY KEY,
  tenant_id       UUID NOT NULL REFERENCES tenants(id),
  provider        TEXT NOT NULL CHECK (provider IN ('jumia', 'jiji', 'konga', 'shopify', 'woocommerce')),
  store_name      TEXT NOT NULL,
  api_key_hint    TEXT,
  webhook_secret  TEXT NOT NULL,
  sync_inventory  BOOLEAN NOT NULL DEFAULT true,
  auto_invoice    BOOLEAN NOT NULL DEFAULT true,
  auto_receipt    BOOLEAN NOT NULL DEFAULT true,
  is_active       BOOLEAN NOT NULL DEFAULT true,
  last_synced_at  TIMESTAMPTZ,
  created_by      UUID REFERENCES users(id),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, provider, store_name)
);

-- Barakah Suite Cooperative membership (managed by Barakah Admin Console; orgs join as members)
CREATE TABLE barakah_coop_memberships (
  id          UUID PRIMARY KEY,
  tenant_id   UUID NOT NULL REFERENCES tenants(id),
  member_no   TEXT,
  status      TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active', 'suspended')),
  notes       TEXT,
  approved_by UUID REFERENCES platform_users(id),
  joined_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id)
);

-- Cooperative Savings & Ajo collection entries (Ajo is recorded under Savings)
CREATE TABLE barakah_coop_savings (
  id                UUID PRIMARY KEY,
  tenant_id         UUID NOT NULL REFERENCES tenants(id),
  kind              TEXT NOT NULL CHECK (kind IN ('savings', 'ajo_collection')),
  amount_kobo       BIGINT NOT NULL CHECK (amount_kobo > 0),
  contribution_date DATE NOT NULL,
  reference         TEXT,
  notes             TEXT,
  status            TEXT NOT NULL DEFAULT 'recorded' CHECK (status IN ('recorded', 'confirmed')),
  created_by        UUID REFERENCES users(id),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'external_commissions',
    'marketplace_integrations',
    'barakah_coop_memberships',
    'barakah_coop_savings'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY platform_all ON %I FOR ALL TO barakah_platform USING (true) WITH CHECK (true)', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO barakah_platform', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO barakah_app', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I FOR ALL TO barakah_app
      USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
      WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)$p$, t);
  END LOOP;
END $$;
