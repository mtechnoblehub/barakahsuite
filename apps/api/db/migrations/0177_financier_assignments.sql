-- Financier-scoped access to assigned businesses only.
-- Adds the 'financier' platform role and the financier_assignments table.

INSERT INTO platform_roles (key, name, description, permissions, is_system)
VALUES (
  'financier',
  'Financier',
  'Scoped read-only due-diligence access to explicitly assigned businesses only',
  ARRAY['companies:read', 'companies:people', 'companies:activity', 'funding:review', 'kyc:review'],
  true
)
ON CONFLICT (key) DO NOTHING;

CREATE TABLE financier_assignments (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  financier_staff_id UUID NOT NULL REFERENCES platform_users(id) ON DELETE CASCADE,
  tenant_id          UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  assigned_by        UUID REFERENCES platform_users(id),
  assigned_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at         TIMESTAMPTZ,
  revoked_at         TIMESTAMPTZ,
  revoked_by         UUID REFERENCES platform_users(id),
  notes              TEXT
);

CREATE UNIQUE INDEX financier_assignments_active_uq
  ON financier_assignments (financier_staff_id, tenant_id)
  WHERE revoked_at IS NULL;

CREATE INDEX financier_assignments_staff_idx
  ON financier_assignments (financier_staff_id)
  WHERE revoked_at IS NULL;

CREATE INDEX financier_assignments_tenant_idx
  ON financier_assignments (tenant_id)
  WHERE revoked_at IS NULL;

ALTER TABLE financier_assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE financier_assignments FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON financier_assignments
  FOR ALL TO barakah_app
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

CREATE POLICY platform_all ON financier_assignments
  FOR ALL TO barakah_platform
  USING (true)
  WITH CHECK (true);

GRANT SELECT, INSERT, UPDATE ON financier_assignments TO barakah_platform;
