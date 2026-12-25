-- 0147_receipt_reversal.sql
-- Supports reversing a posted customer receipt while preserving full audit and journal history.

ALTER TABLE receipts
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'posted' CHECK (status IN ('posted', 'reversed')),
  ADD COLUMN IF NOT EXISTS reversed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS reversed_by UUID REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS reversal_reason TEXT,
  ADD COLUMN IF NOT EXISTS reversal_entry_id UUID;

GRANT UPDATE ON receipts TO barakah_app;
GRANT DELETE ON allocations TO barakah_app;
