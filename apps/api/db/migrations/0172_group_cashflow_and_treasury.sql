-- Accounting module v2.0, phase 18: Equity-method associates (20%-50%) in company groups,
-- Cash-in-Transit transfer clearing (TX041-TX042), and legally-permitted AR/AP offset (TX028).

-- ------------------------------------------------------------------ allow 20%-50% associates on group_links
DO $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN
    SELECT c.conname
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
     WHERE t.relname = 'group_links'
       AND c.contype = 'c'
       AND pg_get_constraintdef(c.oid) LIKE '%ownership_bp%'
  LOOP
    EXECUTE format('ALTER TABLE group_links DROP CONSTRAINT %I', r.conname);
  END LOOP;
END $$;

ALTER TABLE group_links
  ADD CONSTRAINT group_links_ownership_bp_check
    CHECK (ownership_bp BETWEEN 2000 AND 10000);

-- ------------------------------------------------------------------ cash-in-transit transfers (TX041-TX042)
CREATE TABLE cash_transfers_in_transit (
  id                     UUID PRIMARY KEY,
  tenant_id              UUID NOT NULL REFERENCES tenants(id),
  number                 TEXT NOT NULL,
  source_bank_id         UUID NOT NULL,
  destination_bank_id    UUID NOT NULL,
  dispatch_date          DATE NOT NULL,
  received_date          DATE,
  amount_kobo            BIGINT NOT NULL CHECK (amount_kobo > 0),
  reference              TEXT,
  notes                  TEXT,
  status                 TEXT NOT NULL DEFAULT 'in_transit'
                         CHECK (status IN ('in_transit', 'received', 'cancelled')),
  dispatch_entry_id      UUID NOT NULL,
  receipt_entry_id       UUID,
  reversal_entry_id      UUID,
  cancel_reason          TEXT,
  created_by             UUID REFERENCES users(id),
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (source_bank_id <> destination_bank_id),
  UNIQUE (tenant_id, number),
  FOREIGN KEY (tenant_id, source_bank_id) REFERENCES bank_accounts (tenant_id, id),
  FOREIGN KEY (tenant_id, destination_bank_id) REFERENCES bank_accounts (tenant_id, id),
  FOREIGN KEY (tenant_id, dispatch_entry_id) REFERENCES journal_entries (tenant_id, id),
  FOREIGN KEY (tenant_id, receipt_entry_id) REFERENCES journal_entries (tenant_id, id),
  FOREIGN KEY (tenant_id, reversal_entry_id) REFERENCES journal_entries (tenant_id, id)
);

CREATE INDEX cash_transfers_in_transit_tenant_idx
  ON cash_transfers_in_transit (tenant_id, status, dispatch_date DESC);

ALTER TABLE cash_transfers_in_transit ENABLE ROW LEVEL SECURITY;
ALTER TABLE cash_transfers_in_transit FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON cash_transfers_in_transit FOR ALL TO barakah_app
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY platform_read ON cash_transfers_in_transit FOR SELECT TO barakah_platform USING (true);
GRANT SELECT ON cash_transfers_in_transit TO barakah_platform;
GRANT SELECT, INSERT, UPDATE ON cash_transfers_in_transit TO barakah_app;

-- ------------------------------------------------------------------ legally-permitted AR/AP offset (TX028)
CREATE TABLE ar_ap_offsets (
  id                UUID PRIMARY KEY,
  tenant_id         UUID NOT NULL REFERENCES tenants(id),
  number            TEXT NOT NULL,
  contact_id        UUID NOT NULL,
  offset_date       DATE NOT NULL,
  amount_kobo       BIGINT NOT NULL CHECK (amount_kobo > 0),
  agreement_ref     TEXT NOT NULL,
  notes             TEXT,
  status            TEXT NOT NULL DEFAULT 'posted' CHECK (status IN ('posted', 'reversed')),
  entry_id          UUID NOT NULL,
  reversal_entry_id UUID,
  reversal_reason   TEXT,
  created_by        UUID REFERENCES users(id),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, number),
  FOREIGN KEY (tenant_id, contact_id) REFERENCES contacts (tenant_id, id),
  FOREIGN KEY (tenant_id, entry_id) REFERENCES journal_entries (tenant_id, id),
  FOREIGN KEY (tenant_id, reversal_entry_id) REFERENCES journal_entries (tenant_id, id)
);

CREATE INDEX ar_ap_offsets_tenant_idx ON ar_ap_offsets (tenant_id, offset_date DESC);

ALTER TABLE ar_ap_offsets ENABLE ROW LEVEL SECURITY;
ALTER TABLE ar_ap_offsets FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON ar_ap_offsets FOR ALL TO barakah_app
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY platform_read ON ar_ap_offsets FOR SELECT TO barakah_platform USING (true);
GRANT SELECT ON ar_ap_offsets TO barakah_platform;
GRANT SELECT, INSERT, UPDATE ON ar_ap_offsets TO barakah_app;
