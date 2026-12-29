-- Accounting framework, phase 5: Zakah, Waqf, Qard Hasan and Sadaqah in the books.
-- Only new columns, wider checks and new tables: no fund, loan or Waqf asset already recorded is changed. A fund made
-- before this keeps posting as it did (posting = 'shared') until someone sets up its own accounts.

ALTER TABLE tenant_settings ADD COLUMN IF NOT EXISTS fund_treatment TEXT CHECK (fund_treatment IN ('own', 'agency'));

ALTER TABLE islamic_funds
  ADD COLUMN treatment       TEXT NOT NULL DEFAULT 'own'    CHECK (treatment IN ('own', 'agency')),
  ADD COLUMN posting         TEXT NOT NULL DEFAULT 'shared' CHECK (posting IN ('shared', 'dedicated')),
  ADD COLUMN bank_account_id UUID,
  ADD COLUMN administrator   TEXT CHECK (char_length(administrator) <= 160),
  ADD COLUMN owner_name      TEXT CHECK (char_length(owner_name) <= 160),
  ADD COLUMN opening_date    DATE,
  ADD COLUMN opening_entry_id UUID,
  ADD COLUMN setup_entry_id  UUID;
ALTER TABLE islamic_funds
  ADD CONSTRAINT islamic_funds_bank_fk FOREIGN KEY (tenant_id, bank_account_id) REFERENCES bank_accounts (tenant_id, id);

-- Changes in a fund other than donations and disbursements, which have registers of their own.
CREATE TABLE islamic_fund_entries (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   UUID NOT NULL REFERENCES tenants(id),
  fund_id     UUID NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('transfer_in', 'transfer_out', 'administration', 'qard_waiver', 'qard_allowance',
                'waqf_asset', 'waqf_value', 'waqf_income', 'waqf_expense', 'waqf_distribution', 'items_issued')),
  amount_kobo BIGINT NOT NULL CHECK (amount_kobo <> 0),   -- negative lowers the fund
  entry_date  DATE NOT NULL,
  description TEXT NOT NULL,
  source_id   UUID NOT NULL,
  entry_id    UUID,
  created_by  UUID REFERENCES users(id),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, fund_id)  REFERENCES islamic_funds (tenant_id, id),
  FOREIGN KEY (tenant_id, entry_id) REFERENCES journal_entries (tenant_id, id)
);
CREATE INDEX islamic_fund_entries_fund_idx ON islamic_fund_entries (tenant_id, fund_id, entry_date);

-- Money moved between funds or used to run one. Asked for by one person and approved by another.
CREATE TABLE islamic_fund_movements (
  id           UUID PRIMARY KEY,
  tenant_id    UUID NOT NULL REFERENCES tenants(id),
  movement_no  TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN ('transfer', 'administration')),
  fund_id      UUID NOT NULL,
  to_fund_id   UUID,
  amount_kobo  BIGINT NOT NULL CHECK (amount_kobo > 0),
  move_date    DATE NOT NULL,
  reason       TEXT NOT NULL,
  authority    TEXT,
  -- a restricted fund used outside its own purpose: allowed only with a written authority, and always shown
  flagged      BOOLEAN NOT NULL DEFAULT false,
  status       TEXT NOT NULL DEFAULT 'pending_approval' CHECK (status IN ('pending_approval', 'approved', 'rejected')),
  requested_by UUID NOT NULL REFERENCES users(id),
  decided_by   UUID REFERENCES users(id),
  decided_at   TIMESTAMPTZ,
  decision_note TEXT,
  entry_id     UUID,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, movement_no),
  CHECK ((kind = 'transfer') = (to_fund_id IS NOT NULL)),
  CHECK (to_fund_id IS NULL OR to_fund_id <> fund_id),
  CHECK (NOT flagged OR authority IS NOT NULL),
  CHECK (decided_by IS NULL OR decided_by <> requested_by),
  FOREIGN KEY (tenant_id, fund_id)    REFERENCES islamic_funds (tenant_id, id),
  FOREIGN KEY (tenant_id, to_fund_id) REFERENCES islamic_funds (tenant_id, id),
  FOREIGN KEY (tenant_id, entry_id)   REFERENCES journal_entries (tenant_id, id)
);

-- Sadaqah and Waqf a business gives from its own money.
CREATE TABLE charity_payments (
  id          UUID PRIMARY KEY,
  tenant_id   UUID NOT NULL REFERENCES tenants(id),
  payment_no  TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('sadaqah', 'waqf')),
  recipient   TEXT NOT NULL,
  amount_kobo BIGINT NOT NULL CHECK (amount_kobo > 0),
  paid_date   DATE NOT NULL,
  method      TEXT NOT NULL CHECK (method IN ('cash', 'bank_transfer')),
  reference   TEXT,
  notes       TEXT,
  entry_id    UUID NOT NULL,
  created_by  UUID REFERENCES users(id),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, payment_no),
  FOREIGN KEY (tenant_id, entry_id) REFERENCES journal_entries (tenant_id, id)
);

-- Zakah
ALTER TABLE zakah_assessments
  ADD COLUMN payer       TEXT  NOT NULL DEFAULT 'business' CHECK (payer IN ('business', 'owner')),
  ADD COLUMN adjustments JSONB NOT NULL DEFAULT '[]';
ALTER TABLE zakah_payments
  ADD COLUMN reversal_entry_id UUID,
  ADD COLUMN reversed_at       TIMESTAMPTZ,
  ADD COLUMN reverse_reason    TEXT;
ALTER TABLE zakah_remittances
  ADD COLUMN payment_id UUID,
  ADD COLUMN entry_id   UUID,
  ADD CONSTRAINT zakah_remittances_payment_fk FOREIGN KEY (tenant_id, payment_id) REFERENCES zakah_payments (tenant_id, id);

-- Waqf
ALTER TABLE waqf_assets
  ADD COLUMN fund_id         UUID,
  ADD COLUMN entry_id        UUID,
  ADD COLUMN book_value_kobo BIGINT NOT NULL DEFAULT 0 CHECK (book_value_kobo >= 0),   -- what the books carry it at
  ADD CONSTRAINT waqf_assets_fund_fk FOREIGN KEY (tenant_id, fund_id) REFERENCES islamic_funds (tenant_id, id);
ALTER TABLE waqf_assets DROP CONSTRAINT IF EXISTS waqf_assets_asset_type_check;
ALTER TABLE waqf_assets ADD CONSTRAINT waqf_assets_asset_type_check
  CHECK (asset_type IN ('land', 'building', 'equipment', 'investment', 'cash_waqf', 'other'));
ALTER TABLE waqf_transactions ADD COLUMN authority TEXT;
ALTER TABLE waqf_transactions DROP CONSTRAINT IF EXISTS waqf_transactions_txn_type_check;
ALTER TABLE waqf_transactions ADD CONSTRAINT waqf_transactions_txn_type_check
  CHECK (txn_type IN ('income', 'expense', 'distribution', 'impairment', 'valuation_gain', 'disposal'));

-- Donated items given out with a value
ALTER TABLE foundation_item_issues
  ADD COLUMN fund_id    UUID,
  ADD COLUMN value_kobo BIGINT NOT NULL DEFAULT 0 CHECK (value_kobo >= 0),
  ADD COLUMN entry_id   UUID,
  ADD CONSTRAINT foundation_item_issues_fund_fk FOREIGN KEY (tenant_id, fund_id) REFERENCES islamic_funds (tenant_id, id);

-- Qard Hasan lent
ALTER TABLE qard_hasan_loans
  ADD COLUMN waived_kobo    BIGINT NOT NULL DEFAULT 0 CHECK (waived_kobo >= 0),
  ADD COLUMN allowance_kobo BIGINT NOT NULL DEFAULT 0 CHECK (allowance_kobo >= 0),
  ADD CONSTRAINT qard_hasan_loans_owed_check
    CHECK (repaid_kobo + waived_kobo <= principal_kobo AND allowance_kobo <= principal_kobo - repaid_kobo - waived_kobo);
CREATE TABLE qard_hasan_events (
  id          UUID PRIMARY KEY,
  tenant_id   UUID NOT NULL REFERENCES tenants(id),
  loan_id     UUID NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('waiver', 'allowance', 'reschedule', 'into_books')),
  amount_kobo BIGINT NOT NULL,
  event_date  DATE NOT NULL,
  reason      TEXT NOT NULL,
  details     JSONB NOT NULL DEFAULT '{}',
  entry_id    UUID,
  created_by  UUID REFERENCES users(id),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, loan_id)  REFERENCES qard_hasan_loans (tenant_id, id),
  FOREIGN KEY (tenant_id, entry_id) REFERENCES journal_entries (tenant_id, id)
);
CREATE INDEX qard_hasan_events_loan_idx ON qard_hasan_events (tenant_id, loan_id, created_at);

-- Qard Hasan the business received, and has to pay back
CREATE TABLE qard_received (
  id             UUID PRIMARY KEY,
  tenant_id      UUID NOT NULL REFERENCES tenants(id),
  loan_no        TEXT NOT NULL,
  lender_name    TEXT NOT NULL,
  principal_kobo BIGINT NOT NULL CHECK (principal_kobo > 0),
  repaid_kobo    BIGINT NOT NULL DEFAULT 0 CHECK (repaid_kobo >= 0),
  waived_kobo    BIGINT NOT NULL DEFAULT 0 CHECK (waived_kobo >= 0),
  received_date  DATE NOT NULL,
  due_date       DATE,
  purpose        TEXT NOT NULL,
  entry_id       UUID NOT NULL,
  created_by     UUID REFERENCES users(id),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, loan_no),
  CHECK (repaid_kobo + waived_kobo <= principal_kobo),
  FOREIGN KEY (tenant_id, entry_id) REFERENCES journal_entries (tenant_id, id)
);
CREATE TABLE qard_received_entries (
  id          UUID PRIMARY KEY,
  tenant_id   UUID NOT NULL REFERENCES tenants(id),
  loan_id     UUID NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('repayment', 'waiver')),
  amount_kobo BIGINT NOT NULL CHECK (amount_kobo > 0),
  entry_date  DATE NOT NULL,
  note        TEXT,
  entry_id    UUID NOT NULL,
  created_by  UUID REFERENCES users(id),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, loan_id)  REFERENCES qard_received (tenant_id, id),
  FOREIGN KEY (tenant_id, entry_id) REFERENCES journal_entries (tenant_id, id)
);

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['islamic_fund_entries', 'islamic_fund_movements', 'charity_payments', 'qard_hasan_events', 'qard_received', 'qard_received_entries']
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
-- records of what happened are only ever added to
REVOKE UPDATE ON islamic_fund_entries, charity_payments, qard_hasan_events, qard_received_entries FROM barakah_app;
-- a Zakah payment is never edited, only marked as reversed
GRANT UPDATE (reversal_entry_id, reversed_at, reverse_reason) ON zakah_payments TO barakah_app;
-- the value of an issue is written once, with its entry
GRANT UPDATE (fund_id, value_kobo, entry_id) ON foundation_item_issues TO barakah_app;
