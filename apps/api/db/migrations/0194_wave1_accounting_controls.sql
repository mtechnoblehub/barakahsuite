-- Wave 1 Critical Accounting Controls:
-- 1) AR/AP offsets allocate directly against individual invoices & bills
-- 2) Bank reconciliation review/approval workflow (draft -> submitted -> finished)
-- 3) Islamic purification Shariah approval & 7402/2408 designation workflow

-- 1. Allow ar_ap_offset as a valid allocation source on AR allocations & AP payables_allocations
ALTER TABLE allocations DROP CONSTRAINT IF EXISTS allocations_source_type_check;
ALTER TABLE allocations
  ADD CONSTRAINT allocations_source_type_check
  CHECK (source_type IN ('receipt', 'credit_note', 'adjustment', 'ar_ap_offset'));

ALTER TABLE payables_allocations DROP CONSTRAINT IF EXISTS payables_allocations_source_type_check;
ALTER TABLE payables_allocations
  ADD CONSTRAINT payables_allocations_source_type_check
  CHECK (source_type IN ('payment', 'credit_note', 'adjustment', 'ar_ap_offset'));

-- 2. Bank reconciliation review state (draft -> submitted -> finished)
ALTER TABLE bank_reconciliations
  ADD COLUMN IF NOT EXISTS submitted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS submitted_by UUID REFERENCES users(id);

ALTER TABLE bank_reconciliations DROP CONSTRAINT IF EXISTS bank_reconciliations_status_check;
ALTER TABLE bank_reconciliations
  ADD CONSTRAINT bank_reconciliations_status_check
  CHECK (status IN ('draft', 'submitted', 'finished'));

DROP INDEX IF EXISTS bank_reconciliations_one_draft_idx;
CREATE UNIQUE INDEX bank_reconciliations_one_draft_idx
  ON bank_reconciliations (tenant_id, bank_account_id)
  WHERE status IN ('draft', 'submitted');

-- 3. Islamic purification Shariah approval & TX158/TX159/TX160 workflow
ALTER TABLE purification_entries
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'posted',
  ADD COLUMN IF NOT EXISTS shariah_approved_by UUID REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS shariah_approved_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS shariah_reference TEXT,
  ADD COLUMN IF NOT EXISTS rejection_reason TEXT;

ALTER TABLE purification_entries DROP CONSTRAINT IF EXISTS purification_entries_direction_check;
ALTER TABLE purification_entries
  ADD CONSTRAINT purification_entries_direction_check
  CHECK (direction IN ('inflow', 'designation', 'disbursement'));

ALTER TABLE purification_entries DROP CONSTRAINT IF EXISTS purification_entries_status_check;
ALTER TABLE purification_entries
  ADD CONSTRAINT purification_entries_status_check
  CHECK (status IN ('pending_shariah', 'approved', 'posted', 'rejected'));

GRANT UPDATE ON purification_entries TO barakah_app;
