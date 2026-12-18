-- 0117_free_tier_document_quota.sql
-- Annual 1,500-document quota, automated reminder tracking, and safe download-then-reset
-- workflow for Free Bookkeeping tier tenants.

CREATE TABLE IF NOT EXISTS free_tier_quota_cycles (
  tenant_id                UUID        PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  cycle_started_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  cycle_ends_at            TIMESTAMPTZ NOT NULL DEFAULT (now() + interval '1 year'),
  reminder_80_sent_at      TIMESTAMPTZ,
  reminder_95_sent_at      TIMESTAMPTZ,
  reminder_100_sent_at     TIMESTAMPTZ,
  last_export_downloaded_at TIMESTAMPTZ,
  last_reset_at            TIMESTAMPTZ,
  reset_count              INTEGER     NOT NULL DEFAULT 0 CHECK (reset_count >= 0),
  updated_at               TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE free_tier_quota_cycles ENABLE ROW LEVEL SECURITY;
ALTER TABLE free_tier_quota_cycles FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS free_tier_quota_cycles_tenant ON free_tier_quota_cycles;
DROP POLICY IF EXISTS tenant_isolation ON free_tier_quota_cycles;
CREATE POLICY tenant_isolation ON free_tier_quota_cycles
  FOR ALL TO barakah_app, barakah_worker
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

DROP POLICY IF EXISTS free_tier_quota_cycles_platform ON free_tier_quota_cycles;
CREATE POLICY free_tier_quota_cycles_platform ON free_tier_quota_cycles
  FOR SELECT TO barakah_platform
  USING (true);

CREATE TABLE IF NOT EXISTS free_tier_reset_history (
  id                   UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id            UUID        NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  triggered_by         UUID        REFERENCES users(id) ON DELETE SET NULL,
  documents_wiped      INTEGER     NOT NULL DEFAULT 0 CHECK (documents_wiped >= 0),
  export_downloaded_at TIMESTAMPTZ,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS free_tier_reset_history_tenant_idx
  ON free_tier_reset_history (tenant_id, created_at DESC);

ALTER TABLE free_tier_reset_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE free_tier_reset_history FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS free_tier_reset_history_tenant ON free_tier_reset_history;
DROP POLICY IF EXISTS tenant_isolation ON free_tier_reset_history;
CREATE POLICY tenant_isolation ON free_tier_reset_history
  FOR ALL TO barakah_app, barakah_worker
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

DROP POLICY IF EXISTS free_tier_reset_history_platform ON free_tier_reset_history;
CREATE POLICY free_tier_reset_history_platform ON free_tier_reset_history
  FOR SELECT TO barakah_platform
  USING (true);

GRANT SELECT, INSERT, UPDATE, DELETE ON free_tier_quota_cycles TO barakah_app, barakah_worker;
GRANT SELECT ON free_tier_quota_cycles TO barakah_platform;
GRANT SELECT, INSERT ON free_tier_reset_history TO barakah_app, barakah_worker;
GRANT SELECT ON free_tier_reset_history TO barakah_platform;

-- Allow the controlled Free-tier annual reset function (and ONLY that function via a
-- transaction-local guard) to purge journal_entries & journal_lines for a Free-tier tenant.
-- All normal UPDATE, DELETE, and TRUNCATE operations remain strictly forbidden.
CREATE OR REPLACE FUNCTION forbid_change() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' AND current_setting('app.free_tier_reset_guard', true) = 'barakah_free_reset_ok' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION '% on % is not allowed: the ledger is append-only', TG_OP, TG_TABLE_NAME
    USING ERRCODE = 'integrity_constraint_violation';
END $$ LANGUAGE plpgsql;

-- Atomically wipes transactional bookkeeping records for a Free-tier tenant after they have
-- downloaded their backup, while preserving company settings, users, roles, chart of accounts,
-- fiscal periods, contacts, items, bank accounts, document sequences, and subscription.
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

REVOKE ALL ON FUNCTION reset_free_tier_tenant_data(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION reset_free_tier_tenant_data(UUID) TO barakah_app;
