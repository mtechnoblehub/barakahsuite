-- 0128_foundation_donated_items.sql
-- Zakah & Waqf: what a donation was (money, cash, items or something else, with a description), a stock
-- list of donated items kept by quantity and unit of measure (no prices), and the record of items given
-- out, either to one beneficiary or to a group (a cluster) such as a village or a camp.

-- 1. What was given --------------------------------------------------------------------------------
ALTER TABLE islamic_donations
  ADD COLUMN IF NOT EXISTS donation_kind text NOT NULL DEFAULT 'money'
    CHECK (donation_kind IN ('money', 'cash', 'items', 'other')),
  ADD COLUMN IF NOT EXISTS description text CHECK (description IS NULL OR char_length(description) <= 500);
UPDATE islamic_donations SET donation_kind = 'cash' WHERE method = 'cash' AND donation_kind = 'money';
UPDATE islamic_donations SET donation_kind = 'items' WHERE method = 'in_kind' AND donation_kind = 'money';

-- Items are counted, not priced: a gift of items or other help may carry no money value.
ALTER TABLE islamic_donations DROP CONSTRAINT IF EXISTS islamic_donations_amount_kobo_check;
ALTER TABLE islamic_donations ADD CONSTRAINT islamic_donations_amount_kobo_check
  CHECK (amount_kobo > 0 OR (amount_kobo = 0 AND donation_kind IN ('items', 'other')));

-- 2. Donated items, by unit of measure -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS foundation_stock_items (
  id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   UUID        NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name        TEXT        NOT NULL CHECK (char_length(btrim(name)) BETWEEN 2 AND 120),
  unit        TEXT        NOT NULL CHECK (char_length(btrim(unit)) BETWEEN 1 AND 30),
  category    TEXT        CHECK (category IS NULL OR char_length(category) <= 60),
  description TEXT        CHECK (description IS NULL OR char_length(description) <= 300),
  is_active   BOOLEAN     NOT NULL DEFAULT true,
  created_by  UUID        REFERENCES users(id),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS foundation_stock_items_name_uidx
  ON foundation_stock_items (tenant_id, lower(btrim(name)), lower(btrim(unit)));

-- 3. Items given out -------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS foundation_item_issues (
  id               UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        UUID        NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  issue_no         TEXT        NOT NULL,
  recipient_type   TEXT        NOT NULL CHECK (recipient_type IN ('individual', 'cluster')),
  beneficiary_id   UUID,
  cluster_name     TEXT        CHECK (cluster_name IS NULL OR char_length(cluster_name) <= 160),
  cluster_size     INTEGER     CHECK (cluster_size IS NULL OR cluster_size BETWEEN 1 AND 1000000),
  location         TEXT        CHECK (location IS NULL OR char_length(location) <= 200),
  project_id       UUID,
  issue_date       DATE        NOT NULL,
  purpose          TEXT        NOT NULL CHECK (char_length(btrim(purpose)) BETWEEN 3 AND 500),
  created_by       UUID        REFERENCES users(id),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, issue_no),
  FOREIGN KEY (tenant_id, beneficiary_id) REFERENCES islamic_beneficiaries(tenant_id, id),
  FOREIGN KEY (tenant_id, project_id) REFERENCES projects(tenant_id, id),
  CHECK (
    (recipient_type = 'individual' AND beneficiary_id IS NOT NULL)
    OR (recipient_type = 'cluster' AND cluster_name IS NOT NULL AND cluster_size IS NOT NULL)
  )
);

-- 4. Every movement in or out ----------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS foundation_stock_moves (
  id          UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   UUID          NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  item_id     UUID          NOT NULL,
  direction   TEXT          NOT NULL CHECK (direction IN ('in', 'out')),
  quantity    NUMERIC(14,3) NOT NULL CHECK (quantity > 0),
  donation_id UUID,
  issue_id    UUID,
  move_date   DATE          NOT NULL,
  created_by  UUID          REFERENCES users(id),
  created_at  TIMESTAMPTZ   NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, item_id) REFERENCES foundation_stock_items(tenant_id, id),
  FOREIGN KEY (tenant_id, donation_id) REFERENCES islamic_donations(tenant_id, id),
  FOREIGN KEY (tenant_id, issue_id) REFERENCES foundation_item_issues(tenant_id, id),
  CHECK ((direction = 'in') = (donation_id IS NOT NULL)),
  CHECK ((direction = 'out') = (issue_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS foundation_stock_moves_item_idx ON foundation_stock_moves (tenant_id, item_id);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['foundation_stock_items', 'foundation_item_issues', 'foundation_stock_moves'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I FOR ALL TO barakah_app
      USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
      WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)$p$, t);
    EXECUTE format('DROP POLICY IF EXISTS platform_read ON %I', t);
    EXECUTE format('CREATE POLICY platform_read ON %I FOR SELECT TO barakah_platform USING (true)', t);
    EXECUTE format('GRANT SELECT ON %I TO barakah_platform', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON foundation_stock_items TO barakah_app;
GRANT SELECT, INSERT ON foundation_item_issues TO barakah_app;
GRANT SELECT, INSERT ON foundation_stock_moves TO barakah_app;
