-- Complete Central Barakah Suite Cooperative: Withdrawals, Surplus Distributions, Group Buying & Savings Confirmation

-- 1. Member Savings Withdrawal Requests
CREATE TABLE IF NOT EXISTS barakah_coop_withdrawals (
  id           UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    UUID        NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  amount_kobo  BIGINT      NOT NULL CHECK (amount_kobo > 0),
  reason       TEXT        NOT NULL,
  bank_details TEXT,
  status       TEXT        NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'paid', 'rejected')),
  decision_note TEXT,
  decided_by   UUID        REFERENCES platform_users(id),
  decided_at   TIMESTAMPTZ,
  paid_at      TIMESTAMPTZ,
  requested_by UUID        REFERENCES users(id),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 2. Central Surplus / Dividend Distributions
CREATE TABLE IF NOT EXISTS barakah_coop_distributions (
  id             UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  title          TEXT        NOT NULL,
  period_label   TEXT        NOT NULL,
  basis          TEXT        NOT NULL DEFAULT 'savings_pro_rata' CHECK (basis IN ('equal', 'savings_pro_rata')),
  total_kobo     BIGINT      NOT NULL CHECK (total_kobo > 0),
  status         TEXT        NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'distributed', 'cancelled')),
  created_by     UUID        REFERENCES platform_users(id),
  distributed_at TIMESTAMPTZ,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS barakah_coop_distribution_lines (
  id              UUID   PRIMARY KEY DEFAULT gen_random_uuid(),
  distribution_id UUID   NOT NULL REFERENCES barakah_coop_distributions(id) ON DELETE CASCADE,
  tenant_id       UUID   NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  amount_kobo     BIGINT NOT NULL CHECK (amount_kobo >= 0),
  UNIQUE (distribution_id, tenant_id)
);

-- 3. Central Group Buying / Bulk Orders
CREATE TABLE IF NOT EXISTS barakah_coop_group_orders (
  id               UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  title            TEXT        NOT NULL,
  supplier_name    TEXT        NOT NULL,
  item_description TEXT        NOT NULL,
  unit_price_kobo  BIGINT      NOT NULL CHECK (unit_price_kobo > 0),
  target_quantity  INTEGER     NOT NULL CHECK (target_quantity >= 1),
  closes_on        DATE        NOT NULL,
  status           TEXT        NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'ordered', 'delivered', 'cancelled')),
  created_by       UUID        REFERENCES platform_users(id),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS barakah_coop_group_order_pledges (
  id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id    UUID        NOT NULL REFERENCES barakah_coop_group_orders(id) ON DELETE CASCADE,
  tenant_id   UUID        NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  quantity    INTEGER     NOT NULL CHECK (quantity >= 1),
  total_kobo  BIGINT      NOT NULL CHECK (total_kobo > 0),
  notes       TEXT,
  created_by  UUID        REFERENCES users(id),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (order_id, tenant_id)
);

-- RLS Policies: barakah_platform has full control; barakah_app has strict member-scoped access
ALTER TABLE barakah_coop_withdrawals ENABLE ROW LEVEL SECURITY;
ALTER TABLE barakah_coop_withdrawals FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS platform_all ON barakah_coop_withdrawals;
CREATE POLICY platform_all ON barakah_coop_withdrawals FOR ALL TO barakah_platform USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS tenant_isolation ON barakah_coop_withdrawals;
CREATE POLICY tenant_isolation ON barakah_coop_withdrawals FOR ALL TO barakah_app
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON barakah_coop_withdrawals TO barakah_platform;
GRANT SELECT, INSERT ON barakah_coop_withdrawals TO barakah_app;

ALTER TABLE barakah_coop_distributions ENABLE ROW LEVEL SECURITY;
ALTER TABLE barakah_coop_distributions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS platform_all ON barakah_coop_distributions;
CREATE POLICY platform_all ON barakah_coop_distributions FOR ALL TO barakah_platform USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS member_read ON barakah_coop_distributions;
CREATE POLICY member_read ON barakah_coop_distributions FOR SELECT TO barakah_app
  USING (status = 'distributed' AND EXISTS (
    SELECT 1 FROM barakah_coop_distribution_lines l
     WHERE l.distribution_id = barakah_coop_distributions.id
       AND l.tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid
  ));
GRANT SELECT, INSERT, UPDATE, DELETE ON barakah_coop_distributions TO barakah_platform;
GRANT SELECT ON barakah_coop_distributions TO barakah_app;

ALTER TABLE barakah_coop_distribution_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE barakah_coop_distribution_lines FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS platform_all ON barakah_coop_distribution_lines;
CREATE POLICY platform_all ON barakah_coop_distribution_lines FOR ALL TO barakah_platform USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS member_read ON barakah_coop_distribution_lines;
DROP POLICY IF EXISTS tenant_isolation ON barakah_coop_distribution_lines;
CREATE POLICY tenant_isolation ON barakah_coop_distribution_lines FOR SELECT TO barakah_app
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON barakah_coop_distribution_lines TO barakah_platform;
GRANT SELECT ON barakah_coop_distribution_lines TO barakah_app;

ALTER TABLE barakah_coop_group_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE barakah_coop_group_orders FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS platform_all ON barakah_coop_group_orders;
CREATE POLICY platform_all ON barakah_coop_group_orders FOR ALL TO barakah_platform USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS member_read ON barakah_coop_group_orders;
CREATE POLICY member_read ON barakah_coop_group_orders FOR SELECT TO barakah_app
  USING (EXISTS (
    SELECT 1 FROM barakah_coop_memberships m
     WHERE m.tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid
       AND m.status = 'active'
  ));
GRANT SELECT, INSERT, UPDATE, DELETE ON barakah_coop_group_orders TO barakah_platform;
GRANT SELECT ON barakah_coop_group_orders TO barakah_app;

ALTER TABLE barakah_coop_group_order_pledges ENABLE ROW LEVEL SECURITY;
ALTER TABLE barakah_coop_group_order_pledges FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS platform_all ON barakah_coop_group_order_pledges;
CREATE POLICY platform_all ON barakah_coop_group_order_pledges FOR ALL TO barakah_platform USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS tenant_isolation ON barakah_coop_group_order_pledges;
CREATE POLICY tenant_isolation ON barakah_coop_group_order_pledges FOR ALL TO barakah_app
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON barakah_coop_group_order_pledges TO barakah_platform;
GRANT SELECT, INSERT, UPDATE ON barakah_coop_group_order_pledges TO barakah_app;
