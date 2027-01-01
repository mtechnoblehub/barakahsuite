-- Corrections to the accounting module: a change in the value of an asset reaches the register, entries that could not
-- be undone now can, notes to the statements are kept for each year, and a till surplus waits until it is explained.

-- The backfills below read every business. The migrator owns these tables but is not a superuser, so forced row security
-- is lifted for the owner and put back at the end.
ALTER TABLE journal_entries      NO FORCE ROW LEVEL SECURITY;
ALTER TABLE journal_lines        NO FORCE ROW LEVEL SECURITY;
ALTER TABLE capital_wip_projects NO FORCE ROW LEVEL SECURITY;
ALTER TABLE intangible_projects  NO FORCE ROW LEVEL SECURITY;
ALTER TABLE production_batches   NO FORCE ROW LEVEL SECURITY;
ALTER TABLE aum_custody_holdings NO FORCE ROW LEVEL SECURITY;

-- ------------------------------------------------------------------ what an asset is worth after a valuation
ALTER TABLE fixed_assets
  -- added to the cost by valuations, and taken off by impairments, up to now
  ADD COLUMN revaluation_kobo BIGINT NOT NULL DEFAULT 0 CHECK (revaluation_kobo >= 0),
  ADD COLUMN impairment_kobo  BIGINT NOT NULL DEFAULT 0 CHECK (impairment_kobo >= 0),
  -- from the last change in value, what is left is spread over the months left; empty while the cost is still the basis
  ADD COLUMN dep_base_kobo    BIGINT CHECK (dep_base_kobo >= 0),
  ADD COLUMN dep_life_months  INTEGER CHECK (dep_life_months BETWEEN 1 AND 600),
  ADD CONSTRAINT fixed_assets_basis_whole CHECK ((dep_base_kobo IS NULL) = (dep_life_months IS NULL));

ALTER TABLE asset_revaluations
  -- empty for a change recorded against an account alone
  ADD COLUMN asset_id        UUID,
  ADD COLUMN base_after      BIGINT,
  ADD COLUMN base_before     BIGINT,
  ADD COLUMN life_before     INTEGER,
  ADD COLUMN reversed_at     TIMESTAMPTZ,
  ADD FOREIGN KEY (tenant_id, asset_id) REFERENCES fixed_assets (tenant_id, id);
CREATE INDEX asset_revaluations_asset_idx ON asset_revaluations (tenant_id, asset_id) WHERE asset_id IS NOT NULL;

-- A finished project that is undone takes its asset out of the register again. The API allows it only while nothing else
-- has happened to the asset.
GRANT DELETE ON fixed_assets TO barakah_app;

-- ------------------------------------------------------------------ costs and fees recorded against a register
-- The id is the source of the entry. Before this, nothing said which project a cost belonged to except its note.
CREATE TABLE register_events (
  id          UUID PRIMARY KEY,
  tenant_id   UUID NOT NULL REFERENCES tenants(id),
  kind        TEXT NOT NULL CHECK (kind IN ('cwip_spend', 'intangible_spend', 'intangible_amortisation', 'production_overhead', 'aum_fee')),
  owner_id    UUID NOT NULL,
  amount_kobo BIGINT NOT NULL CHECK (amount_kobo > 0),
  capitalised BOOLEAN NOT NULL DEFAULT false,
  entry_id    UUID NOT NULL,
  reversed_at TIMESTAMPTZ,
  created_by  UUID REFERENCES users(id),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, entry_id),
  FOREIGN KEY (tenant_id, entry_id) REFERENCES journal_entries (tenant_id, id)
);
CREATE INDEX register_events_owner_idx ON register_events (tenant_id, owner_id);

INSERT INTO register_events (id, tenant_id, kind, owner_id, amount_kobo, capitalised, entry_id, created_by, created_at)
SELECT e.source_id, e.tenant_id, e.source_type, o.id,
       (SELECT SUM(l.debit) FROM journal_lines l WHERE l.entry_id = e.id),
       e.source_type = 'intangible_spend' AND e.memo LIKE o.number || ' (capitalised development): %',
       e.id, e.posted_by, e.posted_at
  FROM journal_entries e
  JOIN (
    SELECT 'cwip_spend' AS kind, tenant_id, id, number, 'Capital project ' || number || ': ' AS starts FROM capital_wip_projects
    UNION ALL SELECT 'intangible_spend', tenant_id, id, number, number || ' (' FROM intangible_projects
    UNION ALL SELECT 'intangible_amortisation', tenant_id, id, number, 'Development amortisation ' || number || ': ' FROM intangible_projects
    UNION ALL SELECT 'production_overhead', tenant_id, id, number, 'Overhead allocated to ' || number || ': ' FROM production_batches
    UNION ALL SELECT 'aum_fee', tenant_id, id, number, 'Management fee ' || number || ' (' FROM aum_custody_holdings
  ) o ON o.tenant_id = e.tenant_id AND o.kind = e.source_type AND starts_with(e.memo, o.starts)
 WHERE e.reversal_of_id IS NULL;

ALTER TABLE register_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE register_events FORCE ROW LEVEL SECURITY;
CREATE POLICY platform_read ON register_events FOR SELECT TO barakah_platform USING (true);
GRANT SELECT ON register_events TO barakah_platform;
GRANT SELECT, INSERT, UPDATE ON register_events TO barakah_app;
CREATE POLICY tenant_isolation ON register_events FOR ALL TO barakah_app
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

-- ------------------------------------------------------------------ records whose entry was undone
ALTER TABLE lease_events                   ADD COLUMN reversed_at TIMESTAMPTZ;
ALTER TABLE cost_allocation_runs           ADD COLUMN reversed_at TIMESTAMPTZ;
ALTER TABLE accounting_provision_movements ADD COLUMN reversed_at TIMESTAMPTZ;
ALTER TABLE investment_pool_movements      ADD COLUMN reversed_at TIMESTAMPTZ;
ALTER TABLE investment_pool_transfers      ADD COLUMN reversed_at TIMESTAMPTZ;
ALTER TABLE investment_pool_reserves       ADD COLUMN reversed_at TIMESTAMPTZ;
ALTER TABLE quasi_equity_movements         ADD COLUMN reversed_at TIMESTAMPTZ;

ALTER TABLE production_batches
  ADD COLUMN waste_entry_id UUID,
  ADD FOREIGN KEY (tenant_id, waste_entry_id) REFERENCES journal_entries (tenant_id, id);
UPDATE production_batches b SET waste_entry_id = e.id
  FROM journal_entries e
 WHERE e.tenant_id = b.tenant_id AND e.source_type = 'production_complete' AND e.source_id = b.id AND e.reversal_of_id IS NULL;

DO $$
DECLARE r RECORD;
BEGIN
  FOR r IN
    SELECT t.relname, c.conname FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
     WHERE t.relname IN ('lease_contracts', 'accounting_provisions', 'production_batches') AND c.contype = 'c'
       AND pg_get_constraintdef(c.oid) LIKE '%(status = ANY%'
  LOOP
    EXECUTE format('ALTER TABLE %I DROP CONSTRAINT %I', r.relname, r.conname);
  END LOOP;
END $$;
ALTER TABLE lease_contracts ADD CONSTRAINT lease_contracts_status_check
  CHECK (status IN ('active', 'completed', 'terminated', 'reversed'));
ALTER TABLE accounting_provisions ADD CONSTRAINT accounting_provisions_status_check
  CHECK (status IN ('open', 'settled', 'released', 'reversed'));
ALTER TABLE production_batches ADD CONSTRAINT production_batches_status_check
  CHECK (status IN ('in_progress', 'completed', 'reversed'));

-- Undoing an entry waits for a second person, like the entries themselves.
ALTER TABLE posting_requests DROP CONSTRAINT IF EXISTS posting_requests_kind_check;
ALTER TABLE posting_requests ADD CONSTRAINT posting_requests_kind_check CHECK (kind IN (
  'lease', 'revaluation', 'provision', 'provision_movement', 'tax_accrual', 'deferred_tax',
  'acquisition', 'acquisition_link', 'owner_money_out', 'dividend', 'dividend_payment', 'entry_reversal'
));

-- ------------------------------------------------------------------ notes to the statements, one set for each year
-- What was written before is kept under 1900-01-01: it shows for any year that has no note of its own.
ALTER TABLE statement_notes ADD COLUMN year_start DATE NOT NULL DEFAULT DATE '1900-01-01';
ALTER TABLE statement_notes ALTER COLUMN year_start DROP DEFAULT;
ALTER TABLE statement_notes DROP CONSTRAINT statement_notes_pkey;
ALTER TABLE statement_notes ADD PRIMARY KEY (tenant_id, key, year_start);

-- ------------------------------------------------------------------ more cash in the till than expected
-- Held as money of unknown origin until someone says what it was. Surpluses agreed before today are in the cost of cash
-- differences already, so they are not waiting.
ALTER TABLE till_sessions
  ADD COLUMN surplus_held       BIGINT NOT NULL DEFAULT 0 CHECK (surplus_held >= 0),
  ADD COLUMN surplus_entry_id   UUID,
  ADD COLUMN surplus_account_id UUID,
  ADD FOREIGN KEY (tenant_id, surplus_entry_id) REFERENCES journal_entries (tenant_id, id),
  ADD FOREIGN KEY (tenant_id, surplus_account_id) REFERENCES accounts (tenant_id, id);

ALTER TABLE journal_entries      FORCE ROW LEVEL SECURITY;
ALTER TABLE journal_lines        FORCE ROW LEVEL SECURITY;
ALTER TABLE capital_wip_projects FORCE ROW LEVEL SECURITY;
ALTER TABLE intangible_projects  FORCE ROW LEVEL SECURITY;
ALTER TABLE production_batches   FORCE ROW LEVEL SECURITY;
ALTER TABLE aum_custody_holdings FORCE ROW LEVEL SECURITY;
