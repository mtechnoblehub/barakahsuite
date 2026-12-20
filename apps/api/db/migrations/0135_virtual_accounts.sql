-- Virtual accounts. When a business signs up it chooses a partner Islamic bank, and a dedicated account number is
-- opened for it through the virtual account provider (Mtech). Money paid into that number is reported back by the
-- provider, and each payment is recorded against the business.

-- The partner banks a business can choose from. Staff switch them on and off in the Admin Console. A bank is only
-- offered when it is switched on AND the server has a provider connection for it (see the MTECH_* settings).
CREATE TABLE virtual_account_banks (
  key         TEXT PRIMARY KEY CHECK (key ~ '^[a-z0-9_]{2,40}$'),
  name        TEXT NOT NULL CHECK (length(btrim(name)) BETWEEN 2 AND 100),
  enabled     BOOLEAN NOT NULL DEFAULT false,
  sort_order  INTEGER NOT NULL DEFAULT 100,
  updated_by  UUID,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO virtual_account_banks (key, name, enabled, sort_order) VALUES
  ('lotus', 'Lotus Bank', true, 10),
  ('jaiz', 'Jaiz Bank', true, 20),
  ('taj', 'TAJBank', true, 30),
  ('alternative', 'The Alternative Bank', true, 40)
ON CONFLICT (key) DO NOTHING;
GRANT SELECT ON virtual_account_banks TO barakah_app, barakah_worker;
GRANT SELECT, UPDATE ON virtual_account_banks TO barakah_platform;

-- A business's virtual account. One per business for now. It starts 'pending' (made in the sign-up transaction)
-- and becomes 'active' once the provider has issued the number; a failed attempt is retried in the background.
CREATE TABLE virtual_accounts (
  id                  UUID PRIMARY KEY,
  tenant_id           UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  bank_key            TEXT NOT NULL REFERENCES virtual_account_banks(key),
  provider            TEXT NOT NULL,
  status              TEXT NOT NULL DEFAULT 'pending'
                        CHECK (status IN ('pending', 'active', 'failed', 'suspended', 'closed')),
  account_name        TEXT NOT NULL CHECK (length(btrim(account_name)) BETWEEN 1 AND 160),
  account_number      TEXT UNIQUE CHECK (account_number IS NULL OR account_number ~ '^[0-9]{6,20}$'),
  provider_account_id TEXT,
  reference           TEXT NOT NULL UNIQUE,  -- ours, sent to the provider: BVA-<tenant id>
  attempts            INTEGER NOT NULL DEFAULT 0,
  last_error          TEXT,
  next_attempt_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  provisioned_at      TIMESTAMPTZ,
  created_by          UUID REFERENCES users(id),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id),
  UNIQUE (tenant_id, id),
  CHECK ((status = 'active') <= (account_number IS NOT NULL))
);
CREATE INDEX virtual_accounts_retry_idx ON virtual_accounts (next_attempt_at) WHERE status IN ('pending', 'failed');

-- Which business an account number belongs to. The provider's notices name only the account number, so this is
-- read before the business is known. It holds nothing else.
CREATE TABLE virtual_account_directory (
  account_number TEXT PRIMARY KEY,
  tenant_id      UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  bank_key       TEXT NOT NULL
);
ALTER TABLE virtual_account_directory ENABLE ROW LEVEL SECURITY;
ALTER TABLE virtual_account_directory FORCE ROW LEVEL SECURITY;
-- A business writes only its own numbers ...
CREATE POLICY tenant_isolation ON virtual_account_directory FOR ALL TO barakah_app
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
-- ... but any number may be looked up, deliberately: a provider notice arrives before the business is known.
CREATE POLICY lookup ON virtual_account_directory FOR SELECT TO barakah_app USING (true);
CREATE POLICY platform_read ON virtual_account_directory FOR SELECT TO barakah_platform USING (true);
CREATE POLICY worker_scan ON virtual_account_directory FOR SELECT TO barakah_worker USING (true);
GRANT SELECT, INSERT ON virtual_account_directory TO barakah_app;
GRANT SELECT ON virtual_account_directory TO barakah_worker, barakah_platform;

-- Money paid into a virtual account, as the provider reports it. Keyed by the provider's own payment id, so a
-- payment reported twice (a webhook and the periodic sync) is recorded once. Only the status may change later.
CREATE TABLE virtual_account_payments (
  id                  UUID PRIMARY KEY,
  tenant_id           UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  virtual_account_id  UUID NOT NULL,
  provider            TEXT NOT NULL,
  provider_payment_id TEXT NOT NULL,
  payer_name          TEXT,
  reference           TEXT,
  amount              BIGINT NOT NULL CHECK (amount > 0),  -- kobo
  currency            CHAR(3) NOT NULL DEFAULT 'NGN',
  status              TEXT NOT NULL CHECK (status IN ('received', 'review', 'reversed')),
  received_at         TIMESTAMPTZ NOT NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (provider, provider_payment_id),
  FOREIGN KEY (tenant_id, virtual_account_id) REFERENCES virtual_accounts (tenant_id, id)
);
CREATE INDEX virtual_account_payments_tenant_idx ON virtual_account_payments (tenant_id, received_at DESC);

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['virtual_accounts', 'virtual_account_payments']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I FOR ALL TO barakah_app
      USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
      WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)$p$, t);
    EXECUTE format('CREATE POLICY platform_read ON %I FOR SELECT TO barakah_platform USING (true)', t);
    EXECUTE format('CREATE POLICY worker_scan ON %I FOR SELECT TO barakah_worker USING (true)', t);
    EXECUTE format('GRANT SELECT ON %I TO barakah_platform, barakah_worker', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON virtual_accounts, virtual_account_payments TO barakah_app;
