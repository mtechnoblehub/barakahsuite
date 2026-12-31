-- Money between the business and its owners: put in, taken out, and dividends declared and paid.
CREATE TABLE owner_entries (
  id                UUID PRIMARY KEY,
  tenant_id         UUID NOT NULL REFERENCES tenants(id),
  number            TEXT NOT NULL,
  kind              TEXT NOT NULL CHECK (kind IN ('money_in', 'money_out', 'dividend', 'dividend_payment')),
  entry_date        DATE NOT NULL,
  person            TEXT,                                          -- the owner or shareholder, when named
  amount            BIGINT NOT NULL CHECK (amount > 0),            -- before any tax kept back
  wht               BIGINT NOT NULL DEFAULT 0 CHECK (wht >= 0 AND wht < amount),
  account_id        UUID,                                          -- the capital account money put in belongs to
  dividend_id       UUID,                                          -- the dividend a payment is for
  method            TEXT CHECK (method IN ('cash','bank_transfer','cheque','card','pos','mobile_money')),
  bank_account_id   UUID,
  reference         TEXT,
  status            TEXT NOT NULL DEFAULT 'posted' CHECK (status IN ('posted', 'reversed')),
  entry_id          UUID NOT NULL,
  reversal_entry_id UUID,
  reversal_reason   TEXT,
  created_by        UUID REFERENCES users(id),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, number),
  FOREIGN KEY (tenant_id, dividend_id) REFERENCES owner_entries (tenant_id, id),
  CHECK ((kind = 'dividend_payment') = (dividend_id IS NOT NULL)),
  CHECK ((kind = 'dividend') = (method IS NULL)),
  CHECK (wht = 0 OR kind = 'dividend_payment')
);
CREATE INDEX owner_entries_date_idx ON owner_entries (tenant_id, entry_date DESC);
CREATE INDEX owner_entries_dividend_idx ON owner_entries (tenant_id, dividend_id) WHERE dividend_id IS NOT NULL;

-- Tax the authority paid back.
CREATE TABLE tax_refunds (
  id                UUID PRIMARY KEY,
  tenant_id         UUID NOT NULL REFERENCES tenants(id),
  number            TEXT NOT NULL,
  source            TEXT NOT NULL,                                 -- the posting account name the refund came out of
  received_date     DATE NOT NULL,
  period            TEXT,
  amount            BIGINT NOT NULL CHECK (amount > 0),
  method            TEXT NOT NULL CHECK (method IN ('cash','bank_transfer','cheque','card','pos','mobile_money')),
  bank_account_id   UUID,
  reference         TEXT,
  status            TEXT NOT NULL DEFAULT 'posted' CHECK (status IN ('posted', 'reversed')),
  entry_id          UUID NOT NULL,
  reversal_entry_id UUID,
  reversal_reason   TEXT,
  created_by        UUID REFERENCES users(id),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, number)
);

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['owner_entries', 'tax_refunds'] LOOP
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

-- Money leaving to an owner waits for a second person, like the other entries here.
ALTER TABLE posting_requests DROP CONSTRAINT IF EXISTS posting_requests_kind_check;
ALTER TABLE posting_requests ADD CONSTRAINT posting_requests_kind_check CHECK (kind IN (
  'lease', 'revaluation', 'provision', 'provision_movement', 'tax_accrual', 'deferred_tax',
  'acquisition', 'acquisition_link', 'owner_money_out', 'dividend', 'dividend_payment'
));

-- The Free plan's yearly reset clears these with the rest of the books. Otherwise the same as in 0117.
CREATE OR REPLACE FUNCTION reset_free_tier_tenant_data(p_tenant_id UUID) RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_ctx_tenant TEXT;
  v_is_free    BOOLEAN;
  v_wiped      INTEGER := 0;
  v_cnt        INTEGER := 0;
BEGIN
  v_ctx_tenant := current_setting('app.tenant_id', true);
  IF v_ctx_tenant IS NULL OR v_ctx_tenant::uuid <> p_tenant_id THEN
    RAISE EXCEPTION 'Tenant context mismatch for free-tier reset' USING ERRCODE = 'insufficient_privilege';
  END IF;

  SELECT EXISTS (
    SELECT 1
      FROM subscriptions s
      JOIN plan_versions pv ON pv.id = s.plan_version_id
      JOIN plans p ON p.id = pv.plan_id
     WHERE s.tenant_id = p_tenant_id
       AND p.tier = 'free'
  ) INTO v_is_free;

  IF NOT v_is_free THEN
    RAISE EXCEPTION 'Only Free Bookkeeping tenants may run a free-tier data reset'
      USING ERRCODE = 'check_violation';
  END IF;

  PERFORM set_config('app.free_tier_reset_guard', 'barakah_free_reset_ok', true);

  -- Sales & receivables
  DELETE FROM allocations         WHERE tenant_id = p_tenant_id;
  DELETE FROM waybill_lines       WHERE tenant_id = p_tenant_id;
  DELETE FROM waybills            WHERE tenant_id = p_tenant_id; GET DIAGNOSTICS v_cnt = ROW_COUNT; v_wiped := v_wiped + v_cnt;
  DELETE FROM credit_notes        WHERE tenant_id = p_tenant_id; GET DIAGNOSTICS v_cnt = ROW_COUNT; v_wiped := v_wiped + v_cnt;
  DELETE FROM receipts            WHERE tenant_id = p_tenant_id; GET DIAGNOSTICS v_cnt = ROW_COUNT; v_wiped := v_wiped + v_cnt;
  DELETE FROM sales_invoice_lines WHERE tenant_id = p_tenant_id;
  DELETE FROM sales_invoices      WHERE tenant_id = p_tenant_id; GET DIAGNOSTICS v_cnt = ROW_COUNT; v_wiped := v_wiped + v_cnt;

  -- Purchases & payables
  DELETE FROM payables_allocations  WHERE tenant_id = p_tenant_id;
  DELETE FROM supplier_credit_notes WHERE tenant_id = p_tenant_id;
  DELETE FROM supplier_payments     WHERE tenant_id = p_tenant_id;
  DELETE FROM bill_lines            WHERE tenant_id = p_tenant_id;
  DELETE FROM bills                 WHERE tenant_id = p_tenant_id; GET DIAGNOSTICS v_cnt = ROW_COUNT; v_wiped := v_wiped + v_cnt;

  -- Expenses & manual journals
  DELETE FROM expense_claims  WHERE tenant_id = p_tenant_id; GET DIAGNOSTICS v_cnt = ROW_COUNT; v_wiped := v_wiped + v_cnt;
  DELETE FROM manual_journals WHERE tenant_id = p_tenant_id; GET DIAGNOSTICS v_cnt = ROW_COUNT; v_wiped := v_wiped + v_cnt;

  -- Money between the business and its owners, and tax paid back
  DELETE FROM owner_entries WHERE tenant_id = p_tenant_id; GET DIAGNOSTICS v_cnt = ROW_COUNT; v_wiped := v_wiped + v_cnt;
  DELETE FROM tax_refunds   WHERE tenant_id = p_tenant_id; GET DIAGNOSTICS v_cnt = ROW_COUNT; v_wiped := v_wiped + v_cnt;

  -- Banking transactions & reconciliations (bank_accounts definitions preserved)
  DELETE FROM bank_reconciliations   WHERE tenant_id = p_tenant_id;
  DELETE FROM bank_statement_lines   WHERE tenant_id = p_tenant_id;
  DELETE FROM bank_statement_imports WHERE tenant_id = p_tenant_id;
  DELETE FROM transfers              WHERE tenant_id = p_tenant_id;

  -- General ledger postings (accounts & fiscal periods preserved)
  DELETE FROM period_balances WHERE tenant_id = p_tenant_id;
  DELETE FROM journal_lines   WHERE tenant_id = p_tenant_id;
  DELETE FROM journal_entries WHERE tenant_id = p_tenant_id;

  PERFORM set_config('app.free_tier_reset_guard', '', true);
  RETURN v_wiped;
END $$;
