-- Schedules that post by themselves, and can be changed or cancelled; counts of petty cash; a tax calendar with
-- reminders; entries the system could not post, kept for someone to put right; and roles for an auditor and a Shariah reviewer.

ALTER TABLE tenants          NO FORCE ROW LEVEL SECURITY;
ALTER TABLE roles            NO FORCE ROW LEVEL SECURITY;
ALTER TABLE role_permissions NO FORCE ROW LEVEL SECURITY;

-- ------------------------------------------------------------------ schedules
ALTER TABLE accounting_schedules
  -- who allowed the due periods to post without being asked for; empty means a person posts each one
  ADD COLUMN auto_post_by    UUID REFERENCES users(id),
  ADD COLUMN auto_post_at    TIMESTAMPTZ,
  ADD COLUMN cancelled_on    DATE,
  ADD COLUMN cancel_reason   TEXT,
  ADD COLUMN cancel_entry_id UUID,
  ADD FOREIGN KEY (tenant_id, cancel_entry_id) REFERENCES journal_entries (tenant_id, id);
CREATE POLICY worker_scan ON accounting_schedules FOR SELECT TO barakah_worker USING (true);
GRANT SELECT ON accounting_schedules TO barakah_worker;

-- ------------------------------------------------------------------ petty cash counts
CREATE TABLE petty_cash_counts (
  id                 UUID PRIMARY KEY,
  tenant_id          UUID NOT NULL REFERENCES tenants(id),
  fund_id            UUID NOT NULL,
  number             TEXT NOT NULL,
  counted_on         DATE NOT NULL,
  expected_kobo      BIGINT NOT NULL,
  counted_kobo       BIGINT NOT NULL CHECK (counted_kobo >= 0),
  note               TEXT,
  entry_id           UUID,
  -- extra cash nobody has explained yet
  surplus_held       BIGINT NOT NULL DEFAULT 0 CHECK (surplus_held >= 0),
  surplus_entry_id   UUID,
  surplus_account_id UUID,
  created_by         UUID REFERENCES users(id),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, number),
  FOREIGN KEY (tenant_id, fund_id) REFERENCES petty_cash_funds (tenant_id, id),
  FOREIGN KEY (tenant_id, entry_id) REFERENCES journal_entries (tenant_id, id),
  FOREIGN KEY (tenant_id, surplus_entry_id) REFERENCES journal_entries (tenant_id, id),
  FOREIGN KEY (tenant_id, surplus_account_id) REFERENCES accounts (tenant_id, id)
);
CREATE INDEX petty_cash_counts_fund_idx ON petty_cash_counts (tenant_id, fund_id, counted_on DESC);

-- ------------------------------------------------------------------ when each tax is due, and what was reminded
CREATE TABLE tax_calendar (
  tenant_id    UUID NOT NULL REFERENCES tenants(id),
  tax          TEXT NOT NULL CHECK (tax IN ('vat', 'wht', 'paye', 'pension', 'nhf')),
  -- the day of the month, that many months after the month the tax belongs to
  due_day      SMALLINT NOT NULL CHECK (due_day BETWEEN 1 AND 31),
  months_after SMALLINT NOT NULL DEFAULT 1 CHECK (months_after BETWEEN 0 AND 3),
  is_active    BOOLEAN NOT NULL DEFAULT true,
  updated_by   UUID REFERENCES users(id),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, tax)
);
CREATE TABLE accounting_reminders (
  tenant_id UUID NOT NULL REFERENCES tenants(id),
  kind      TEXT NOT NULL,
  subject   TEXT NOT NULL,
  due_date  DATE NOT NULL,
  sent_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, kind, subject, due_date)
);

-- ------------------------------------------------------------------ what the system could not post by itself
CREATE TABLE posting_exceptions (
  id            UUID PRIMARY KEY,
  tenant_id     UUID NOT NULL REFERENCES tenants(id),
  source        TEXT NOT NULL,
  source_id     UUID NOT NULL,
  title         TEXT NOT NULL,
  reason        TEXT NOT NULL,
  amount_kobo   BIGINT,
  status        TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'dismissed')),
  owner_id      UUID REFERENCES users(id),
  tries         INTEGER NOT NULL DEFAULT 1 CHECK (tries > 0),
  first_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  closed_at     TIMESTAMPTZ,
  closed_by     UUID REFERENCES users(id),
  note          TEXT
);
CREATE UNIQUE INDEX posting_exceptions_open_idx ON posting_exceptions (tenant_id, source, source_id) WHERE status = 'open';

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['petty_cash_counts', 'tax_calendar', 'accounting_reminders', 'posting_exceptions']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I FOR ALL TO barakah_app
      USING (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid)
      WITH CHECK (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid)', t);
    EXECUTE format('CREATE POLICY platform_read ON %I FOR SELECT TO barakah_platform USING (true)', t);
    EXECUTE format('GRANT SELECT ON %I TO barakah_platform', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO barakah_app', t);
  END LOOP;
END $$;

-- The API keeps the list of kinds; repeating it here meant a migration for every new one.
ALTER TABLE posting_requests DROP CONSTRAINT IF EXISTS posting_requests_kind_check;

-- ------------------------------------------------------------------ an auditor and a Shariah reviewer
-- New businesses get these from the catalogue. Businesses that already use the name for a role of their own keep it.
WITH added AS (
  INSERT INTO roles (id, tenant_id, key, name, is_system)
  SELECT gen_random_uuid(), t.id, x.key, x.name, true
    FROM tenants t CROSS JOIN (VALUES ('auditor', 'Auditor'), ('shariah_reviewer', 'Shariah Reviewer')) AS x (key, name)
   WHERE EXISTS (SELECT 1 FROM roles r WHERE r.tenant_id = t.id)
     AND NOT EXISTS (SELECT 1 FROM roles r WHERE r.tenant_id = t.id AND (r.key = x.key OR lower(r.name) = lower(x.name)))
  RETURNING id, tenant_id, key
)
INSERT INTO role_permissions (tenant_id, role_id, permission)
SELECT a.tenant_id, a.id, g.permission FROM added a JOIN (VALUES
  ('auditor', 'accounting:account:export'),
  ('auditor', 'accounting:account:read'),
  ('auditor', 'accounting:bank_reconciliation:export'),
  ('auditor', 'accounting:bank_reconciliation:read'),
  ('auditor', 'accounting:bill:export'),
  ('auditor', 'accounting:bill:read'),
  ('auditor', 'accounting:contact:export'),
  ('auditor', 'accounting:contact:read'),
  ('auditor', 'accounting:credit_note:export'),
  ('auditor', 'accounting:credit_note:read'),
  ('auditor', 'accounting:expense:export'),
  ('auditor', 'accounting:expense:read'),
  ('auditor', 'accounting:invoice:export'),
  ('auditor', 'accounting:invoice:read'),
  ('auditor', 'accounting:item:export'),
  ('auditor', 'accounting:item:read'),
  ('auditor', 'accounting:journal:export'),
  ('auditor', 'accounting:journal:read'),
  ('auditor', 'accounting:payment:export'),
  ('auditor', 'accounting:payment:read'),
  ('auditor', 'accounting:period:read'),
  ('auditor', 'accounting:quick_sale:read'),
  ('auditor', 'accounting:requisition:export'),
  ('auditor', 'accounting:requisition:read'),
  ('auditor', 'accounting:waybill:export'),
  ('auditor', 'accounting:waybill:read'),
  ('auditor', 'assets:asset:export'),
  ('auditor', 'assets:asset:read'),
  ('auditor', 'dashboard:overview:read'),
  ('auditor', 'hr:self:create'),
  ('auditor', 'hr:self:read'),
  ('auditor', 'inventory:item:export'),
  ('auditor', 'inventory:item:read'),
  ('auditor', 'inventory:stock_entry:export'),
  ('auditor', 'inventory:stock_entry:read'),
  ('auditor', 'inventory:warehouse:read'),
  ('auditor', 'islamic:disbursement:export'),
  ('auditor', 'islamic:disbursement:read'),
  ('auditor', 'islamic:donation:export'),
  ('auditor', 'islamic:donation:read'),
  ('auditor', 'islamic:financing:export'),
  ('auditor', 'islamic:financing:read'),
  ('auditor', 'islamic:fund:export'),
  ('auditor', 'islamic:fund:read'),
  ('auditor', 'islamic:qard_hasan:export'),
  ('auditor', 'islamic:qard_hasan:read'),
  ('auditor', 'islamic:waqf:export'),
  ('auditor', 'islamic:waqf:read'),
  ('auditor', 'islamic:zakah:export'),
  ('auditor', 'islamic:zakah:read'),
  ('auditor', 'org:audit_log:export'),
  ('auditor', 'org:audit_log:read'),
  ('auditor', 'payroll:payslip:export'),
  ('auditor', 'payroll:payslip:read'),
  ('auditor', 'payroll:run:export'),
  ('auditor', 'payroll:run:read'),
  ('auditor', 'payroll:setup:export'),
  ('auditor', 'payroll:setup:read'),
  ('auditor', 'projects:project:read'),
  ('auditor', 'reports:report:export'),
  ('auditor', 'reports:report:read'),
  ('shariah_reviewer', 'dashboard:overview:read'),
  ('shariah_reviewer', 'hr:self:create'),
  ('shariah_reviewer', 'hr:self:read'),
  ('shariah_reviewer', 'islamic:disbursement:approve'),
  ('shariah_reviewer', 'islamic:disbursement:export'),
  ('shariah_reviewer', 'islamic:disbursement:read'),
  ('shariah_reviewer', 'islamic:donation:export'),
  ('shariah_reviewer', 'islamic:donation:read'),
  ('shariah_reviewer', 'islamic:financing:approve'),
  ('shariah_reviewer', 'islamic:financing:export'),
  ('shariah_reviewer', 'islamic:financing:read'),
  ('shariah_reviewer', 'islamic:fund:export'),
  ('shariah_reviewer', 'islamic:fund:read'),
  ('shariah_reviewer', 'islamic:qard_hasan:approve'),
  ('shariah_reviewer', 'islamic:qard_hasan:export'),
  ('shariah_reviewer', 'islamic:qard_hasan:read'),
  ('shariah_reviewer', 'islamic:waqf:export'),
  ('shariah_reviewer', 'islamic:waqf:read'),
  ('shariah_reviewer', 'islamic:zakah:approve'),
  ('shariah_reviewer', 'islamic:zakah:export'),
  ('shariah_reviewer', 'islamic:zakah:read')
) AS g (role, permission) ON g.role = a.key
ON CONFLICT DO NOTHING;

ALTER TABLE tenants          FORCE ROW LEVEL SECURITY;
ALTER TABLE roles            FORCE ROW LEVEL SECURITY;
ALTER TABLE role_permissions FORCE ROW LEVEL SECURITY;
