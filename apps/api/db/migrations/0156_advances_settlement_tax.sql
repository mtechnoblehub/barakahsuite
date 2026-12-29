-- Accounting framework, phase 3: advances and refunds, payment settlement, goods received before the bill,
-- withholding tax on suppliers, tax payments, and money paid into a virtual account.
-- Only new columns and tables: nothing already recorded is changed, so no business's figures move.

-- ------------------------------------------------------------------ advances
-- What is still held in the advances (or refunds) account for each source of credit. 0 on everything recorded
-- before today: its unused part sits in the receivable or payable, where it was posted, and is used up from there.
ALTER TABLE receipts              ADD COLUMN IF NOT EXISTS advance_held BIGINT NOT NULL DEFAULT 0 CHECK (advance_held >= 0);
ALTER TABLE credit_notes          ADD COLUMN IF NOT EXISTS advance_held BIGINT NOT NULL DEFAULT 0 CHECK (advance_held >= 0);
ALTER TABLE supplier_payments     ADD COLUMN IF NOT EXISTS advance_held BIGINT NOT NULL DEFAULT 0 CHECK (advance_held >= 0);
ALTER TABLE supplier_credit_notes ADD COLUMN IF NOT EXISTS advance_held BIGINT NOT NULL DEFAULT 0 CHECK (advance_held >= 0);

-- The entry that moved an advance onto the document, when credit was used after it was received.
ALTER TABLE allocations          ADD COLUMN IF NOT EXISTS entry_id UUID;
ALTER TABLE payables_allocations ADD COLUMN IF NOT EXISTS entry_id UUID;

-- Credit given back as money: to a customer, or by a supplier.
CREATE TABLE refunds (
  id                UUID PRIMARY KEY,
  tenant_id         UUID NOT NULL REFERENCES tenants(id),
  number            TEXT NOT NULL,
  side              TEXT NOT NULL CHECK (side IN ('customer', 'supplier')),
  contact_id        UUID NOT NULL,
  source_type       TEXT NOT NULL CHECK (source_type IN ('receipt', 'credit_note', 'payment', 'supplier_credit_note')),
  source_id         UUID NOT NULL,
  refund_date       DATE NOT NULL,
  method            TEXT NOT NULL CHECK (method IN ('cash','bank_transfer','cheque','card','pos','mobile_money')),
  bank_account_id   UUID,
  amount            BIGINT NOT NULL CHECK (amount > 0),
  reference         TEXT,
  notes             TEXT,
  status            TEXT NOT NULL DEFAULT 'posted' CHECK (status IN ('posted', 'reversed')),
  from_advance      BIGINT NOT NULL CHECK (from_advance >= 0),
  entry_id          UUID NOT NULL,
  reversal_entry_id UUID,
  reversal_reason   TEXT,
  created_by        UUID REFERENCES users(id),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, number),
  CHECK (from_advance <= amount),
  CHECK ((side = 'customer') = (source_type IN ('receipt', 'credit_note'))),
  FOREIGN KEY (tenant_id, contact_id) REFERENCES contacts (tenant_id, id)
);
CREATE INDEX refunds_source_idx ON refunds (tenant_id, source_type, source_id);

-- ---------------------------------------------------------------- settlement
-- Card and POS money waits in a settlement account until the bank pays it out. Businesses here before today keep
-- posting it straight to the bank until they switch this on.
ALTER TABLE tenant_settings ADD COLUMN IF NOT EXISTS settlement_tracking BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE payment_settlements (
  id                UUID PRIMARY KEY,
  tenant_id         UUID NOT NULL REFERENCES tenants(id),
  number            TEXT NOT NULL,
  channel           TEXT NOT NULL CHECK (channel IN ('pos', 'gateway')),
  settled_date      DATE NOT NULL,
  bank_account_id   UUID,
  gross             BIGINT NOT NULL CHECK (gross > 0),
  fee               BIGINT NOT NULL CHECK (fee >= 0),
  net               BIGINT NOT NULL CHECK (net >= 0),
  reference         TEXT,
  status            TEXT NOT NULL DEFAULT 'posted' CHECK (status IN ('posted', 'reversed')),
  entry_id          UUID NOT NULL,
  reversal_entry_id UUID,
  reversal_reason   TEXT,
  created_by        UUID REFERENCES users(id),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, number),
  CHECK (gross = net + fee)
);
ALTER TABLE receipts
  ADD COLUMN IF NOT EXISTS settlement_channel TEXT CHECK (settlement_channel IN ('pos', 'gateway', 'virtual_account')),
  ADD COLUMN IF NOT EXISTS settlement_id UUID;
ALTER TABLE receipts ADD CONSTRAINT receipts_settlement_fk
  FOREIGN KEY (tenant_id, settlement_id) REFERENCES payment_settlements (tenant_id, id);
CREATE INDEX receipts_unsettled_idx ON receipts (tenant_id, settlement_channel, received_date)
  WHERE settlement_channel IS NOT NULL AND settlement_id IS NULL;

-- ----------------------------------------------------------------------- tax
-- Tax withheld from a supplier: `amount` is what the payment settles, of which this part goes to the tax authority.
ALTER TABLE supplier_payments ADD COLUMN IF NOT EXISTS wht_total BIGINT NOT NULL DEFAULT 0;
ALTER TABLE supplier_payments ADD CONSTRAINT supplier_payments_wht_check CHECK (wht_total >= 0 AND wht_total < amount);

CREATE TABLE tax_payments (
  id                UUID PRIMARY KEY,
  tenant_id         UUID NOT NULL REFERENCES tenants(id),
  number            TEXT NOT NULL,
  tax               TEXT NOT NULL CHECK (tax IN ('vat', 'wht', 'paye', 'pension', 'nhf', 'income_tax')),
  paid_date         DATE NOT NULL,
  period            TEXT,
  amount            BIGINT NOT NULL CHECK (amount >= 0),           -- money paid
  credits           JSONB NOT NULL DEFAULT '{}'::jsonb,            -- {posting account name: kobo} used instead of money
  settled           BIGINT NOT NULL CHECK (settled > 0),           -- the liability this cleared: amount and credits
  method            TEXT NOT NULL CHECK (method IN ('cash','bank_transfer','cheque','card','pos','mobile_money')),
  bank_account_id   UUID,
  reference         TEXT,
  status            TEXT NOT NULL DEFAULT 'posted' CHECK (status IN ('posted', 'reversed')),
  entry_id          UUID NOT NULL,
  reversal_entry_id UUID,
  reversal_reason   TEXT,
  created_by        UUID REFERENCES users(id),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, number)
);

-- ------------------------------------------------------------ goods received
ALTER TABLE procurement_goods_receipts
  ADD COLUMN IF NOT EXISTS entry_id          UUID,
  ADD COLUMN IF NOT EXISTS status            TEXT NOT NULL DEFAULT 'posted' CHECK (status IN ('posted', 'cancelled')),
  ADD COLUMN IF NOT EXISTS cancel_reason     TEXT,
  ADD CONSTRAINT procurement_goods_receipts_tenant_id_key UNIQUE (tenant_id, id);
GRANT UPDATE ON procurement_goods_receipts TO barakah_app;

-- Stock taken in from a goods receipt, and how much of it the supplier has billed.
CREATE TABLE goods_receipt_stock (
  id               UUID PRIMARY KEY,
  tenant_id        UUID NOT NULL REFERENCES tenants(id),
  receipt_id       UUID NOT NULL,
  contact_id       UUID NOT NULL,
  item_id          UUID NOT NULL,
  received_date    DATE NOT NULL,
  quantity_milli   BIGINT NOT NULL CHECK (quantity_milli > 0),
  value            BIGINT NOT NULL CHECK (value > 0),
  billed_milli     BIGINT NOT NULL DEFAULT 0 CHECK (billed_milli >= 0 AND billed_milli <= quantity_milli),
  billed_value     BIGINT NOT NULL DEFAULT 0 CHECK (billed_value >= 0 AND billed_value <= value),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, receipt_id) REFERENCES procurement_goods_receipts (tenant_id, id),
  FOREIGN KEY (tenant_id, contact_id) REFERENCES contacts (tenant_id, id),
  FOREIGN KEY (tenant_id, item_id)    REFERENCES items (tenant_id, id)
);
CREATE INDEX goods_receipt_stock_open_idx ON goods_receipt_stock (tenant_id, contact_id, item_id) WHERE billed_milli < quantity_milli;

CREATE TABLE bill_receipt_matches (
  id               UUID PRIMARY KEY,
  tenant_id        UUID NOT NULL REFERENCES tenants(id),
  bill_id          UUID NOT NULL,
  receipt_stock_id UUID NOT NULL,
  quantity_milli   BIGINT NOT NULL CHECK (quantity_milli > 0),
  value            BIGINT NOT NULL CHECK (value >= 0),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, bill_id)          REFERENCES bills (tenant_id, id),
  FOREIGN KEY (tenant_id, receipt_stock_id) REFERENCES goods_receipt_stock (tenant_id, id)
);
CREATE INDEX bill_receipt_matches_bill_idx ON bill_receipt_matches (tenant_id, bill_id);

-- ---------------------------------------------------------- virtual accounts
ALTER TABLE virtual_account_payments
  ADD COLUMN IF NOT EXISTS entry_id          UUID,
  ADD COLUMN IF NOT EXISTS reversal_entry_id UUID,
  ADD COLUMN IF NOT EXISTS receipt_id        UUID,
  -- payments reported before today may already be in the books by hand, so only later ones are posted
  ADD COLUMN IF NOT EXISTS posts_to_books    BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE virtual_account_payments ALTER COLUMN posts_to_books SET DEFAULT true;

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['refunds', 'payment_settlements', 'tax_payments', 'goods_receipt_stock', 'bill_receipt_matches']
  LOOP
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
GRANT DELETE ON bill_receipt_matches TO barakah_app;
