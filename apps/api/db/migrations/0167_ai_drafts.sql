-- Accounting framework, phase 14: bills filled in by AI for a person to check.
-- Off until a company turns it on. Nothing already recorded is changed.
ALTER TABLE tenant_settings ADD COLUMN ai_drafts_enabled BOOLEAN NOT NULL DEFAULT false;

-- Each document that was sent to be read, what came back, and the bill a person made from it. The document is not kept here.
CREATE TABLE ai_readings (
  id           UUID PRIMARY KEY,
  tenant_id    UUID NOT NULL REFERENCES tenants(id),
  requested_by UUID REFERENCES users(id),
  file_name    TEXT NOT NULL,
  file_hash    TEXT NOT NULL,
  status       TEXT NOT NULL CHECK (status IN ('started', 'read', 'unreadable', 'failed')),
  model        TEXT,
  result       JSONB,
  bill_id      UUID,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, bill_id) REFERENCES bills (tenant_id, id)
);
CREATE INDEX ai_readings_month_idx ON ai_readings (tenant_id, created_at);
CREATE UNIQUE INDEX ai_readings_bill_idx ON ai_readings (tenant_id, bill_id) WHERE bill_id IS NOT NULL;

ALTER TABLE ai_readings ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_readings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON ai_readings FOR ALL TO barakah_app
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY platform_read ON ai_readings FOR SELECT TO barakah_platform USING (true);
GRANT SELECT ON ai_readings TO barakah_platform;
GRANT SELECT, INSERT, UPDATE ON ai_readings TO barakah_app;
