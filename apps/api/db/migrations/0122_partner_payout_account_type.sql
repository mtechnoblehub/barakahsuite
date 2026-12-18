-- Partners can be paid into a bank account or a virtual account (wallet such as OPay, Moniepoint, PalmPay).
ALTER TABLE platform_agents
  ADD COLUMN IF NOT EXISTS payout_account_type text NOT NULL DEFAULT 'bank'
    CHECK (payout_account_type IN ('bank', 'virtual'));
