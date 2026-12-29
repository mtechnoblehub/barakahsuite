-- Accounting framework, phase 10: sales commission, and sales made through marketplaces.
-- Only new columns, tables and wider checks: nothing already recorded is changed.

-- ------------------------------------------------------------------ commission
-- Who earns what. No person and no agent means everyone who makes sales.
CREATE TABLE commission_rates (
  id         UUID PRIMARY KEY,
  tenant_id  UUID NOT NULL REFERENCES tenants(id),
  user_id    UUID REFERENCES users(id),
  agent_id   UUID,
  rate_bp    INTEGER NOT NULL CHECK (rate_bp BETWEEN 1 AND 10000),
  basis      TEXT NOT NULL CHECK (basis IN ('invoiced', 'collected')),
  starts_on  DATE NOT NULL,
  ends_on    DATE,
  created_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK (user_id IS NULL OR agent_id IS NULL),
  CHECK (ends_on IS NULL OR ends_on >= starts_on - 1),
  FOREIGN KEY (tenant_id, agent_id) REFERENCES contacts (tenant_id, id)
);

-- The customers an outside agent brought. A customer belongs to one agent at a time.
CREATE TABLE commission_agent_customers (
  tenant_id   UUID NOT NULL REFERENCES tenants(id),
  customer_id UUID NOT NULL,
  agent_id    UUID NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, customer_id),
  CHECK (customer_id <> agent_id),
  FOREIGN KEY (tenant_id, customer_id) REFERENCES contacts (tenant_id, id),
  FOREIGN KEY (tenant_id, agent_id)    REFERENCES contacts (tenant_id, id)
);

CREATE TABLE commission_runs (
  id                UUID PRIMARY KEY,
  tenant_id         UUID NOT NULL REFERENCES tenants(id),
  number            TEXT NOT NULL,
  up_to             DATE NOT NULL,
  total             BIGINT NOT NULL,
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
  CHECK (status NOT IN ('posted', 'reversed') OR entry_id IS NOT NULL)
);
CREATE UNIQUE INDEX commission_runs_one_open_idx ON commission_runs (tenant_id) WHERE status = 'requested';

-- What one invoice earns one person in this run: what it has earned so far, less what earlier runs recorded.
CREATE TABLE commission_lines (
  id         UUID PRIMARY KEY,
  tenant_id  UUID NOT NULL REFERENCES tenants(id),
  run_id     UUID NOT NULL,
  invoice_id UUID NOT NULL,
  user_id    UUID REFERENCES users(id),
  agent_id   UUID,
  rate_bp    INTEGER NOT NULL,
  base       BIGINT NOT NULL CHECK (base >= 0),
  amount     BIGINT NOT NULL CHECK (amount <> 0),
  CHECK ((user_id IS NULL) <> (agent_id IS NULL)),
  FOREIGN KEY (tenant_id, run_id)     REFERENCES commission_runs (tenant_id, id),
  FOREIGN KEY (tenant_id, invoice_id) REFERENCES sales_invoices (tenant_id, id),
  FOREIGN KEY (tenant_id, agent_id)   REFERENCES contacts (tenant_id, id)
);
CREATE INDEX commission_lines_run_idx     ON commission_lines (tenant_id, run_id);
CREATE INDEX commission_lines_invoice_idx ON commission_lines (tenant_id, invoice_id);

CREATE TABLE commission_payments (
  id                UUID PRIMARY KEY,
  tenant_id         UUID NOT NULL REFERENCES tenants(id),
  number            TEXT NOT NULL,
  user_id           UUID REFERENCES users(id),
  agent_id          UUID,
  paid_date         DATE NOT NULL,
  amount            BIGINT NOT NULL CHECK (amount > 0),
  wht               BIGINT NOT NULL DEFAULT 0 CHECK (wht >= 0 AND wht < amount),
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
  UNIQUE (tenant_id, number),
  CHECK ((user_id IS NULL) <> (agent_id IS NULL)),
  FOREIGN KEY (tenant_id, agent_id) REFERENCES contacts (tenant_id, id)
);

-- ------------------------------------------------------------------ marketplaces
ALTER TABLE sales_invoices DROP CONSTRAINT IF EXISTS sales_invoices_source_check;
ALTER TABLE sales_invoices ADD CONSTRAINT sales_invoices_source_check CHECK (source IN ('invoice', 'quick_sale', 'marketplace'));
ALTER TABLE receipts DROP CONSTRAINT IF EXISTS receipts_settlement_channel_check;
ALTER TABLE receipts ADD CONSTRAINT receipts_settlement_channel_check
  CHECK (settlement_channel IN ('pos', 'gateway', 'virtual_account', 'marketplace'));
ALTER TABLE refunds DROP CONSTRAINT IF EXISTS refunds_method_check;
ALTER TABLE refunds ADD CONSTRAINT refunds_method_check
  CHECK (method IN ('cash','bank_transfer','cheque','card','pos','mobile_money','marketplace'));

CREATE TABLE marketplaces (
  id         UUID PRIMARY KEY,
  tenant_id  UUID NOT NULL REFERENCES tenants(id),
  name       TEXT NOT NULL CHECK (char_length(name) BETWEEN 2 AND 80),
  -- the customer its sales are recorded against, because the marketplace is who pays
  contact_id UUID NOT NULL,
  is_active  BOOLEAN NOT NULL DEFAULT true,
  created_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, contact_id) REFERENCES contacts (tenant_id, id)
);
CREATE UNIQUE INDEX marketplaces_name_idx ON marketplaces (tenant_id, lower(name));

CREATE TABLE marketplace_orders (
  id             UUID PRIMARY KEY,
  tenant_id      UUID NOT NULL REFERENCES tenants(id),
  marketplace_id UUID NOT NULL,
  order_ref      TEXT NOT NULL CHECK (char_length(order_ref) BETWEEN 1 AND 80),
  order_date     DATE NOT NULL,
  -- principal: our goods, so the whole price is our sale. agent: someone else's goods, so only the commission is.
  role           TEXT NOT NULL CHECK (role IN ('principal', 'agent')),
  gross          BIGINT NOT NULL CHECK (gross > 0),
  owner_id       UUID,
  commission     BIGINT NOT NULL DEFAULT 0 CHECK (commission >= 0),
  commission_vat BIGINT NOT NULL DEFAULT 0 CHECK (commission_vat >= 0),
  returned       BIGINT NOT NULL DEFAULT 0 CHECK (returned >= 0 AND returned <= gross),
  description    TEXT,
  invoice_id     UUID,
  receipt_id     UUID,
  entry_id       UUID,
  created_by     UUID REFERENCES users(id),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK (commission + commission_vat <= gross),
  CHECK ((role = 'principal' AND invoice_id IS NOT NULL AND receipt_id IS NOT NULL)
      OR (role = 'agent' AND owner_id IS NOT NULL AND entry_id IS NOT NULL)),
  FOREIGN KEY (tenant_id, marketplace_id) REFERENCES marketplaces (tenant_id, id),
  FOREIGN KEY (tenant_id, owner_id)       REFERENCES contacts (tenant_id, id),
  FOREIGN KEY (tenant_id, invoice_id)     REFERENCES sales_invoices (tenant_id, id)
);
-- the marketplace's own order number, so the same order cannot be recorded twice
CREATE UNIQUE INDEX marketplace_orders_ref_idx ON marketplace_orders (tenant_id, marketplace_id, lower(order_ref)) WHERE returned < gross;

CREATE TABLE marketplace_payouts (
  id                UUID PRIMARY KEY,
  tenant_id         UUID NOT NULL REFERENCES tenants(id),
  number            TEXT NOT NULL,
  marketplace_id    UUID NOT NULL,
  paid_date         DATE NOT NULL,
  gross             BIGINT NOT NULL CHECK (gross > 0),
  commission        BIGINT NOT NULL CHECK (commission >= 0),
  delivery          BIGINT NOT NULL CHECK (delivery >= 0),
  net               BIGINT NOT NULL CHECK (net >= 0),
  bank_account_id   UUID,
  reference         TEXT,
  status            TEXT NOT NULL DEFAULT 'posted' CHECK (status IN ('posted', 'reversed')),
  entry_id          UUID NOT NULL,
  reversal_entry_id UUID,
  reversal_reason   TEXT,
  created_by        UUID REFERENCES users(id),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, number),
  CHECK (gross = commission + delivery + net),
  FOREIGN KEY (tenant_id, marketplace_id) REFERENCES marketplaces (tenant_id, id)
);

-- What each sale put into, and each return took out of, what the marketplace is holding for us.
CREATE TABLE marketplace_movements (
  id             UUID PRIMARY KEY,
  tenant_id      UUID NOT NULL REFERENCES tenants(id),
  order_id       UUID NOT NULL,
  kind           TEXT NOT NULL CHECK (kind IN ('sale', 'return')),
  moved_on       DATE NOT NULL,
  amount         BIGINT NOT NULL,
  -- how much of it belongs to the owner of the goods, when we only sold them for someone
  owner_amount   BIGINT NOT NULL DEFAULT 0,
  credit_note_id UUID,
  reason         TEXT,
  entry_id       UUID NOT NULL,
  payout_id      UUID,
  created_by     UUID REFERENCES users(id),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((kind = 'sale') = (amount > 0) AND amount <> 0),
  FOREIGN KEY (tenant_id, order_id)  REFERENCES marketplace_orders (tenant_id, id),
  FOREIGN KEY (tenant_id, payout_id) REFERENCES marketplace_payouts (tenant_id, id)
);
CREATE INDEX marketplace_movements_waiting_idx ON marketplace_movements (tenant_id, moved_on) WHERE payout_id IS NULL;
CREATE INDEX marketplace_movements_order_idx   ON marketplace_movements (tenant_id, order_id);

-- Money passed on to the owner of goods we sold for them.
CREATE TABLE marketplace_owner_payments (
  id                UUID PRIMARY KEY,
  tenant_id         UUID NOT NULL REFERENCES tenants(id),
  number            TEXT NOT NULL,
  owner_id          UUID NOT NULL,
  paid_date         DATE NOT NULL,
  amount            BIGINT NOT NULL CHECK (amount > 0),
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
  UNIQUE (tenant_id, number),
  FOREIGN KEY (tenant_id, owner_id) REFERENCES contacts (tenant_id, id)
);

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['commission_rates','commission_agent_customers','commission_runs','commission_lines','commission_payments',
                           'marketplaces','marketplace_orders','marketplace_payouts','marketplace_movements','marketplace_owner_payments'] LOOP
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
GRANT DELETE ON commission_agent_customers TO barakah_app;
