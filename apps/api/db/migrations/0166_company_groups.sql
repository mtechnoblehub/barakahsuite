-- Accounting framework, phase 13: statements for several companies together.
-- Only new tables: nothing already recorded is changed, and no company's books are written to by another.

-- A code the owner of a company makes to let another company include its figures. Used once.
CREATE TABLE group_codes (
  id         UUID PRIMARY KEY,
  tenant_id  UUID NOT NULL REFERENCES tenants(id),
  code_hash  TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at    TIMESTAMPTZ,
  created_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Both companies can see the link, and either can end it.
CREATE TABLE group_links (
  id           UUID PRIMARY KEY,
  parent_id    UUID NOT NULL REFERENCES tenants(id),
  child_id     UUID NOT NULL REFERENCES tenants(id),
  parent_name  TEXT NOT NULL,
  child_name   TEXT NOT NULL,
  ownership_bp INTEGER NOT NULL CHECK (ownership_bp BETWEEN 5001 AND 10000),
  agreed_by    UUID REFERENCES users(id),
  ended_at     TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (parent_id <> child_id)
);
-- a company is controlled by one other at a time
CREATE UNIQUE INDEX group_links_one_parent_idx ON group_links (child_id) WHERE ended_at IS NULL;
CREATE INDEX group_links_parent_idx ON group_links (parent_id);

-- Which customer or supplier of this company is really another company of the group.
CREATE TABLE group_contacts (
  tenant_id  UUID NOT NULL REFERENCES tenants(id),
  contact_id UUID NOT NULL,
  company_id UUID NOT NULL REFERENCES tenants(id),
  PRIMARY KEY (tenant_id, contact_id),
  CHECK (company_id <> tenant_id),
  FOREIGN KEY (tenant_id, contact_id) REFERENCES contacts (tenant_id, id)
);

-- Amounts taken out only when the companies are added together. They are in no company's books.
CREATE TABLE group_eliminations (
  id           UUID PRIMARY KEY,
  tenant_id    UUID NOT NULL REFERENCES tenants(id),
  number       TEXT NOT NULL,
  entry_date   DATE NOT NULL,
  reason       TEXT NOT NULL CHECK (char_length(reason) BETWEEN 3 AND 300),
  lines        JSONB NOT NULL,
  status       TEXT NOT NULL CHECK (status IN ('requested', 'approved', 'rejected', 'reversed')),
  requested_by UUID REFERENCES users(id),
  decided_by   UUID REFERENCES users(id),
  decided_at   TIMESTAMPTZ,
  note         TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, number)
);

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['group_codes','group_links','group_contacts','group_eliminations'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY platform_read ON %I FOR SELECT TO barakah_platform USING (true)', t);
    EXECUTE format('GRANT SELECT ON %I TO barakah_platform', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO barakah_app', t);
    IF t <> 'group_links' THEN
      EXECUTE format($p$CREATE POLICY tenant_isolation ON %I FOR ALL TO barakah_app
        USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
        WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)$p$, t);
    END IF;
  END LOOP;
END $$;
CREATE POLICY tenant_isolation ON group_links FOR ALL TO barakah_app
  USING (NULLIF(current_setting('app.tenant_id', true), '')::uuid IN (parent_id, child_id))
  -- only the company being added can add itself, so nobody can take another's figures
  WITH CHECK (NULLIF(current_setting('app.tenant_id', true), '')::uuid = child_id
              OR (NULLIF(current_setting('app.tenant_id', true), '')::uuid = parent_id AND ended_at IS NOT NULL));
GRANT DELETE ON group_contacts TO barakah_app;
