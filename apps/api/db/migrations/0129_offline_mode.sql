-- 0129_offline_mode.sql
-- Offline mode: the owner switches it on for the company and picks the roles that may use it. People in
-- those roles keep what they have viewed on their device and can record receipts, expenses, contacts,
-- stock movements and quick sales without internet; the app sends them when the connection returns.

ALTER TABLE tenant_settings
  ADD COLUMN IF NOT EXISTS offline_mode_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS offline_role_ids uuid[] NOT NULL DEFAULT '{}';

-- A record sent again after a dropped connection must not be created twice.
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS idempotency_key text;
CREATE UNIQUE INDEX IF NOT EXISTS contacts_idem_idx
  ON contacts (tenant_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
ALTER TABLE expense_claims ADD COLUMN IF NOT EXISTS idempotency_key text;
CREATE UNIQUE INDEX IF NOT EXISTS expense_claims_idem_idx
  ON expense_claims (tenant_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
