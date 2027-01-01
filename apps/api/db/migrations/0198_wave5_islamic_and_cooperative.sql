-- Wave 5: Islamic Social Finance, Financing & Institutional Completeness
-- 1) Expand islamic_funds to all 13+ PRD fund types, add currency & status
-- 2) Expand waqf_transactions to include corpus_addition & income_reinvestment
-- 3) Add Zakah amil_cap_bp (default 1250 = 1/8th = 12.5%) on zakah_settings

ALTER TABLE islamic_funds DROP CONSTRAINT IF EXISTS islamic_funds_fund_type_check;
ALTER TABLE islamic_funds
  ADD CONSTRAINT islamic_funds_fund_type_check
  CHECK (fund_type IN (
    'zakah', 'sadaqah', 'waqf', 'qard_hasan', 'general_donation', 'grant',
    'commercial', 'owner_capital', 'financier', 'mudarabah', 'musharakah',
    'cooperative', 'welfare', 'project'
  ));

ALTER TABLE islamic_funds
  ADD COLUMN IF NOT EXISTS currency TEXT NOT NULL DEFAULT 'NGN',
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'closed', 'archived'));

ALTER TABLE waqf_transactions DROP CONSTRAINT IF EXISTS waqf_transactions_txn_type_check;
ALTER TABLE waqf_transactions
  ADD CONSTRAINT waqf_transactions_txn_type_check
  CHECK (txn_type IN (
    'income', 'expense', 'distribution', 'impairment', 'valuation_gain',
    'disposal', 'corpus_addition', 'income_reinvestment'
  ));

ALTER TABLE zakah_settings
  ADD COLUMN IF NOT EXISTS amil_cap_bp INTEGER NOT NULL DEFAULT 1250
    CHECK (amil_cap_bp BETWEEN 0 AND 10000);
