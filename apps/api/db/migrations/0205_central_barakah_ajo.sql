-- Central Barakah Suite Cooperative Ajo / Esusu Groups (managed by Barakah Admin Console; companies participate as members)

CREATE TABLE IF NOT EXISTS barakah_coop_ajo_groups (
  id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  name        TEXT        NOT NULL,
  amount_kobo BIGINT      NOT NULL CHECK (amount_kobo > 0),
  every       TEXT        NOT NULL DEFAULT 'month' CHECK (every IN ('week', 'fortnight', 'month')),
  starts_on   DATE        NOT NULL,
  status      TEXT        NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'completed', 'cancelled')),
  created_by  UUID        REFERENCES platform_users(id),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS barakah_coop_ajo_members (
  group_id   UUID    NOT NULL REFERENCES barakah_coop_ajo_groups(id) ON DELETE CASCADE,
  tenant_id  UUID    NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  turn       INTEGER NOT NULL CHECK (turn >= 1),
  joined_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (group_id, tenant_id),
  UNIQUE (group_id, turn)
);

CREATE TABLE IF NOT EXISTS barakah_coop_ajo_payments (
  id           UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id     UUID        NOT NULL REFERENCES barakah_coop_ajo_groups(id) ON DELETE CASCADE,
  tenant_id    UUID        NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  round        INTEGER     NOT NULL CHECK (round >= 1),
  kind         TEXT        NOT NULL CHECK (kind IN ('contribution', 'payout')),
  amount_kobo  BIGINT      NOT NULL CHECK (amount_kobo > 0),
  payment_date DATE        NOT NULL,
  reference    TEXT,
  notes        TEXT,
  recorded_by  UUID        REFERENCES platform_users(id),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS barakah_coop_ajo_payments_group_round_idx
  ON barakah_coop_ajo_payments (group_id, round, kind);

-- Platform Admin has full control; tenant app has read-only access to groups & payments it belongs to
ALTER TABLE barakah_coop_ajo_groups ENABLE ROW LEVEL SECURITY;
ALTER TABLE barakah_coop_ajo_groups FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS platform_all ON barakah_coop_ajo_groups;
CREATE POLICY platform_all ON barakah_coop_ajo_groups FOR ALL TO barakah_platform USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS member_read ON barakah_coop_ajo_groups;
CREATE POLICY member_read ON barakah_coop_ajo_groups FOR SELECT TO barakah_app
  USING (EXISTS (
    SELECT 1 FROM barakah_coop_ajo_members m
     WHERE m.group_id = barakah_coop_ajo_groups.id
       AND m.tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid
  ));
GRANT SELECT, INSERT, UPDATE, DELETE ON barakah_coop_ajo_groups TO barakah_platform;
GRANT SELECT ON barakah_coop_ajo_groups TO barakah_app;

ALTER TABLE barakah_coop_ajo_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE barakah_coop_ajo_members FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS platform_all ON barakah_coop_ajo_members;
CREATE POLICY platform_all ON barakah_coop_ajo_members FOR ALL TO barakah_platform USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS member_read ON barakah_coop_ajo_members;
DROP POLICY IF EXISTS tenant_isolation ON barakah_coop_ajo_members;
CREATE POLICY tenant_isolation ON barakah_coop_ajo_members FOR SELECT TO barakah_app
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON barakah_coop_ajo_members TO barakah_platform;
GRANT SELECT ON barakah_coop_ajo_members TO barakah_app;

ALTER TABLE barakah_coop_ajo_payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE barakah_coop_ajo_payments FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS platform_all ON barakah_coop_ajo_payments;
CREATE POLICY platform_all ON barakah_coop_ajo_payments FOR ALL TO barakah_platform USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS member_read ON barakah_coop_ajo_payments;
DROP POLICY IF EXISTS tenant_isolation ON barakah_coop_ajo_payments;
CREATE POLICY tenant_isolation ON barakah_coop_ajo_payments FOR SELECT TO barakah_app
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON barakah_coop_ajo_payments TO barakah_platform;
GRANT SELECT ON barakah_coop_ajo_payments TO barakah_app;
