-- Accounting module v2.0 corrections: supplier payment reversal (AT44, TX030), a second person for entries that rest on
-- judgement, funded investment pools, deferred tax by movement, capital projects in the asset register, production
-- from real stock, goodwill in the group statements, legal hold, and the company's own tax number.

-- ------------------------------------------------------------------ supplier payments that came back
DO $$
DECLARE r RECORD;
BEGIN
  FOR r IN
    SELECT c.conname FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
     WHERE t.relname = 'supplier_payments' AND c.contype = 'c'
       AND pg_get_constraintdef(c.oid) LIKE '%status%draft%posted%'
  LOOP
    EXECUTE format('ALTER TABLE supplier_payments DROP CONSTRAINT %I', r.conname);
  END LOOP;
END $$;
ALTER TABLE supplier_payments
  ADD CONSTRAINT supplier_payments_status_check CHECK (status IN ('draft', 'posted', 'reversed')),
  ADD COLUMN reversed_at       TIMESTAMPTZ,
  ADD COLUMN reversed_by       UUID REFERENCES users(id),
  ADD COLUMN reversal_reason   TEXT,
  ADD COLUMN reversal_entry_id UUID,
  ADD FOREIGN KEY (tenant_id, reversal_entry_id) REFERENCES journal_entries (tenant_id, id);

-- A posted payment still cannot be edited. The one change allowed is to reversed, with the entry that undoes it.
CREATE OR REPLACE FUNCTION supplier_payment_freeze() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status <> 'draft' THEN RAISE EXCEPTION 'A posted payment cannot be deleted' USING ERRCODE = 'check_violation'; END IF;
    RETURN OLD;
  END IF;
  IF OLD.status <> 'draft' AND (NEW.amount IS DISTINCT FROM OLD.amount OR NEW.contact_id IS DISTINCT FROM OLD.contact_id OR NEW.payment_date IS DISTINCT FROM OLD.payment_date
       OR NEW.number IS DISTINCT FROM OLD.number OR NEW.entry_id IS DISTINCT FROM OLD.entry_id
       OR (NEW.status IS DISTINCT FROM OLD.status
           AND NOT (OLD.status = 'posted' AND NEW.status = 'reversed' AND NEW.reversal_entry_id IS NOT NULL))) THEN
    RAISE EXCEPTION 'A posted payment cannot be changed' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

-- ------------------------------------------------------------------ entries waiting for a second person
CREATE TABLE posting_requests (
  id           UUID PRIMARY KEY,
  tenant_id    UUID NOT NULL REFERENCES tenants(id),
  kind         TEXT NOT NULL CHECK (kind IN (
                 'lease', 'revaluation', 'provision', 'provision_movement', 'tax_accrual', 'deferred_tax',
                 'acquisition', 'acquisition_link'
               )),
  title        TEXT NOT NULL,
  amount_kobo  BIGINT NOT NULL,
  payload      JSONB NOT NULL,
  status       TEXT NOT NULL DEFAULT 'requested' CHECK (status IN ('requested', 'approved', 'rejected')),
  requested_by UUID NOT NULL REFERENCES users(id),
  decided_by   UUID REFERENCES users(id),
  decided_at   TIMESTAMPTZ,
  note         TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)
);
CREATE INDEX posting_requests_open_idx ON posting_requests (tenant_id, status, created_at DESC);

-- ------------------------------------------------------------------ what goes into and out of an investment pool
CREATE TABLE investment_pool_movements (
  id            UUID PRIMARY KEY,
  tenant_id     UUID NOT NULL REFERENCES tenants(id),
  pool_id       UUID NOT NULL,
  kind          TEXT NOT NULL CHECK (kind IN ('funded', 'already_held', 'withdrawn')),
  movement_date DATE NOT NULL,
  amount_kobo   BIGINT NOT NULL CHECK (amount_kobo > 0),
  entry_id      UUID,
  notes         TEXT,
  created_by    UUID REFERENCES users(id),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- only an investment that was in the books already comes in without an entry
  CHECK ((kind = 'already_held') = (entry_id IS NULL)),
  FOREIGN KEY (tenant_id, pool_id) REFERENCES investment_pools (tenant_id, id),
  FOREIGN KEY (tenant_id, entry_id) REFERENCES journal_entries (tenant_id, id)
);

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['posting_requests', 'investment_pool_movements'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY platform_read ON %I FOR SELECT TO barakah_platform USING (true)', t);
    EXECUTE format('GRANT SELECT ON %I TO barakah_platform', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO barakah_app', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I FOR ALL TO barakah_app
      USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
      WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)$p$, t);
  END LOOP;
END $$;

-- ------------------------------------------------------------------ deferred tax: a later position replaces the earlier one
ALTER TABLE deferred_tax_items DROP CONSTRAINT IF EXISTS deferred_tax_items_status_check;
ALTER TABLE deferred_tax_items
  ADD CONSTRAINT deferred_tax_items_status_check CHECK (status IN ('draft', 'posted', 'reversed', 'superseded')),
  ADD COLUMN superseded_by UUID;

-- ------------------------------------------------------------------ capital projects end as an asset in the register
ALTER TABLE capital_wip_projects
  ADD COLUMN asset_id UUID,
  ADD FOREIGN KEY (tenant_id, asset_id) REFERENCES fixed_assets (tenant_id, id);

-- ------------------------------------------------------------------ production uses and makes real stock
ALTER TABLE production_batches
  ADD COLUMN product_item_id          UUID,
  ADD COLUMN materials_stock_entry_id UUID,
  ADD COLUMN finished_stock_entry_id  UUID,
  ADD COLUMN finished_quantity_milli  BIGINT CHECK (finished_quantity_milli > 0),
  ADD FOREIGN KEY (tenant_id, product_item_id) REFERENCES items (tenant_id, id);

-- ------------------------------------------------------------------ goodwill in the group statements
ALTER TABLE group_acquisitions
  ADD COLUMN company_id              UUID,
  ADD COLUMN investment_account_id   UUID,
  ADD COLUMN fair_value_uplift_kobo  BIGINT NOT NULL DEFAULT 0,
  ADD CONSTRAINT group_acquisitions_linked_whole CHECK ((company_id IS NULL) = (investment_account_id IS NULL)),
  ADD FOREIGN KEY (tenant_id, investment_account_id) REFERENCES accounts (tenant_id, id);
CREATE UNIQUE INDEX group_acquisitions_company_idx ON group_acquisitions (tenant_id, company_id) WHERE company_id IS NOT NULL;

-- ------------------------------------------------------------------ the company's own tax number, for e-invoices
ALTER TABLE tenant_settings ADD COLUMN tax_id TEXT CHECK (tax_id IS NULL OR char_length(btrim(tax_id)) BETWEEN 5 AND 30);

-- ------------------------------------------------------------------ legal hold
-- While a hold is on, nothing in these tables can be deleted, whichever screen or job asks. BK001 becomes a 409 in the API.
CREATE FUNCTION enforce_legal_hold() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM tenant_settings WHERE tenant_id = OLD.tenant_id AND legal_hold) THEN
    RAISE EXCEPTION 'The accounting records are on legal hold, so nothing can be deleted' USING ERRCODE = 'BK001';
  END IF;
  RETURN OLD;
END $$;

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'attachments', 'sales_invoices', 'credit_notes', 'receipts', 'bills', 'supplier_credit_notes', 'supplier_payments',
    'expense_claims', 'waybills', 'manual_journals', 'bank_statement_lines', 'journal_entries'
  ] LOOP
    -- the name sorts first, so the reason given is the hold and not another rule of the table
    EXECUTE format('CREATE TRIGGER a_legal_hold BEFORE DELETE ON %I FOR EACH ROW EXECUTE FUNCTION enforce_legal_hold()', t);
  END LOOP;
END $$;

-- Erasing a person who asked to be forgotten waits while a business of theirs is on hold, so that job has to see it.
GRANT SELECT (tenant_id, legal_hold) ON tenant_settings TO barakah_platform;
