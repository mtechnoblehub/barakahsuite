-- Accounting framework, phase 9: bad debts, retention, card disputes, debit notes, recurring invoices and bills,
-- landed costs and till closing. Only new columns and tables: nothing already recorded is changed.

-- ------------------------------------------------- bad debts, retention and card disputes
CREATE TABLE document_adjustments (
  id                UUID PRIMARY KEY,
  tenant_id         UUID NOT NULL REFERENCES tenants(id),
  number            TEXT NOT NULL,
  kind              TEXT NOT NULL CHECK (kind IN (
    'bad_debt_allowance', 'bad_debt_release', 'bad_debt_write_off', 'bad_debt_recovery',
    'retention_held', 'retention_released',
    'chargeback_opened', 'chargeback_won', 'chargeback_lost', 'chargeback_returned')),
  contact_id        UUID,
  invoice_id        UUID,
  bill_id           UUID,
  receipt_id        UUID,
  -- what this follows: the write-off a recovery is for, the retention being released, the dispute being closed
  parent_id         UUID,
  adjust_date       DATE NOT NULL,
  due_date          DATE,
  amount            BIGINT NOT NULL CHECK (amount > 0),
  -- the part of a write-off that had already been set aside as a likely loss
  from_allowance    BIGINT NOT NULL DEFAULT 0 CHECK (from_allowance >= 0 AND from_allowance <= amount),
  method            TEXT CHECK (method IN ('cash','bank_transfer','cheque','card','pos','mobile_money')),
  bank_account_id   UUID,
  reason            TEXT NOT NULL CHECK (char_length(reason) BETWEEN 3 AND 500),
  status            TEXT NOT NULL CHECK (status IN ('requested', 'posted', 'rejected', 'reversed')),
  entry_id          UUID,
  reversal_entry_id UUID,
  reversal_reason   TEXT,
  requested_by      UUID REFERENCES users(id),
  decided_by        UUID REFERENCES users(id),
  decided_at        TIMESTAMPTZ,
  decision_note     TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, number),
  CHECK (status NOT IN ('posted', 'reversed') OR entry_id IS NOT NULL),
  FOREIGN KEY (tenant_id, contact_id) REFERENCES contacts (tenant_id, id),
  FOREIGN KEY (tenant_id, invoice_id) REFERENCES sales_invoices (tenant_id, id),
  FOREIGN KEY (tenant_id, bill_id)    REFERENCES bills (tenant_id, id),
  FOREIGN KEY (tenant_id, parent_id)  REFERENCES document_adjustments (tenant_id, id)
);
CREATE INDEX document_adjustments_invoice_idx ON document_adjustments (tenant_id, invoice_id) WHERE invoice_id IS NOT NULL;
CREATE INDEX document_adjustments_bill_idx    ON document_adjustments (tenant_id, bill_id) WHERE bill_id IS NOT NULL;
CREATE INDEX document_adjustments_receipt_idx ON document_adjustments (tenant_id, receipt_id) WHERE receipt_id IS NOT NULL;
CREATE INDEX document_adjustments_parent_idx  ON document_adjustments (tenant_id, parent_id) WHERE parent_id IS NOT NULL;

-- An adjustment settles part of an invoice or bill, or (below zero) makes it owed again.
ALTER TABLE allocations          DROP CONSTRAINT IF EXISTS allocations_source_type_check;
ALTER TABLE allocations          DROP CONSTRAINT IF EXISTS allocations_amount_check;
ALTER TABLE allocations          ADD CONSTRAINT allocations_source_type_check CHECK (source_type IN ('receipt', 'credit_note', 'adjustment'));
ALTER TABLE allocations          ADD CONSTRAINT allocations_amount_check CHECK (amount > 0 OR (source_type = 'adjustment' AND amount < 0));
ALTER TABLE payables_allocations DROP CONSTRAINT IF EXISTS payables_allocations_source_type_check;
ALTER TABLE payables_allocations DROP CONSTRAINT IF EXISTS payables_allocations_amount_check;
ALTER TABLE payables_allocations ADD CONSTRAINT payables_allocations_source_type_check CHECK (source_type IN ('payment', 'credit_note', 'adjustment'));
ALTER TABLE payables_allocations ADD CONSTRAINT payables_allocations_amount_check CHECK (amount > 0 OR (source_type = 'adjustment' AND amount < 0));

-- ------------------------------------------------------------------ debit notes
ALTER TABLE sales_invoices
  ADD COLUMN IF NOT EXISTS kind               TEXT NOT NULL DEFAULT 'invoice' CHECK (kind IN ('invoice', 'debit_note')),
  ADD COLUMN IF NOT EXISTS related_invoice_id UUID,
  ADD COLUMN IF NOT EXISTS kind_reason        TEXT CHECK (char_length(kind_reason) <= 500);
ALTER TABLE sales_invoices ADD CONSTRAINT sales_invoices_related_fk
  FOREIGN KEY (tenant_id, related_invoice_id) REFERENCES sales_invoices (tenant_id, id);
ALTER TABLE supplier_credit_notes
  ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'credit_note' CHECK (kind IN ('credit_note', 'debit_note'));

-- -------------------------------------------------- recurring invoices and bills
CREATE TABLE recurring_documents (
  id            UUID PRIMARY KEY,
  tenant_id     UUID NOT NULL REFERENCES tenants(id),
  kind          TEXT NOT NULL CHECK (kind IN ('invoice', 'bill')),
  name          TEXT NOT NULL CHECK (char_length(name) BETWEEN 2 AND 120),
  contact_id    UUID NOT NULL,
  document      JSONB NOT NULL,
  due_days      INTEGER CHECK (due_days BETWEEN 0 AND 365),
  frequency     TEXT NOT NULL CHECK (frequency IN ('monthly', 'quarterly', 'yearly')),
  first_date    DATE NOT NULL,
  next_date     DATE,
  end_date      DATE,
  is_active     BOOLEAN NOT NULL DEFAULT true,
  auto_issue_by UUID REFERENCES users(id),
  created_by    UUID REFERENCES users(id),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, contact_id) REFERENCES contacts (tenant_id, id)
);
CREATE INDEX recurring_documents_due_idx ON recurring_documents (next_date) WHERE is_active AND next_date IS NOT NULL;

CREATE TABLE recurring_document_runs (
  id           UUID PRIMARY KEY,
  tenant_id    UUID NOT NULL REFERENCES tenants(id),
  recurring_id UUID NOT NULL,
  run_date     DATE NOT NULL,
  document_id  UUID NOT NULL,
  problem      TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, recurring_id, run_date),
  FOREIGN KEY (tenant_id, recurring_id) REFERENCES recurring_documents (tenant_id, id)
);

-- ------------------------------------------------------------------ landed costs
CREATE TABLE landed_costs (
  id                UUID PRIMARY KEY,
  tenant_id         UUID NOT NULL REFERENCES tenants(id),
  number            TEXT NOT NULL,
  cost_date         DATE NOT NULL,
  cost_bill_id      UUID NOT NULL,
  account_id        UUID NOT NULL,
  basis             TEXT NOT NULL CHECK (basis IN ('value', 'quantity')),
  amount            BIGINT NOT NULL CHECK (amount > 0),
  to_stock          BIGINT NOT NULL CHECK (to_stock >= 0),
  to_sold           BIGINT NOT NULL CHECK (to_sold >= 0),
  goods_bill_ids    UUID[] NOT NULL,
  lines             JSONB NOT NULL,
  status            TEXT NOT NULL DEFAULT 'posted' CHECK (status IN ('posted', 'reversed')),
  entry_id          UUID NOT NULL,
  reversal_entry_id UUID,
  reversal_reason   TEXT,
  created_by        UUID REFERENCES users(id),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, number),
  CHECK (amount = to_stock + to_sold),
  FOREIGN KEY (tenant_id, cost_bill_id) REFERENCES bills (tenant_id, id)
);
CREATE INDEX landed_costs_bill_idx ON landed_costs (tenant_id, cost_bill_id);

-- A landed cost raises what stock is worth without moving any of it.
ALTER TABLE stock_movements DROP CONSTRAINT IF EXISTS stock_movements_quantity_milli_check;
ALTER TABLE stock_movements DROP CONSTRAINT IF EXISTS stock_movements_kind_check;
ALTER TABLE stock_movements ADD CONSTRAINT stock_movements_kind_check
  CHECK (kind IN (
    'purchase','sale','sale_return','purchase_return','adjustment','cancellation',
    'receipt','issue','transfer_in','transfer_out','opening','landed_cost'
  ));
ALTER TABLE stock_movements ADD CONSTRAINT stock_movements_quantity_milli_check
  CHECK ((kind = 'landed_cost') = (quantity_milli = 0));

-- ------------------------------------------------------------------ till closing
CREATE TABLE till_sessions (
  id               UUID PRIMARY KEY,
  tenant_id        UUID NOT NULL REFERENCES tenants(id),
  number           TEXT NOT NULL,
  user_id          UUID NOT NULL REFERENCES users(id),
  branch_id        UUID,
  opened_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  opening_float    BIGINT NOT NULL CHECK (opening_float >= 0),
  float_account_id UUID,
  float_entry_id   UUID,
  closed_at        TIMESTAMPTZ,
  expected         BIGINT,
  counted          BIGINT CHECK (counted >= 0),
  note             TEXT CHECK (char_length(note) <= 500),
  -- open: taking money; counted: a difference waits for someone to agree it; closed: done
  status           TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'counted', 'closed')),
  variance_entry_id UUID,
  decided_by       UUID REFERENCES users(id),
  decided_at       TIMESTAMPTZ,
  decision_note    TEXT CHECK (char_length(decision_note) <= 500),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, number),
  CHECK (status = 'open' OR (closed_at IS NOT NULL AND expected IS NOT NULL AND counted IS NOT NULL))
);
CREATE UNIQUE INDEX till_sessions_one_open_idx ON till_sessions (tenant_id, user_id) WHERE status = 'open';

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['document_adjustments','recurring_documents','recurring_document_runs','landed_costs','till_sessions'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I FOR ALL TO barakah_app
      USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
      WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)$p$, t);
    EXECUTE format('CREATE POLICY platform_read ON %I FOR SELECT TO barakah_platform USING (true)', t);
    EXECUTE format('GRANT SELECT ON %I TO barakah_platform', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO barakah_app', t);
  END LOOP;
END $$;

-- Taking back a retention or a write-off removes what it settled; the entry and the record stay.
GRANT DELETE ON payables_allocations TO barakah_app;

-- The job that makes recurring documents looks across businesses for the ones that are due.
CREATE POLICY worker_scan ON recurring_documents FOR SELECT TO barakah_worker USING (true);
GRANT SELECT ON recurring_documents TO barakah_worker;
