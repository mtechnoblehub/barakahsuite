-- 0119_upgrade_prompt_analytics.sql
-- Tracks Free Bookkeeping contextual upgrade prompt impressions, clicks, and paid conversions.

CREATE TABLE IF NOT EXISTS upgrade_prompt_events (
  id         UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  UUID        NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id    UUID        REFERENCES users(id) ON DELETE SET NULL,
  area       TEXT        NOT NULL,
  event_type TEXT        NOT NULL CHECK (event_type IN ('impression', 'click', 'conversion')),
  plan_key   TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS upgrade_prompt_events_tenant_idx
  ON upgrade_prompt_events (tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS upgrade_prompt_events_area_idx
  ON upgrade_prompt_events (area, event_type, created_at DESC);

ALTER TABLE upgrade_prompt_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE upgrade_prompt_events FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON upgrade_prompt_events;
CREATE POLICY tenant_isolation ON upgrade_prompt_events
  FOR ALL TO barakah_app, barakah_worker
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

DROP POLICY IF EXISTS upgrade_prompt_events_platform ON upgrade_prompt_events;
CREATE POLICY upgrade_prompt_events_platform ON upgrade_prompt_events
  FOR SELECT TO barakah_platform
  USING (true);

GRANT SELECT, INSERT ON upgrade_prompt_events TO barakah_app, barakah_worker;
GRANT SELECT ON upgrade_prompt_events TO barakah_platform;
