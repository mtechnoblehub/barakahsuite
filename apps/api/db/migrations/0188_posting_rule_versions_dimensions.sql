-- Batch D of the accounting gaps: posting rules with dates, dimensions an account cannot go without, and journals sent
-- through the public API once only.

-- Which account a posting name goes to, from which day. The rule in force on an entry's own date is the one used, so a
-- change never rewrites what came before it. account_mappings stays as the rule in force today, for everything that
-- reads it. A name with no rows here has never been changed since this table was made.
CREATE TABLE posting_rule_versions (
  id             UUID PRIMARY KEY,
  tenant_id      UUID NOT NULL REFERENCES tenants(id),
  key            TEXT NOT NULL,
  account_id     UUID NOT NULL,
  effective_from DATE NOT NULL,
  reason         TEXT,
  requested_by   UUID REFERENCES users(id),
  approved_by    UUID REFERENCES users(id),
  applied_at     TIMESTAMPTZ,
  cancelled_at   TIMESTAMPTZ,
  cancelled_by   UUID REFERENCES users(id),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, account_id) REFERENCES accounts (tenant_id, id)
);
CREATE INDEX posting_rule_versions_idx ON posting_rule_versions (tenant_id, key, effective_from DESC, created_at DESC)
  WHERE cancelled_at IS NULL;
CREATE INDEX posting_rule_versions_due_idx ON posting_rule_versions (effective_from)
  WHERE applied_at IS NULL AND cancelled_at IS NULL;
ALTER TABLE posting_rule_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE posting_rule_versions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON posting_rule_versions FOR ALL TO barakah_app
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY platform_read ON posting_rule_versions FOR SELECT TO barakah_platform USING (true);
CREATE POLICY worker_scan ON posting_rule_versions FOR SELECT TO barakah_worker USING (true);
GRANT SELECT ON posting_rule_versions TO barakah_platform, barakah_worker;
GRANT SELECT, INSERT, UPDATE ON posting_rule_versions TO barakah_app;

-- What every line on an account has to name.
ALTER TABLE accounts ADD COLUMN required_dimensions TEXT[] NOT NULL DEFAULT '{}'
  CHECK (required_dimensions <@ ARRAY['contact', 'project', 'fund', 'branch', 'department']);

ALTER TABLE manual_journals ADD COLUMN idempotency_key TEXT;
CREATE UNIQUE INDEX manual_journals_idem ON manual_journals (tenant_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
