-- Wave 2 Core Screens:
-- 1) Posting exceptions severity
-- 2) General Unidentified Receipts Suspense Workspace (2604, TX013/TX014)
-- 3) Allow unidentified_receipt as allocation source on AR allocations

ALTER TABLE posting_exceptions
  ADD COLUMN IF NOT EXISTS severity TEXT NOT NULL DEFAULT 'medium'
    CHECK (severity IN ('low', 'medium', 'high'));

ALTER TABLE allocations DROP CONSTRAINT IF EXISTS allocations_source_type_check;
ALTER TABLE allocations
  ADD CONSTRAINT allocations_source_type_check
  CHECK (source_type IN ('receipt', 'credit_note', 'adjustment', 'ar_ap_offset', 'unidentified_receipt'));

CREATE TABLE IF NOT EXISTS unidentified_receipts (
  id                      UUID PRIMARY KEY,
  tenant_id               UUID NOT NULL REFERENCES tenants(id),
  number                  TEXT NOT NULL,
  received_date           DATE NOT NULL,
  amount_kobo             BIGINT NOT NULL CHECK (amount_kobo > 0),
  bank_account_id         UUID,
  reference               TEXT,
  description             TEXT NOT NULL,
  owner_id                UUID REFERENCES users(id),
  status                  TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'reclassified')),
  entry_id                UUID NOT NULL,
  reclassified_entry_id   UUID,
  reclassified_contact_id UUID,
  reclassified_invoice_id UUID,
  reclassified_account_id UUID,
  reclassified_at         TIMESTAMPTZ,
  reclassified_by         UUID REFERENCES users(id),
  reclassification_note   TEXT,
  created_by              UUID REFERENCES users(id),
  created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, number),
  FOREIGN KEY (tenant_id, entry_id) REFERENCES journal_entries (tenant_id, id),
  FOREIGN KEY (tenant_id, reclassified_entry_id) REFERENCES journal_entries (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS unidentified_receipts_tenant_idx
  ON unidentified_receipts (tenant_id, status, received_date DESC);

ALTER TABLE unidentified_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE unidentified_receipts FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON unidentified_receipts;
CREATE POLICY tenant_isolation ON unidentified_receipts FOR ALL TO barakah_app
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

GRANT SELECT, INSERT, UPDATE ON unidentified_receipts TO barakah_app;
