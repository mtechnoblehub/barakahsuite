-- Accounting framework, phase 7: an entry a person has looked at and found to be in the right account.
-- Nothing recorded before is changed.
CREATE TABLE entry_reviews (
  tenant_id   UUID NOT NULL REFERENCES tenants(id),
  entry_id    UUID NOT NULL,
  note        TEXT CHECK (char_length(note) <= 300),
  reviewed_by UUID REFERENCES users(id),
  reviewed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, entry_id),
  FOREIGN KEY (tenant_id, entry_id) REFERENCES journal_entries (tenant_id, id)
);
ALTER TABLE entry_reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE entry_reviews FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON entry_reviews FOR ALL TO barakah_app
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY platform_read ON entry_reviews FOR SELECT TO barakah_platform USING (true);
GRANT SELECT ON entry_reviews TO barakah_platform;
GRANT SELECT, INSERT ON entry_reviews TO barakah_app;
