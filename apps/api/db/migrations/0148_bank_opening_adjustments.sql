-- 0148_bank_opening_adjustments.sql
-- A bank account's opening balance can be corrected after the account is added. The books are never edited: the
-- opening entry in force is reversed and a new one posted, and each correction is kept here with who made it and why.
CREATE TABLE bank_opening_adjustments (
  id                 UUID        PRIMARY KEY,
  tenant_id          UUID        NOT NULL REFERENCES tenants(id),
  bank_account_id    UUID        NOT NULL,
  previous_amount    BIGINT      NOT NULL,
  previous_date      DATE,
  amount             BIGINT      NOT NULL,
  as_of              DATE        NOT NULL,
  reason             TEXT        NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 5 AND 300),
  entry_id           UUID,       -- the new opening entry; null when the opening balance became 0
  reversal_entry_id  UUID,       -- the reversal of the entry it replaced; null when there was none
  created_by         UUID        REFERENCES users(id),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, bank_account_id) REFERENCES bank_accounts (tenant_id, id)
);
CREATE INDEX bank_opening_adjustments_account_idx ON bank_opening_adjustments (tenant_id, bank_account_id, created_at DESC);
ALTER TABLE bank_opening_adjustments ENABLE ROW LEVEL SECURITY;
ALTER TABLE bank_opening_adjustments FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON bank_opening_adjustments FOR ALL TO barakah_app
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT ON bank_opening_adjustments TO barakah_app;
