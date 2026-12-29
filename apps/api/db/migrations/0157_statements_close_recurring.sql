-- Accounting framework, phase 4: statements, period and year-end close, recurring journals.
-- Only new columns, tables and a view: nothing already recorded is changed.

-- Whether a balance falls due within the year. Blank follows the account's class.
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS term TEXT CHECK (term IN ('current', 'non_current'));

-- The cash flow class of a line whose account does not say it: paying a supplier for equipment is investing.
ALTER TABLE journal_lines ADD COLUMN IF NOT EXISTS cash_flow TEXT
  CHECK (cash_flow IN ('operating', 'investing', 'financing'));

-- Every close and reopen of a period, with what the checklist said and why.
CREATE TABLE period_events (
  id          UUID PRIMARY KEY,
  tenant_id   UUID NOT NULL REFERENCES tenants(id),
  period_id   UUID NOT NULL,
  action      TEXT NOT NULL CHECK (action IN ('closed', 'reopened')),
  note        TEXT,
  checklist   JSONB,
  actor_id    UUID REFERENCES users(id),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK (action = 'closed' OR char_length(btrim(note)) >= 3),
  FOREIGN KEY (tenant_id, period_id) REFERENCES fiscal_periods (tenant_id, id)
);
CREATE INDEX period_events_period_idx ON period_events (tenant_id, period_id, created_at DESC);

-- The transfer of a year's income and expenses to retained earnings. A reopened year is closed again as a new row,
-- so each closing entry has its own source and can never be posted twice.
CREATE TABLE year_closings (
  id                UUID PRIMARY KEY,
  tenant_id         UUID NOT NULL REFERENCES tenants(id),
  year_start        DATE NOT NULL,
  year_end          DATE NOT NULL CHECK (year_end > year_start),
  status            TEXT NOT NULL DEFAULT 'closed' CHECK (status IN ('closed', 'reopened')),
  result            BIGINT NOT NULL,                      -- kobo; a loss is negative
  entry_id          UUID,                                 -- none when nothing was earned or spent
  reversal_entry_id UUID,
  note              TEXT,
  closed_by         UUID REFERENCES users(id),
  closed_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  reopened_by       UUID REFERENCES users(id),
  reopened_at       TIMESTAMPTZ,
  reopen_reason     TEXT,
  UNIQUE (tenant_id, id),
  CHECK ((status = 'reopened') = (reopened_at IS NOT NULL AND reopen_reason IS NOT NULL)),
  FOREIGN KEY (tenant_id, entry_id)          REFERENCES journal_entries (tenant_id, id),
  FOREIGN KEY (tenant_id, reversal_entry_id) REFERENCES journal_entries (tenant_id, id)
);
CREATE UNIQUE INDEX year_closings_one_live_idx ON year_closings (tenant_id, year_end) WHERE status = 'closed';

-- Journals kept to be used again, by hand or on a schedule.
CREATE TABLE journal_templates (
  id             UUID PRIMARY KEY,
  tenant_id      UUID NOT NULL REFERENCES tenants(id),
  name           TEXT NOT NULL CHECK (char_length(btrim(name)) BETWEEN 2 AND 120),
  memo           TEXT NOT NULL CHECK (char_length(btrim(memo)) BETWEEN 3 AND 300),
  journal_type   TEXT NOT NULL DEFAULT 'J01',
  lines          JSONB NOT NULL,
  frequency      TEXT CHECK (frequency IN ('monthly', 'quarterly', 'yearly')),   -- none: used by hand only
  first_date     DATE,
  next_date      DATE,                                                          -- none when finished or by hand
  end_date       DATE,
  is_active      BOOLEAN NOT NULL DEFAULT true,
  auto_post_by   UUID REFERENCES users(id),                                     -- who allowed it to post by itself
  auto_post_at   TIMESTAMPTZ,
  created_by     UUID NOT NULL REFERENCES users(id),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK ((frequency IS NULL) = (first_date IS NULL)),
  CHECK (end_date IS NULL OR end_date >= first_date)
);
CREATE INDEX journal_templates_due_idx ON journal_templates (next_date) WHERE is_active AND next_date IS NOT NULL;

CREATE TABLE journal_template_runs (
  id           UUID PRIMARY KEY,
  tenant_id    UUID NOT NULL REFERENCES tenants(id),
  template_id  UUID NOT NULL,
  run_date     DATE NOT NULL,
  journal_id   UUID NOT NULL,
  problem      TEXT,                                      -- why it could not post by itself
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, template_id, run_date),              -- one journal per schedule date, ever
  FOREIGN KEY (tenant_id, template_id) REFERENCES journal_templates (tenant_id, id),
  FOREIGN KEY (tenant_id, journal_id)  REFERENCES manual_journals (tenant_id, id)
);

-- What the business writes in the notes to its statements.
CREATE TABLE statement_notes (
  tenant_id   UUID NOT NULL REFERENCES tenants(id),
  key         TEXT NOT NULL,
  body        TEXT NOT NULL CHECK (char_length(body) <= 5000),
  updated_by  UUID REFERENCES users(id),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, key)
);

-- Which project an entry belongs to, from the document behind it. security_invoker keeps row security on.
CREATE VIEW entry_projects WITH (security_invoker = true) AS
  SELECT tenant_id, 'sales_invoice'::text AS source_type, id AS source_id, project_id FROM sales_invoices WHERE project_id IS NOT NULL
  UNION ALL SELECT n.tenant_id, 'credit_note', n.id, i.project_id FROM credit_notes n
    JOIN sales_invoices i ON i.tenant_id = n.tenant_id AND i.id = n.invoice_id WHERE i.project_id IS NOT NULL
  UNION ALL SELECT tenant_id, 'bill', id, project_id FROM bills WHERE project_id IS NOT NULL
  UNION ALL SELECT n.tenant_id, 'supplier_credit_note', n.id, b.project_id FROM supplier_credit_notes n
    JOIN bills b ON b.tenant_id = n.tenant_id AND b.id = n.bill_id WHERE b.project_id IS NOT NULL
  UNION ALL SELECT tenant_id, 'expense', id, project_id FROM expense_claims WHERE project_id IS NOT NULL
  UNION ALL SELECT tenant_id, 'expense_reimbursement', id, project_id FROM expense_claims WHERE project_id IS NOT NULL
  UNION ALL SELECT tenant_id, 'requisition', id, project_id FROM requisitions WHERE project_id IS NOT NULL
  UNION ALL SELECT tenant_id, 'payroll_run', id, project_id FROM payroll_runs WHERE project_id IS NOT NULL
  UNION ALL SELECT tenant_id, 'payroll_payment', id, project_id FROM payroll_runs WHERE project_id IS NOT NULL
  UNION ALL SELECT tenant_id, 'islamic_disbursement', id, project_id FROM islamic_disbursements WHERE project_id IS NOT NULL;
GRANT SELECT ON entry_projects TO barakah_app, barakah_platform;

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['period_events', 'year_closings', 'journal_templates', 'journal_template_runs', 'statement_notes']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I FOR ALL TO barakah_app
      USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
      WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)$p$, t);
    EXECUTE format('CREATE POLICY platform_read ON %I FOR SELECT TO barakah_platform USING (true)', t);
    EXECUTE format('GRANT SELECT ON %I TO barakah_platform', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO barakah_app', t);
  END LOOP;
END $$;
-- the record of closes is only ever added to
REVOKE UPDATE ON period_events FROM barakah_app;
-- the scheduled job looks for templates that are due
CREATE POLICY worker_scan ON journal_templates FOR SELECT TO barakah_worker USING (true);
GRANT SELECT ON journal_templates TO barakah_worker;
