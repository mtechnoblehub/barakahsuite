-- Wave 3: Related Parties Register (IAS 24)
CREATE TABLE IF NOT EXISTS related_parties (
  id                       UUID PRIMARY KEY,
  tenant_id                UUID NOT NULL REFERENCES tenants(id),
  party_name               TEXT NOT NULL,
  relationship_type        TEXT NOT NULL CHECK (relationship_type IN (
    'director', 'shareholder', 'key_management', 'subsidiary', 'associate', 'family_member', 'affiliate', 'other'
  )),
  effective_date           DATE NOT NULL,
  transaction_type         TEXT NOT NULL,
  description              TEXT NOT NULL,
  amount_kobo              BIGINT NOT NULL DEFAULT 0,
  outstanding_balance_kobo BIGINT NOT NULL DEFAULT 0,
  approved_by              UUID REFERENCES users(id),
  approved_at              TIMESTAMPTZ,
  disclosure_notes         TEXT,
  status                   TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'closed')),
  created_by               UUID REFERENCES users(id),
  created_at               TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS related_parties_tenant_idx
  ON related_parties (tenant_id, status, effective_date DESC);

ALTER TABLE related_parties ENABLE ROW LEVEL SECURITY;
ALTER TABLE related_parties FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON related_parties;
CREATE POLICY tenant_isolation ON related_parties FOR ALL TO barakah_app
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

GRANT SELECT, INSERT, UPDATE ON related_parties TO barakah_app;
