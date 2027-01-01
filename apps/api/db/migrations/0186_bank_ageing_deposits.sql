-- Bank lines matched to several entries, or in part; bad debts worked out from how late customers are; a receipt moved
-- from one invoice to another; and refundable security deposits.

-- ------------------------------------------------------------------ matching in parts
-- One statement line set against several entries, several against one, or part of either. An exact pair is still kept
-- on the statement line itself.
CREATE TABLE bank_match_parts (
  id                UUID PRIMARY KEY,
  tenant_id         UUID NOT NULL REFERENCES tenants(id),
  -- everything matched in one go is undone in one go
  group_id          UUID NOT NULL,
  statement_line_id UUID NOT NULL,
  journal_line_id   UUID NOT NULL REFERENCES journal_lines(id),
  -- signed as on the statement: money in is above zero
  amount            BIGINT NOT NULL CHECK (amount <> 0),
  created_by        UUID REFERENCES users(id),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, statement_line_id) REFERENCES bank_statement_lines (tenant_id, id)
);
CREATE INDEX bank_match_parts_statement_idx ON bank_match_parts (tenant_id, statement_line_id);
CREATE INDEX bank_match_parts_journal_idx ON bank_match_parts (journal_line_id);
ALTER TABLE bank_statement_lines
  -- how much of the line its parts explain; it is matched once they come to the whole amount
  ADD COLUMN parts_total BIGINT NOT NULL DEFAULT 0,
  ADD CONSTRAINT bank_statement_lines_one_way CHECK (matched_journal_line_id IS NULL OR parts_total = 0);

-- ------------------------------------------------------------------ a receipt taken off an invoice keeps its history
ALTER TABLE allocations DROP CONSTRAINT allocations_amount_check;
ALTER TABLE allocations ADD CONSTRAINT allocations_amount_check
  CHECK (amount > 0 OR (source_type IN ('adjustment', 'receipt') AND amount < 0));

-- ------------------------------------------------------------------ how much of a late debt is not expected
CREATE TABLE credit_loss_rates (
  tenant_id  UUID PRIMARY KEY REFERENCES tenants(id),
  -- the last day of the first three late bands
  bands      INTEGER[] NOT NULL CHECK (cardinality(bands) = 3),
  -- hundredths of a percent: not yet due, the three bands, and later than all of them
  rates      INTEGER[] NOT NULL CHECK (cardinality(rates) = 5),
  updated_by UUID REFERENCES users(id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ------------------------------------------------------------------ refundable security deposits
CREATE TABLE security_deposits (
  id              UUID PRIMARY KEY,
  tenant_id       UUID NOT NULL REFERENCES tenants(id),
  number          TEXT NOT NULL,
  direction       TEXT NOT NULL CHECK (direction IN ('paid', 'received')),
  contact_id      UUID NOT NULL,
  deposit_date    DATE NOT NULL,
  due_back        DATE,
  amount          BIGINT NOT NULL CHECK (amount > 0),
  -- given back, or kept by whoever holds it
  settled         BIGINT NOT NULL DEFAULT 0 CHECK (settled >= 0 AND settled <= amount),
  method          TEXT NOT NULL,
  bank_account_id UUID,
  description     TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'posted' CHECK (status IN ('posted', 'reversed')),
  entry_id        UUID NOT NULL,
  created_by      UUID REFERENCES users(id),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, number),
  FOREIGN KEY (tenant_id, contact_id) REFERENCES contacts (tenant_id, id),
  FOREIGN KEY (tenant_id, entry_id) REFERENCES journal_entries (tenant_id, id)
);
CREATE TABLE security_deposit_events (
  id          UUID PRIMARY KEY,
  tenant_id   UUID NOT NULL REFERENCES tenants(id),
  deposit_id  UUID NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('returned', 'kept')),
  event_date  DATE NOT NULL,
  amount      BIGINT NOT NULL CHECK (amount > 0),
  note        TEXT NOT NULL,
  entry_id    UUID NOT NULL,
  reversed_at TIMESTAMPTZ,
  created_by  UUID REFERENCES users(id),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, deposit_id) REFERENCES security_deposits (tenant_id, id),
  FOREIGN KEY (tenant_id, entry_id) REFERENCES journal_entries (tenant_id, id)
);
CREATE INDEX security_deposit_events_deposit_idx ON security_deposit_events (tenant_id, deposit_id);

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['bank_match_parts', 'credit_loss_rates', 'security_deposits', 'security_deposit_events']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I FOR ALL TO barakah_app
      USING (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid)
      WITH CHECK (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid)', t);
    EXECUTE format('CREATE POLICY platform_read ON %I FOR SELECT TO barakah_platform USING (true)', t);
    EXECUTE format('GRANT SELECT ON %I TO barakah_platform', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO barakah_app', t);
  END LOOP;
END $$;
GRANT DELETE ON bank_match_parts TO barakah_app;
