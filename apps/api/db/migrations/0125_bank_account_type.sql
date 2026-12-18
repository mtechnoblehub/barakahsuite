-- Linked accounts can be ordinary bank accounts, mobile wallets, virtual accounts or something else,
-- so the admin console can filter them by kind.
ALTER TABLE bank_accounts
  ADD COLUMN IF NOT EXISTS account_type text NOT NULL DEFAULT 'bank'
    CHECK (account_type IN ('bank', 'wallet', 'virtual', 'other'));
CREATE INDEX IF NOT EXISTS bank_accounts_account_type_idx ON bank_accounts (account_type);
