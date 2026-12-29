-- Accounting framework, phase 2: account classes, control accounts, mapping history and journal types.

-- ------------------------------------------------------------------ accounts
-- Which chart a business keeps. Businesses here before today keep the classic one until they choose to move.
ALTER TABLE tenant_settings
  ADD COLUMN IF NOT EXISTS chart_version TEXT NOT NULL DEFAULT 'classic'
    CHECK (chart_version IN ('classic', 'framework_v1'));

ALTER TABLE accounts
  ADD COLUMN IF NOT EXISTS description TEXT,
  -- kept by a register (customers, suppliers, stock): a manual journal may not touch it
  ADD COLUMN IF NOT EXISTS is_control  BOOLEAN NOT NULL DEFAULT false,
  -- the normal balance is the opposite of its kind: accumulated depreciation, drawings, sales returns
  ADD COLUMN IF NOT EXISTS is_contra   BOOLEAN NOT NULL DEFAULT false,
  -- the number it had before the business moved to the framework chart
  ADD COLUMN IF NOT EXISTS former_code TEXT;

-- The updates below cover every business. The migrator owns these tables but is not a superuser, and forced row
-- security would hide every row from it, so it is lifted for the owner here and put back once they are done.
ALTER TABLE accounts         NO FORCE ROW LEVEL SECURITY;
ALTER TABLE account_mappings NO FORCE ROW LEVEL SECURITY;
ALTER TABLE asset_categories NO FORCE ROW LEVEL SECURITY;

UPDATE accounts SET is_control = true
 WHERE id IN (SELECT account_id FROM account_mappings
               WHERE key IN ('AR_CONTROL', 'AP_CONTROL', 'INVENTORY', 'EMP_PAYABLE'));

UPDATE accounts SET subtype = 'accum_depreciation', is_contra = true
 WHERE type = 'asset' AND subtype = 'fixed_asset'
   AND ((is_system AND code IN ('1610', '1630'))
     OR id IN (SELECT accum_dep_account_id FROM asset_categories WHERE accum_dep_account_id IS NOT NULL));

-- ------------------------------------------------------------------ mappings
-- Postings that used to name an account by number now ask for it by name, like the rest.
INSERT INTO account_mappings (tenant_id, key, account_id)
SELECT a.tenant_id, v.key, a.id
  FROM (VALUES
    ('OWNER_CAPITAL', '3100', 'equity'), ('OTHER_INCOME', '4100', 'income'),
    ('FIXED_ASSET_COST', '1600', 'asset'), ('INTANGIBLE_COST', '1620', 'asset'),
    ('ACCUM_AMORTIZATION', '1630', 'asset'), ('AMORTIZATION_EXPENSE', '6510', 'expense'),
    ('DONATED_ASSET_INCOME', '4100', 'income'), ('ASSET_DISPOSAL_GAIN', '4100', 'income'),
    ('ASSET_DISPOSAL_LOSS', '6500', 'expense'), ('MAINTENANCE_EXPENSE', '6300', 'expense'),
    ('EMPLOYER_PENSION_EXPENSE', '6110', 'expense')
  ) AS v(key, code, type)
  JOIN accounts a ON a.code = v.code AND a.type = v.type AND a.is_active
 WHERE NOT COALESCE((a.flags->>'header')::boolean, false)
ON CONFLICT DO NOTHING;

-- Employer pension fell back to the salaries account where 6110 was missing.
INSERT INTO account_mappings (tenant_id, key, account_id)
SELECT tenant_id, 'EMPLOYER_PENSION_EXPENSE', account_id FROM account_mappings WHERE key = 'PAYROLL_EXPENSE'
ON CONFLICT DO NOTHING;

ALTER TABLE accounts         FORCE ROW LEVEL SECURITY;
ALTER TABLE account_mappings FORCE ROW LEVEL SECURITY;
ALTER TABLE asset_categories FORCE ROW LEVEL SECURITY;

-- Which account answered to a name, and since when. An entry keeps the account it was posted to.
CREATE TABLE account_mapping_changes (
  id              UUID PRIMARY KEY,
  tenant_id       UUID NOT NULL REFERENCES tenants(id),
  key             TEXT NOT NULL,
  from_account_id UUID,
  to_account_id   UUID NOT NULL,
  changed_by      UUID REFERENCES users(id),
  effective_from  TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, from_account_id) REFERENCES accounts (tenant_id, id),
  FOREIGN KEY (tenant_id, to_account_id)   REFERENCES accounts (tenant_id, id)
);
CREATE INDEX account_mapping_changes_idx ON account_mapping_changes (tenant_id, key, effective_from DESC);
ALTER TABLE account_mapping_changes ENABLE ROW LEVEL SECURITY;
ALTER TABLE account_mapping_changes FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON account_mapping_changes FOR ALL TO barakah_app
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT ON account_mapping_changes TO barakah_app;

-- ------------------------------------------------------------------ journal types
-- J01 to J42 of the framework's journal catalogue. A label only. Entries are never changed once posted, so those
-- already in the books keep no stored type and are read through this function, which says what a source normally is.
CREATE OR REPLACE FUNCTION default_journal_type(p_source TEXT, p_reversal BOOLEAN) RETURNS TEXT
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN p_reversal THEN 'J22'
    ELSE CASE p_source
      WHEN 'sales_invoice' THEN 'J03'
      WHEN 'credit_note' THEN 'J04'
      WHEN 'bill' THEN 'J05'
      WHEN 'supplier_credit_note' THEN 'J06'
      WHEN 'receipt' THEN 'J09'
      WHEN 'supplier_payment' THEN 'J10'
      WHEN 'requisition' THEN 'J10'
      WHEN 'expense' THEN 'J10'
      WHEN 'expense_reimbursement' THEN 'J10'
      WHEN 'payroll_payment' THEN 'J10'
      WHEN 'asset_maintenance' THEN 'J10'
      WHEN 'transfer' THEN 'J11'
      WHEN 'bank_opening_balance' THEN 'J02'
      WHEN 'stock_adjustment' THEN 'J12'
      WHEN 'stock_entry' THEN 'J12'
      WHEN 'payroll_run' THEN 'J15'
      WHEN 'asset_capitalisation' THEN 'J16'
      WHEN 'depreciation_run' THEN 'J17'
      WHEN 'asset_disposal' THEN 'J18'
      WHEN 'purification_inflow' THEN 'J21'
      WHEN 'purification_disbursement' THEN 'J21'
      WHEN 'qard_hasan_disbursement' THEN 'J31'
      WHEN 'qard_hasan_repayment' THEN 'J31'
      WHEN 'zakah_accrual' THEN 'J32'
      WHEN 'zakah_payment' THEN 'J32'
      WHEN 'islamic_donation' THEN 'J41'
      WHEN 'islamic_disbursement' THEN 'J41'
      ELSE 'J01'
    END
  END
$$;

ALTER TABLE journal_entries ADD COLUMN IF NOT EXISTS journal_type TEXT CHECK (journal_type ~ '^J[0-4][0-9]$');
ALTER TABLE manual_journals
  ADD COLUMN IF NOT EXISTS journal_type TEXT NOT NULL DEFAULT 'J01' CHECK (journal_type ~ '^J[0-4][0-9]$');
